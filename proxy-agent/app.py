"""Local proxy agent: bridges the GitHub Pages GUI to on-prem AOS8 controllers and Central.

Run via start_proxy_agent.command (macOS) / start_proxy_agent.bat (Windows), or
`python app.py` directly. Binds to the host/port in config.yaml (127.0.0.1:8765
by default). Nothing here is reachable from the public internet unless you
explicitly change `proxy_agent.host` to 0.0.0.0 in config.yaml.
"""

import re
import time
import uuid
from pathlib import Path

import requests
import yaml
from flask import Flask, jsonify, request
from flask_cors import CORS

import ap_lock
import controller_cli
import debug_log
import firmware_check
import migration_store as store
import ssh_client
from aos8_client import AOS8Client, AOS8Error
from central_client import CentralClient, CentralError

BASE_DIR = Path(__file__).parent
DOCS_DIR = BASE_DIR.parent / "docs"
CONFIG_PATH = BASE_DIR / "config.yaml"
EXAMPLE_CONFIG_PATH = BASE_DIR / "config.example.yaml"
ENDPOINTS_PATH = BASE_DIR / "endpoints.yaml"
AP_MODEL_SUPPORT_PATH = BASE_DIR / "ap_model_support.yaml"


def load_yaml(path):
    with open(path) as f:
        return yaml.safe_load(f)


config = load_yaml(CONFIG_PATH if CONFIG_PATH.exists() else EXAMPLE_CONFIG_PATH)
endpoints = load_yaml(ENDPOINTS_PATH)
ap_model_support = load_yaml(AP_MODEL_SUPPORT_PATH)

# The proxy agent also serves the GUI itself (the same docs/ folder GitHub Pages
# hosts), so "Open GUI" always works -- including for purely local use with no
# GitHub Pages setup at all, and same-origin means no CORS entanglement either.
app = Flask(__name__, static_folder=str(DOCS_DIR), static_url_path="")
allowed_origins = config.get("proxy_agent", {}).get("allowed_origins", ["http://localhost:8765"])
CORS(app, origins=allowed_origins)


@app.get("/")
def serve_gui():
    return app.send_static_file("index.html")

store.init_db()
debug_log.enabled = bool(config.get("proxy_agent", {}).get("debug", False))
debug_log.event("Proxy Agent", f"Started -- log file: {debug_log.LOG_PATH}")

# In-memory session registries. Credentials/tokens live only in this process's memory
# for the life of the run -- they are never written to disk unless you add them to
# config.yaml yourself.
aos8_sessions = {}
central_sessions = {}

# Cached topology (list of managed devices from "show switches") per AOS8 session, so
# AP inventory lookups can map each AP's anchor "Switch IP" to that MD's hierarchy
# config_path without re-querying "show switches" on every call. Refreshed whenever
# /api/aos8/topology is hit.
aos8_topology = {}


def _first(d, *keys, default=None):
    """Return the first present key's value -- AOS8 showcommand JSON key casing/naming
    varies by firmware, so field lookups try a few known variants rather than one guess.
    Tries each variant as an exact match first, then falls back to a case-insensitive
    match against every key actually present -- firmware versions have been observed to
    differ only in casing (e.g. "Name" vs "name") for otherwise-identical fields."""
    for key in keys:
        if key in d:
            return d[key]
    lowered = {str(k).lower(): v for k, v in d.items()}
    for key in keys:
        if key.lower() in lowered:
            return lowered[key.lower()]
    return default


def _extract_rows(data, *container_keys):
    """AOS8 showcommand responses wrap the actual row list under a firmware-specific key
    (things like "All Switches", "AP Database", etc). Try known variants, else fall back
    to the first list-of-dicts value found anywhere in the response."""
    for key in container_keys:
        if key in data and isinstance(data[key], list):
            return data[key]
    for value in data.values():
        if isinstance(value, list) and value and isinstance(value[0], dict):
            return value
    return []


def notify_webhook(event, summary, timeout=5):
    """Best-effort POST to the configured webhook (config.yaml notifications.webhook_url)
    -- Slack's incoming-webhook format ({"text": ...}) works directly since it's the
    most common target, and any other endpoint accepting a JSON POST also gets the
    full structured payload. Never raises -- a broken/misconfigured webhook must not
    break the action that triggered it. See config.example.yaml for what "event"
    actually means here (batch *submission*, not confirmed per-AP completion)."""
    webhook_url = config.get("notifications", {}).get("webhook_url")
    if not webhook_url:
        return
    try:
        requests.post(webhook_url, json={"text": summary, "event": event, "timestamp": time.time()}, timeout=timeout)
        debug_log.event("Notification", f"Webhook sent for {event}", level="success")
    except Exception as exc:  # noqa: BLE001 -- notification failures must never break the caller
        debug_log.event("Notification", f"Webhook failed for {event}: {exc}", level="error")


def _model_support(model):
    """Best-effort, deliberately incomplete AP hardware-compatibility check against
    ap_model_support.yaml. Returns (status, reason): status is "unsupported",
    "caveat", or "unknown" (no match either way, or no model captured at all --
    always a warning to verify manually, never a silent pass)."""
    if not model:
        return "unknown", "AP model wasn't captured from the controller -- verify manually."
    for entry in ap_model_support.get("unsupported", []):
        if re.search(entry["match"], model, re.IGNORECASE):
            return "unsupported", entry["reason"]
    for entry in ap_model_support.get("caveats", []):
        if re.search(entry["match"], model, re.IGNORECASE):
            return "caveat", entry["reason"]
    return "unknown", "Not in our best-known compatibility list (deliberately incomplete) -- verify manually."


def _annotate_model_support(rows):
    for row in rows:
        status, reason = _model_support(row.get("model"))
        row["model_support"] = status
        row["model_support_reason"] = reason
    return rows


# `ap convert` was introduced in ArubaOS 8.6.0.0 -- on older firmware the command
# doesn't exist and conversion attempts fail confusingly. See README "Known gaps".
MIN_AP_CONVERT_VERSION = (8, 6, 0)


def _parse_version(version_str):
    """Best-effort major.minor.patch extraction from a `show switches` "Version"
    string (e.g. "8.10.0.5_88245" or "8.6.0.4"). Returns None if it doesn't parse,
    which callers treat as "unknown", not "fails the check"."""
    if not version_str:
        return None
    match = re.match(r"(\d+)\.(\d+)\.(\d+)", str(version_str))
    if not match:
        return None
    return tuple(int(g) for g in match.groups())


def _meets_min_firmware(version_str, minimum=MIN_AP_CONVERT_VERSION):
    """True/False if the version parses, else None ("unknown, verify manually")."""
    parsed = _parse_version(version_str)
    if parsed is None:
        return None
    return parsed >= minimum


def error_response(exc, status=400):
    debug_log.event("Error", f"({status}) {exc}", level="error")
    return jsonify({"error": str(exc)}), status


@app.get("/api/health")
def health():
    return jsonify({"status": "ok", "debug_mode": debug_log.enabled})


@app.get("/api/debug/log")
def debug_get_log():
    since = request.args.get("since", type=float)
    return jsonify({"enabled": debug_log.enabled, "entries": debug_log.get_entries(since)})


@app.post("/api/debug/mode")
def debug_set_mode():
    body = request.get_json(force=True)
    debug_log.enabled = bool(body.get("enabled"))
    if debug_log.enabled:
        debug_log.log("Debug", "Debug mode enabled -- REST calls and SSH commands (never credentials) will be logged here.")
    return jsonify({"enabled": debug_log.enabled})


# ---------------------------------------------------------------------------
# AOS8
# ---------------------------------------------------------------------------


@app.post("/api/aos8/connect")
def aos8_connect():
    body = request.get_json(force=True)
    host = body.get("host")
    username = body.get("username")
    password = body.get("password")
    verify_tls = body.get("verify_tls", config.get("aos8", {}).get("verify_tls", False))
    if not all([host, username, password]):
        return error_response("host, username, and password are required")

    client = AOS8Client(host, verify_tls=verify_tls)
    try:
        client.login(username, password)
    except (AOS8Error, Exception) as exc:  # noqa: BLE001 -- surface any transport error to the GUI
        return error_response(exc, 502)

    session_id = str(uuid.uuid4())
    aos8_sessions[session_id] = client
    debug_log.event("AOS8", f"Connected to {host} as {username}", level="success")
    return jsonify({"session_id": session_id})


def _aos8_client(session_id):
    client = aos8_sessions.get(session_id)
    if not client:
        raise KeyError("Unknown or expired AOS8 session -- reconnect")
    return client


@app.post("/api/aos8/disconnect")
def aos8_disconnect():
    session_id = (request.get_json(force=True) or {}).get("session_id")
    client = aos8_sessions.pop(session_id, None)
    aos8_topology.pop(session_id, None)
    if client:
        try:
            client.logout()
        except Exception:  # noqa: BLE001 -- best-effort cleanup
            pass
    return jsonify({"status": "ok"})


@app.get("/api/aos8/discover")
def aos8_discover():
    try:
        client = _aos8_client(request.args.get("session_id"))
    except KeyError as exc:
        return error_response(exc, 401)
    candidates = endpoints["aos8"].get("discovery_candidates", [])
    return jsonify(client.discover(candidates))


@app.get("/api/aos8/show")
def aos8_show_raw():
    """Run an arbitrary `show ...` command through the documented showcommand
    passthrough and return the raw JSON, unparsed. This is a diagnostic tool, not
    part of the migration workflow -- it exists so anyone with real controller access
    can self-serve the verification this tool's "Known gaps" section asks for (real
    REST object names via /api/aos8/discover, and real showcommand field names/JSON
    shapes) directly from the GUI, without needing curl or a separate REST client.
    Restricted to strings starting with "show " -- showcommand itself is read-only
    by AOS8's own design, but this is defense in depth against the field being misused
    for something other than its intended diagnostic purpose."""
    session_id = request.args.get("session_id")
    command = (request.args.get("command") or "").strip()
    if not command.lower().startswith("show "):
        return error_response("command must start with 'show ' -- this tool only runs read-only show commands")
    try:
        client = _aos8_client(session_id)
    except KeyError as exc:
        return error_response(exc, 401)
    config_path = request.args.get("config_path") or "/mm"
    try:
        data = client.show_command(command, config_path=config_path)
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)
    return jsonify(data)


@app.get("/api/aos8/country-code")
def aos8_country_code():
    """Best-effort lookup of the controller's configured regulatory domain / country
    code, for the pre-flight warning that `ap convert` permanently writes this onto
    every AP it converts. Non-fatal on failure -- the GUI still shows a static warning
    even if this specific lookup doesn't work against a given firmware/profile name."""
    session_id = request.args.get("session_id")
    try:
        client = _aos8_client(session_id)
    except KeyError as exc:
        return error_response(exc, 401)
    config_path = request.args.get("config_path", "/mm")
    try:
        data = client.show_command(endpoints["aos8"]["show_regulatory_domain_command"], config_path=config_path)
    except Exception as exc:  # noqa: BLE001 -- best-effort, never blocks the pre-flight step
        return jsonify({"country_code": None, "error": str(exc)})

    rows = _extract_rows(data, "Regulatory Domain Profile", "AP Regulatory Domain Profile")
    row = rows[0] if rows else data
    country_code = _first(row, "Country Code", "country-code", "Country")
    return jsonify({"country_code": country_code, "raw": data if not country_code else None})


@app.get("/api/aos8/topology")
def aos8_topology_view():
    """Discover every Mobility Controller (MD) the Mobility Master manages, via
    `show switches`. This is what lets AP-convert actions later target the right MD's
    hierarchy node instead of the MM itself (which never terminates APs)."""
    session_id = request.args.get("session_id")
    try:
        client = _aos8_client(session_id)
    except KeyError as exc:
        return error_response(exc, 401)
    try:
        data = client.show_command(endpoints["aos8"]["show_switches_command"], config_path="/mm")
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)

    rows = _extract_rows(data, "All Switches", "Switches")
    switches = []
    for row in rows:
        switches.append(
            {
                "name": _first(row, "Name", "Switch Name", "Device Name"),
                "ip": _first(row, "IP Address", "IPAddress", "IP"),
                "location": _first(row, "Location", "Config Path", "Path"),
                "type": _first(row, "Type", "Device Type", "Switch Type"),
                "status": _first(row, "Status", "Configuration State", "State"),
                "model": _first(row, "Model", "Device Model"),
                "version": _first(row, "Version", "Firmware Version", "Software Version"),
                # True/False if we could parse the version and compare it to the
                # 8.6.0.0 minimum `ap convert` requires; None if the version string
                # didn't parse -- the GUI treats that as "verify manually", not a pass.
                "firmware_ok": _meets_min_firmware(_first(row, "Version", "Firmware Version", "Software Version")),
            }
        )
    _attach_config_paths(client, switches)
    aos8_topology[session_id] = switches
    return jsonify({"raw": data, "switches": switches})


def _find_rows_with_key(data, key):
    """First list of dicts, anywhere in a showcommand response, whose rows have `key`."""
    if isinstance(data, dict):
        for value in data.values():
            found = _find_rows_with_key(value, key)
            if found:
                return found
    elif isinstance(data, list) and data and isinstance(data[0], dict):
        if any(str(k).lower() == key.lower() for k in data[0]):
            return data
    return []


def _attach_config_paths(client, switches):
    """Work out each controller's hierarchy node (its REST config_path) and store it
    as switch["config_path"].

    `show switches` does NOT contain it: its "Location" column is the device's
    free-text syslocation (factory default "Building1.floor1"), which earlier versions
    of this tool wrongly sent as config_path. The node paths come from
    `show configuration node-hierarchy`, whose Device rows look like
    "/md/<group>/<device-mac>  Device  <hostname>" -- matched here by hostname.
    The controller we're logged into (type master/standalone) is its own "/mm/mynode".
    UNVERIFIED JSON key names for this showcommand; anything unmatched is left
    without a config_path and falls back to "/md" as before."""
    try:
        data = client.show_command(endpoints["aos8"].get("show_node_hierarchy_command", "show configuration node-hierarchy"), config_path="/mm")
        nodes = _find_rows_with_key(data, "Config Node")
    except Exception as exc:  # noqa: BLE001
        debug_log.event("Topology", f"Couldn't read the configuration node hierarchy: {exc}", level="warning")
        nodes = []
    by_name = {}
    for node in nodes:
        if str(_first(node, "Type", default="")).strip().lower() == "device":
            by_name[str(_first(node, "Name", default="")).strip().lower()] = _first(node, "Config Node")
    for switch in switches:
        name = str(switch.get("name") or "").strip().lower()
        kind = str(switch.get("type") or "").strip().lower()
        if name and by_name.get(name):
            switch["config_path"] = by_name[name]
        elif kind in ("master", "standalone"):
            switch["config_path"] = "/mm/mynode"
        else:
            switch["config_path"] = None
            debug_log.event(
                "Topology", f"No configuration node found for controller {switch.get('name') or switch.get('ip')}; AP actions for it will target /md", level="warning"
            )


def _controller_refusal(result):
    """AOS8 answers HTTP 200 even when it refuses a command, reporting the failure
    inside the body as {"_global_result": {"status": <non-zero>, "status_str": ...}}
    (and/or a per-object "_result"). Return that message, or None on success."""
    found = []

    def walk(node):
        if isinstance(node, dict):
            for key, value in node.items():
                if key in ("_global_result", "_result") and isinstance(value, dict):
                    if str(value.get("status", 0)) not in ("0", "None"):
                        found.append(str(value.get("status_str") or f"status {value.get('status')}"))
                else:
                    walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(result)
    return "; ".join(dict.fromkeys(found)) or None


def _md_config_path_for_ip(session_id, switch_ip):
    """Map an AP's anchor "Switch IP" (from show ap database) to that MD's hierarchy
    config_path (the "Location" field from show switches), using the cached topology.
    Falls back to "/md" if topology hasn't been fetched yet or the IP isn't found --
    call GET /api/aos8/topology first for accurate per-MD targeting."""
    for switch in aos8_topology.get(session_id, []):
        if switch.get("ip") == switch_ip:
            return switch.get("config_path") or "/md", switch.get("name")
    return "/md", None


@app.route("/api/aos8/aps", methods=["GET", "POST"])
def aos8_aps():
    """GET loads every AP the controller reports into the tracking store. POST does
    the same but takes a JSON body of {"only_macs": [...], "only_names": [...],
    "only_serials": [...]} (an AP matching any one of them is on the list) and
    then only touches APs on that list -- used when the GUI's working list is an
    imported file, so refreshing from the controller fills in details for those APs
    without pulling the rest of the controller's AP database into the migration."""
    session_id = request.args.get("session_id")
    only_macs = only_names = only_serials = None
    if request.method == "POST":
        body = request.get_json(force=True, silent=True) or {}
        if any(key in body for key in ("only_macs", "only_names", "only_serials")):
            only_macs = {store.normalize_mac(m) for m in body.get("only_macs") or []}
            only_names = {str(n).strip().lower() for n in body.get("only_names") or []}
            only_serials = {str(n).strip().lower() for n in body.get("only_serials") or []}
    try:
        client = _aos8_client(session_id)
    except KeyError as exc:
        return error_response(exc, 401)
    try:
        data = client.show_command(endpoints["aos8"]["show_ap_database_command"], config_path="/mm")
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)

    # Best-effort normalization -- AOS8's showcommand JSON key names vary by firmware;
    # _first()/_extract_rows() try known variants. Adjust once confirmed against a
    # real controller (see README "Mobility Master / Mobility Controller hierarchy").
    rows = _extract_rows(data, "AP Database", "APs")
    skipped_no_mac = 0
    for row in rows:
        mac = _first(row, "Wired MAC Address", "AP Wired MAC Address", "MAC Address", "Wired Mac Address", "AP MAC")
        if not mac:
            skipped_no_mac += 1
            continue
        mac = store.normalize_mac(mac) if only_macs is not None else mac
        ap_name = _first(row, "Name", "AP Name")
        ap_serial = _first(row, "AP Serial #", "Serial #", "Serial", "Serial Number")
        if (
            only_macs is not None
            and mac not in only_macs
            and str(ap_name or "").strip().lower() not in only_names
            and str(ap_serial or "").strip().lower() not in only_serials
        ):
            continue
        switch_ip = _first(row, "Switch IP", "Switch IP Address", "Switch IP Addr")
        md_config_path, md_name = _md_config_path_for_ip(session_id, switch_ip) if switch_ip else ("/md", None)
        store.upsert_ap(
            mac,
            name=ap_name,
            ap_group=_first(row, "Group", "AP Group", "Group Name"),
            md_ip=switch_ip,
            md_name=md_name,
            md_config_path=md_config_path,
            serial=ap_serial,
            # The AP's OWN management IP -- distinct from switch_ip (its anchor MD's IP).
            # This is what rollback SSHes into. Note it can go stale: once an AP converts
            # to AOS10 it gets a new DHCP lease, so this pre-migration value may no longer
            # be current -- the rollback flow re-checks Central's inventory first when a
            # Central session is available (see docs/assets/app.js rollback flow).
            ap_ip=_first(row, "IP Address", "AP IP Address", "IP Addr"),
            # UNVERIFIED exact key -- used only for the best-effort hardware
            # compatibility check (see ap_model_support.yaml / _model_support()).
            model=_first(row, "AP Type", "Model Name", "Model"),
        )
    if skipped_no_mac:
        # This is the single most likely symptom of a wrong field-name guess for this
        # firmware -- surface it loudly instead of silently returning a short list.
        # Inspect the raw showcommand response (the "raw" key in this endpoint's own
        # JSON response, or GET /api/aos8/show?command=show+ap+database+long) to find
        # the actual key name and fix the guesses in app.py's aos8_aps().
        debug_log.event(
            "AP Inventory",
            f"{skipped_no_mac} row(s) from {endpoints['aos8']['show_ap_database_command']} had no recognized MAC "
            "field and were skipped -- the field-name guess likely doesn't match this firmware.",
            level="warning",
        )
    return jsonify({"raw": data, "tracked": _annotate_model_support(store.list_aps())})


def _controller_host_for_group(session_id, client, group):
    """IP of the controller a convert group's commands must be typed on: the one
    whose hierarchy node is the group's config_path, else the tracked anchor
    controller of the group's first AP, else the controller we're connected to
    (a standalone controller terminates its own APs)."""
    config_path = group.get("config_path")
    for switch in aos8_topology.get(session_id, []):
        if switch.get("ip") and switch.get("config_path") and switch.get("config_path") == config_path:
            return switch["ip"]
    for mac in group.get("ap_names", []):
        md_ip = (store.get_ap(mac) or {}).get("md_ip")
        if md_ip:
            return md_ip
    return client.host


def _run_convert_cli(client, host, commands, prompt_password=None, best_effort=0):
    """Type `commands` on the controller at `host` and return their outputs; raise
    with the controller's own message if it rejects one."""
    if not client.username or not client.password:
        raise RuntimeError("no controller login is held for this session -- disconnect and connect to the AOS8 controller again")
    results = controller_cli.run_commands(
        host, client.username, client.password, commands,
        port=int(endpoints["aos8"].get("controller_ssh_port", 22)), prompt_password=prompt_password,
        stop_on_error=not best_effort,
    )
    # The first `best_effort` commands are allowed to be refused (e.g. cancelling
    # when nothing is running, ahead of a clear-all).
    failed = next((r for r in results[best_effort:] if r["error"]), None)
    if failed:
        raise RuntimeError(f"controller {host} rejected `{failed['command']}`: {failed['output'] or failed['error']}")
    return {"controller": host, "commands": results}


def _convert_list_problem(client, host, sent_names):
    """Why it is NOT safe to run `ap convert active specific-aps` on this controller
    for exactly `sent_names`, or None if it is.

    "specific-aps" means *every AP on the controller's conversion list*, not the APs
    this tool was asked about -- and that list persists on the controller, so names
    staged weeks ago by anyone are still on it. Refuse unless the controller's list
    is exactly the operator's selection for that controller."""
    status = _run_convert_cli(client, host, [endpoints["aos8"]["ap_convert_status_command"]])
    parsed = controller_cli.parse_convert_status(status["commands"][0]["output"])
    wanted = {str(n).strip() for n in sent_names}
    listed = set(parsed["listed"])
    extra, missing = sorted(listed - wanted), sorted(wanted - listed)
    problems = []
    if extra:
        problems.append(
            f"the controller's conversion list also holds {len(extra)} AP(s) that are NOT in your selection and would be converted too: "
            + ", ".join(extra)
        )
    if missing:
        problems.append(f"{len(missing)} selected AP(s) are not on the controller's conversion list (stage them first): " + ", ".join(missing))
    if parsed["active"]:
        problems.append("a conversion job is already Active on this controller")
    if not problems:
        return None
    return (
        f"NOT executed on controller {host}: " + "; ".join(problems)
        + '. Use "Clear pending job" for this controller, stage only your selection again in Step 3, check the status, then execute.'
    )


def _convert_action(action_key, session_id, groups, build_payload, build_commands=None, prompt_password=None, best_effort=0, precheck=None):
    """Run a config-object POST once per (config_path, ap_names) group, since a batch of
    selected APs can legitimately span multiple MDs and each action has to land on the
    AP's own anchor MD, not the Mobility Master.

    Locks every AP across every group for the duration of the whole batch (see
    ap_lock.py) -- matters when the proxy agent is shared (config.yaml's
    proxy_agent.host: 0.0.0.0) so two people can't both start an action against the
    same AP without either knowing about the other. Locked upfront, atomically,
    before any REST call runs, so a conflict is caught before the batch starts
    rather than partway through it.
    """
    try:
        client = _aos8_client(session_id)
    except KeyError as exc:
        return error_response(exc, 401)

    all_macs = [mac for group in groups for mac in group.get("ap_names", [])]
    try:
        lock = ap_lock.held_for(all_macs, holder=request.remote_addr or "unknown", action=action_key)
        lock.__enter__()
    except ap_lock.ApLockError as exc:
        return error_response(exc, 409)

    try:
        results = []
        for group in groups:
            config_path = group.get("config_path") or "/md"
            ap_names = group.get("ap_names", [])
            # The GUI identifies APs by MAC (the tracking store's row key), but the
            # controller's `ap convert add ap-name <name>` takes the AP's NAME, so
            # translate here. An AP with no tracked name is sent as its MAC and
            # flagged -- refresh the inventory from the controller to pick its name up.
            sent_names, no_name = [], []
            for mac in ap_names:
                name = ((store.get_ap(mac) or {}).get("name") or "").strip()
                sent_names.append(name or mac)
                if not name:
                    no_name.append(mac)
            if no_name:
                debug_log.event(
                    "Convert", f"{action_key} @ {config_path}: no AP name tracked for {no_name}, sending the MAC instead", level="warning"
                )
            entry = {"config_path": config_path, "ap_names": ap_names, "sent_ap_names": sent_names}
            try:
                if build_commands and endpoints["aos8"].get("convert_transport", "ssh") == "ssh":
                    host = _controller_host_for_group(session_id, client, group)
                    entry["controller"] = host
                    if precheck:
                        problem = precheck(client, host, sent_names)
                        if problem:
                            raise RuntimeError(problem)
                    result = _run_convert_cli(client, host, build_commands(sent_names), prompt_password=prompt_password, best_effort=best_effort)
                else:
                    result = client.post_path(endpoints["aos8"][action_key], build_payload(sent_names), config_path=config_path)
                    refusal = _controller_refusal(result)
                    if refusal:
                        raise RuntimeError(f"controller refused the command: {refusal}")
                results.append({**entry, "result": result})
                debug_log.event(
                    "Convert", f"{action_key} @ {config_path} succeeded for {len(sent_names)} AP(s): {sent_names}", level="success"
                )
            except Exception as exc:  # noqa: BLE001
                results.append({**entry, "error": str(exc)})
                # The callers mark APs pre_validated/converting before the call runs;
                # don't leave them looking in-flight when the controller said no.
                if action_key in ("ap_convert_prevalidate", "ap_convert_active"):
                    for mac in ap_names:
                        store.set_state(mac, "failed", notes=f"{action_key}: {exc}"[:300])
                debug_log.event("Convert", f"{action_key} @ {config_path} FAILED for {sent_names}: {exc}", level="error")
        return jsonify({"groups": results})
    finally:
        lock.__exit__(None, None, None)


def _groups_from_body(body):
    """Accept either pre-grouped {config_path, ap_names} batches (preferred -- lets the
    GUI split a multi-MD selection automatically) or a flat ap_names/config_path pair
    for simple single-controller use."""
    groups = body.get("groups")
    if groups:
        return groups
    return [{"config_path": body.get("config_path", "/md"), "ap_names": body.get("ap_names", [])}]


@app.post("/api/aos8/convert/add")
def convert_add():
    body = request.get_json(force=True)
    groups = _groups_from_body(body)
    for group in groups:
        for mac in group.get("ap_names", []):
            store.upsert_ap(mac, state="discovered", md_config_path=group.get("config_path"))
    return _convert_action(
        "ap_convert_add", body.get("session_id"), groups, lambda ap_names: {"ap_names": ap_names},
        build_commands=lambda ap_names: [f"ap convert add ap-name {_cli_word(name)}" for name in ap_names],
        precheck=None if body.get("allow_active_job") else _active_job_problem,
    )


def _active_job_problem(client, host, sent_names):
    """Refuse to stage onto a controller whose conversion job is still Active.

    Observed on real hardware: a job left Active (even one that finished a year
    earlier) picks up APs added to the list and converts them straight away, with no
    Execute step. Staging must not reboot hardware by surprise, so the GUI has to
    ask the operator and resend with allow_active_job to go ahead."""
    status = _run_convert_cli(client, host, [endpoints["aos8"]["ap_convert_status_command"]])
    if controller_cli.parse_convert_status(status["commands"][0]["output"])["active"]:
        return (
            f"ACTIVE_JOB: a conversion job is already Active on controller {host}. APs added to its list now are likely to start "
            "converting immediately, without Execute."
        )
    return None


@app.post("/api/aos8/convert/delete")
def convert_delete():
    """Take the selected APs off their controllers' conversion lists
    (`ap convert delete ap-name <name>`), leaving every other entry alone -- the
    targeted alternative to the controller-wide clear-all."""
    body = request.get_json(force=True)
    groups = _groups_from_body(body)
    return _convert_action(
        "ap_convert_delete", body.get("session_id"), groups, lambda ap_names: {"ap_names": ap_names},
        build_commands=lambda ap_names: [f"ap convert delete ap-name {_cli_word(name)}" for name in ap_names],
    )


@app.post("/api/aos8/convert/prevalidate")
def convert_prevalidate():
    body = request.get_json(force=True)
    groups = _groups_from_body(body)
    for group in groups:
        for mac in group.get("ap_names", []):
            store.set_state(mac, "pre_validated")
    return _convert_action(
        "ap_convert_prevalidate", body.get("session_id"), groups, lambda ap_names: {},
        build_commands=lambda ap_names: ["ap convert pre-validate specific-aps"],
    )


def _cli_word(value):
    """One CLI argument: refuse anything that could break out of the command line,
    and quote it if it contains a space (AOS accepts "double quoted" arguments)."""
    text = str(value if value is not None else "").strip()
    if not text or any(ch in text for ch in '\r\n"?') or any(ord(ch) < 32 for ch in text):
        raise RuntimeError(f"value {text!r} can't be used in a controller command")
    return f'"{text}"' if " " in text else text


def _convert_active_command(firmware):
    """The documented `ap convert active specific-aps ...` line for a firmware source.

    activate / local-flash / server http are confirmed against HPE's CLI reference and
    migration guide. The tftp, ftp and scp argument orders are UNVERIFIED best guesses
    (the guide only says the scp form takes a username, host and image filename)."""
    base = "ap convert active specific-aps"
    kind = (firmware.get("server_type") or "").lower()
    if kind == "activate":
        return f"{base} activate"
    image = _cli_word(firmware.get("filename"))
    if kind == "local-flash":
        return f"{base} local-flash {image}"
    host = _cli_word(firmware.get("host"))
    if kind in ("http", "https"):
        path = (firmware.get("path") or "").strip().strip("/")
        return f"{base} server {kind} {host}" + (f" path {_cli_word(path)}" if path else "") + f" {image}"
    if kind in ("tftp", "ftp"):
        return f"{base} server {kind} {host} {image}"
    if kind == "scp":
        return f"{base} server scp {_cli_word(firmware.get('username'))} {host} {image}"
    raise RuntimeError(f"unknown firmware delivery method {kind!r}")


@app.post("/api/aos8/convert/execute")
def convert_execute():
    """Trigger `ap convert active`. Firmware delivery is either `local-flash <image>`
    or `server {ftp|tftp|http|https|scp} ... <image>` per HPE's docs -- both shapes are
    sent through in the payload since the exact REST object schema is UNVERIFIED."""
    body = request.get_json(force=True)
    groups = _groups_from_body(body)
    firmware = body.get("firmware", {})

    def build_payload(ap_names):
        if firmware.get("server_type") == "activate":
            # `ap convert active specific-aps activate` -- the AP image is chosen and
            # fetched through Aruba Activate, so there is no filename or server to
            # send. HPE's migration guide calls this option "available but not
            # currently recommended"; the AOS8 CLI reference lists it without comment.
            # UNVERIFIED REST field name, like the rest of this payload.
            return {"ap_names": ap_names, "mode": "specific-aps", "activate": True}
        payload = {"ap_names": ap_names, "mode": "specific-aps", "filename": firmware.get("filename")}
        if firmware.get("server_type") == "local-flash":
            payload["local_flash"] = firmware.get("filename")
        else:
            payload["server"] = {
                "type": firmware.get("server_type"),
                "host": firmware.get("host"),
                "port": firmware.get("port"),
                "path": firmware.get("path"),
                "username": firmware.get("username"),
                "password": firmware.get("password"),
            }
        return payload

    try:
        active_command = _convert_active_command(firmware)
    except RuntimeError as exc:
        return error_response(exc)
    for group in groups:
        for mac in group.get("ap_names", []):
            store.set_state(mac, "converting")
    response = _convert_action(
        "ap_convert_active", body.get("session_id"), groups, build_payload,
        build_commands=lambda ap_names: [active_command], prompt_password=firmware.get("password"),
        precheck=_convert_list_problem,
    )
    payload = response.get_json() if hasattr(response, "get_json") else None
    if payload and "groups" in payload:
        total_aps = sum(len(g.get("ap_names", [])) for g in payload["groups"])
        failed = [g for g in payload["groups"] if g.get("error")]
        summary = (
            f"AOS8→AOS10 migrator: conversion submitted for {total_aps} AP(s) across {len(payload['groups'])} controller(s)"
            + (f" -- {len(failed)} group(s) FAILED to submit" if failed else " -- all groups submitted successfully")
            + ". This confirms the batch was *submitted*, not that every AP has finished converting -- check Central or the Verify step for that."
        )
        notify_webhook("convert_execute_submitted", summary)
    return response


@app.post("/api/aos8/convert/cancel")
def convert_cancel():
    body = request.get_json(force=True)
    groups = _groups_from_body(body)
    for group in groups:
        for mac in group.get("ap_names", []):
            store.set_state(mac, "rolled_back", notes="Cancelled in-flight conversion")
    return _convert_action(
        "ap_convert_cancel", body.get("session_id"), groups, lambda ap_names: {},
        build_commands=lambda ap_names: ["ap convert cancel"],
    )


@app.post("/api/aos8/convert/clear-all")
def convert_clear_all():
    """Clear any pending `ap convert` job on the given controller(s). A stale job left
    outstanding (e.g. the operator navigated away instead of clicking Execute/Cancel)
    is a real hazard: an HPE Airheads report describes a leftover `active all-aps` job
    silently auto-converting newly-joining APs. This tool never issues `all-aps`
    (Execute always uses specific-aps), but a leftover `add`/`pre-validate` job can
    still linger -- this gives operators an explicit way to clear it rather than
    relying on it timing out or being forgotten. This is a controller-wide action
    (ap_names are irrelevant to `ap convert clear-all`), so it only needs config_paths,
    not an AP selection."""
    body = request.get_json(force=True)
    config_paths = body.get("config_paths") or ["/md"]
    groups = [{"config_path": cp, "ap_names": []} for cp in config_paths]
    return _convert_action(
        "ap_convert_clear_all", body.get("session_id"), groups, lambda ap_names: {},
        # A list can't be emptied out from under a job that is still Active, so stop
        # any job first; that cancel being refused (nothing running) is fine.
        build_commands=lambda ap_names: ["ap convert cancel", "ap convert clear-all"], best_effort=1,
    )


@app.get("/api/aos8/convert/status")
def convert_status():
    session_id = request.args.get("session_id")
    try:
        client = _aos8_client(session_id)
    except KeyError as exc:
        return error_response(exc, 401)
    config_path = request.args.get("config_path", "/md")
    command = endpoints["aos8"]["ap_convert_status_command"]
    try:
        if endpoints["aos8"].get("convert_transport", "ssh") == "ssh":
            # Conversion state lives on the controller the APs terminate on, so ask
            # that controller directly rather than the one we're logged in to.
            host = _controller_host_for_group(session_id, client, {"config_path": config_path})
            result = _run_convert_cli(client, host, [command])
            output = result["commands"][0]["output"]
            return jsonify({"controller": host, "cli_output": output, **controller_cli.parse_convert_status(output)})
        data = client.show_command(command, config_path=config_path)
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)
    return jsonify(data)


@app.post("/api/aos8/snapshot-config")
def aos8_snapshot_config():
    """Best-effort pre-conversion config snapshot. Config-retention gaps are already
    documented (native VLAN, AP1X, HTTP proxy, PPPoE, mesh settings aren't migrated
    into Central) -- this doesn't parse those specific fields out, since the exact
    AOS8 command and its response shape for a per-AP effective-config dump are
    UNVERIFIED (tries each candidate in endpoints.yaml's show_ap_config_commands in
    order). Stores whatever the controller returns, raw, in migration_store's
    config_snapshots table, so there's at least something concrete to compare
    against manually if rollback doesn't fully restore expected AP behavior.
    Best-effort per AP -- one AP's failure doesn't stop the rest of the batch."""
    body = request.get_json(force=True)
    session_id = body.get("session_id")
    aps = body.get("aps", [])  # [{mac, name, config_path}, ...]
    try:
        client = _aos8_client(session_id)
    except KeyError as exc:
        return error_response(exc, 401)

    commands = endpoints["aos8"].get("show_ap_config_commands", [])
    results = []
    for ap in aps:
        mac = ap.get("mac")
        ap_name = ap.get("name") or mac
        config_path = ap.get("config_path") or "/mm"
        if not mac or not ap_name:
            results.append({"mac": mac, "error": "missing mac or name"})
            continue
        saved = False
        errors = []
        for command_template in commands:
            command = command_template.format(ap_name=ap_name)
            try:
                data = client.show_command(command, config_path=config_path)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{command}: {exc}")
                continue
            store.save_config_snapshot(mac, command, data)
            results.append({"mac": mac, "command_used": command})
            saved = True
            break
        if not saved:
            results.append({"mac": mac, "error": "; ".join(errors) or "no candidate commands configured"})
    debug_log.event(
        "Config Snapshot", f"Snapshotted {sum(1 for r in results if 'command_used' in r)}/{len(aps)} AP(s) before conversion",
        level="success" if any("command_used" in r for r in results) else "warning",
    )
    return jsonify({"results": results})


@app.get("/api/tracking/config-snapshots")
def tracking_config_snapshots():
    return jsonify(store.list_config_snapshots(mac=request.args.get("mac")))


@app.post("/api/aos8/firmware-check")
def aos8_firmware_check():
    """Best-effort pre-flight check that the chosen firmware source is reachable
    before running `ap convert active`. Does not confirm the exact image file exists
    (AOS8 has no documented API for that) -- see firmware_check.py for what each
    server type's check actually verifies."""
    body = request.get_json(force=True)
    server_type = (body.get("server_type") or "").lower()

    if server_type == "local-flash":
        session_id = body.get("session_id")
        config_path = body.get("config_path", "/md")
        try:
            client = _aos8_client(session_id)
        except KeyError as exc:
            return error_response(exc, 401)
        # UNVERIFIED which of these commands this firmware actually supports -- tries
        # each in order (see endpoints.yaml) and uses whichever one the controller
        # accepts, rather than betting on a single guess.
        candidates = endpoints["aos8"].get("show_storage_commands") or [endpoints["aos8"].get("show_storage_command", "show storage")]
        errors = []
        for command in candidates:
            try:
                data = client.show_command(command, config_path=config_path)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{command}: {exc}")
                continue
            return jsonify(
                {
                    "reachable": True,
                    "detail": f'Controller responded to "{command}" -- review it below to confirm the image filename is present',
                    "raw": data,
                }
            )
        return jsonify({"reachable": False, "error": f"None of the candidate storage commands worked: {'; '.join(errors)}"})

    if server_type == "activate":
        # Nothing to probe on a server of yours: the image comes through Activate, so
        # the useful signal is whether Activate itself is reachable from here.
        result = firmware_check.check_http("device.arubanetworks.com", use_https=True)
        result["detail"] = (
            "device.arubanetworks.com (Activate), checked from the proxy agent's network -- "
            + str(result.get("detail") or result.get("error") or "")
        )
        return jsonify(result)

    result = firmware_check.check_firmware_source(
        server_type,
        host=body.get("host"),
        filename=body.get("filename"),
        path=body.get("path"),
        port=body.get("port"),
    )
    return jsonify(result)


@app.post("/api/network/central-reachability")
def network_central_reachability():
    """Best-effort pre-flight signal for a very common real-world failure mode: the AP
    converts fine but never shows up in Central because its VLAN can't reach Aruba's
    cloud onboarding services at all. Runs from the proxy agent's own network -- see
    firmware_check.check_central_reachability()'s docstring for why that's a signal,
    not a guarantee, if the AP's VLAN differs from the proxy agent's."""
    body = request.get_json(force=True) or {}
    results = firmware_check.check_central_reachability(central_host=body.get("central_host"))
    return jsonify(results)


@app.post("/api/aos8/rollback")
def aos8_rollback_to_campus():
    """Revert a fully-converted AP back to Campus/AOS8 mode.

    Per HPE's documented procedure, this is issued on the AP's own console -- the
    proxy agent SSHes directly to the AP's management IP and runs
    `convert-aos-ap cap <controller-address>`. Before that, if an AOS8 session and the
    AP's anchor-MD config_path are supplied, any pending conversion job on that MD is
    cancelled first (a documented prerequisite -- a pending job would otherwise try to
    re-convert the AP back to AOS10).
    """
    body = request.get_json(force=True)
    ap_host = body.get("ap_host")
    ap_username = body.get("ap_username")
    ap_password = body.get("ap_password")
    controller_address = body.get("controller_address")
    mac = body.get("mac")
    if not all([ap_host, ap_username, ap_password, controller_address]):
        return error_response("ap_host, ap_username, ap_password, and controller_address are required")

    # See ap_lock.py -- prevents two people on a shared proxy agent from both
    # rolling back (or converting) the same AP without either knowing about the
    # other. Locked for the whole precancel+SSH sequence below.
    try:
        lock = ap_lock.held_for([mac or ap_host], holder=request.remote_addr or "unknown", action="rollback")
        lock.__enter__()
    except ap_lock.ApLockError as exc:
        return error_response(exc, 409)

    try:
        precancel_result = None
        aos8_session_id = body.get("aos8_session_id")
        config_path = body.get("config_path")
        if aos8_session_id and config_path:
            try:
                client = _aos8_client(aos8_session_id)
                status = client.show_command(endpoints["aos8"]["ap_convert_status_command"], config_path=config_path)
                status_rows = _extract_rows(status, "Convert Status", "AP Convert Status")
                if any(str(_first(row, "Upgrade Status", "Status", default="")).lower() == "active" for row in status_rows):
                    precancel_result = client.post_path(endpoints["aos8"]["ap_convert_cancel"], {}, config_path=config_path)
            except Exception as exc:  # noqa: BLE001 -- best-effort; still attempt the SSH revert
                precancel_result = {"error": str(exc)}

        try:
            result = ssh_client.revert_to_campus_ap(ap_host, ap_username, ap_password, controller_address)
        except ssh_client.SSHCommandError as exc:
            if mac:
                store.set_state(mac, "failed", notes=f"Rollback SSH failed: {exc}")
            notify_webhook("rollback_failed", f"AOS8→AOS10 migrator: rollback FAILED for {mac or ap_host} -> {controller_address}: {exc}")
            return error_response(exc, 502)

        if mac:
            store.set_state(mac, "rolled_back", notes=f"Reverted via SSH: convert-aos-ap cap {controller_address}")
        debug_log.event("Rollback", f"{mac or ap_host}: reverted to Campus AP via {ap_host} -> {controller_address}", level="success")
        notify_webhook("rollback_completed", f"AOS8→AOS10 migrator: {mac or ap_host} reverted to Campus AP via {ap_host} -> {controller_address}")
        return jsonify({"ssh_result": result, "precancel": precancel_result})
    finally:
        lock.__exit__(None, None, None)


# ---------------------------------------------------------------------------
# Central
# ---------------------------------------------------------------------------


@app.post("/api/central/connect")
def central_connect():
    body = request.get_json(force=True)
    base_url = body.get("base_url") or config.get("central", {}).get("default_base_url")
    client_id = body.get("client_id")
    client_secret = body.get("client_secret")
    access_token = body.get("access_token")
    refresh_token = body.get("refresh_token")
    if not all([base_url, client_id, client_secret, access_token]):
        return error_response("base_url, client_id, client_secret, and access_token are required")

    client = CentralClient(base_url, client_id, client_secret, access_token, refresh_token)
    session_id = str(uuid.uuid4())
    central_sessions[session_id] = client
    debug_log.event("Central", f"Connected via {base_url}", level="success")
    return jsonify({"session_id": session_id})


def _central_client(session_id):
    client = central_sessions.get(session_id)
    if not client:
        raise KeyError("Unknown or expired Central session -- reconnect")
    return client


@app.post("/api/central/disconnect")
def central_disconnect():
    session_id = (request.get_json(force=True) or {}).get("session_id")
    central_sessions.pop(session_id, None)
    return jsonify({"status": "ok"})


@app.get("/api/central/sites")
def central_sites():
    try:
        client = _central_client(request.args.get("session_id"))
    except KeyError as exc:
        return error_response(exc, 401)
    try:
        data = client.list_sites(endpoints["central"]["sites"])
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)
    return jsonify(data)


@app.get("/api/central/devices")
def central_devices():
    try:
        client = _central_client(request.args.get("session_id"))
    except KeyError as exc:
        return error_response(exc, 401)
    params = {k: v for k, v in request.args.items() if k != "session_id"}
    try:
        data = client.list_devices(endpoints["central"]["devices"], params)
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)
    return jsonify(data)


@app.post("/api/central/devices/assign-site")
def central_devices_assign_site():
    body = request.get_json(force=True)
    serials = body.get("serials", [])
    site_id = body.get("site_id")
    device_type = body.get("device_type", "IAP")
    macs = body.get("macs", [])
    try:
        client = _central_client(body.get("session_id"))
    except KeyError as exc:
        return error_response(exc, 401)
    if not serials or site_id is None:
        return error_response("serials and site_id are required")
    try:
        results = client.associate_devices_to_site(endpoints["central"]["sites_associate"], serials, site_id, device_type)
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)
    ok_serials = {r["serial"] for r in results if "error" not in r}
    for mac, serial in zip(macs, serials):
        if serial in ok_serials:
            store.upsert_ap(mac, state="assigned_to_site", notes=f"Assigned to site {site_id}", central_site_id=site_id)
    failed = len(results) - len(ok_serials)
    debug_log.event(
        "Site Assignment", f"{len(ok_serials)} of {len(results)} AP(s) assigned to site {site_id}",
        level="success" if not failed else "warning",
    )
    return jsonify({"results": results})


@app.post("/api/central/verify")
def central_verify():
    """Post-migration verification: confirm a device is online in Central, its name
    matches what was recorded before migration, and (if assigned) it's on the intended
    site. Central's device inventory field names are UNVERIFIED beyond what
    aruba/central-automation-studio's own JS showed (serial, macaddr, name, site,
    group_name) -- _first() tries a few likely variants for status."""
    body = request.get_json(force=True)
    serial = body.get("serial")
    expected_name = body.get("expected_name")
    expected_site_id = body.get("expected_site_id")
    try:
        client = _central_client(body.get("session_id"))
    except KeyError as exc:
        return error_response(exc, 401)
    if not serial:
        return error_response("serial is required")
    try:
        data = client.list_devices(endpoints["central"]["devices"], {"serial": serial})
    except Exception as exc:  # noqa: BLE001
        return error_response(exc, 502)

    devices = _extract_rows(data, "devices", "result") or ([data] if isinstance(data, dict) and _first(data, "serial") else [])
    match = next((d for d in devices if _first(d, "serial", "sn") == serial), None)
    if not match:
        return jsonify({"found": False, "online": False, "name_match": False, "site_match": False})

    actual_name = _first(match, "name", "hostname")
    actual_site = _first(match, "site", "site_name", "site_id")
    status = str(_first(match, "status", "state", default="")).lower()
    return jsonify(
        {
            "found": True,
            "online": status in ("up", "online", "connected"),
            "status": status,
            # Current IP as Central sees it -- more trustworthy than the pre-migration
            # ap_ip in the tracking store for reaching an already-converted AP over SSH,
            # since the AP typically gets a new DHCP lease after converting to AOS10.
            "current_ip": _first(match, "ip_address", "ip"),
            "actual_name": actual_name,
            "name_match": (expected_name is None) or (actual_name == expected_name),
            "actual_site": actual_site,
            "site_match": (expected_site_id is None) or (str(actual_site) == str(expected_site_id)),
        }
    )


# ---------------------------------------------------------------------------
# Tracking
# ---------------------------------------------------------------------------


@app.get("/api/tracking")
def tracking_list():
    rows = store.list_aps(state=request.args.get("state"), ap_group=request.args.get("ap_group"))
    return jsonify(_annotate_model_support(rows))


@app.get("/api/tracking/in-progress")
def tracking_in_progress():
    """APs left in a "converting" or "pre_validated" state -- an action was started
    but never confirmed finished, most likely because the proxy agent restarted (or
    a browser tab was closed) mid-migration. The GUI surfaces this as a banner on
    connect so it's not just forgotten; it doesn't resume anything automatically."""
    return jsonify(store.list_in_progress())


@app.get("/api/tracking/audit-log")
def tracking_audit_log():
    """Append-only history of every state change any tracked AP has gone through --
    separate from /api/tracking, which only reflects each AP's *current* state.
    Written automatically by migration_store.upsert_ap() whenever a state actually
    changes, for compliance/change-management recordkeeping independent of the live
    tracking dashboard."""
    return jsonify(store.list_audit_log(mac=request.args.get("mac")))


@app.post("/api/tracking/import")
def tracking_import():
    """Bulk-import AP rows from a CSV parsed client-side (docs/assets/app.js) -- lets
    the AP database be seeded/planned offline without a live AOS8 session, per your
    CSV workflow request. Rows use the same field names as the live discovery flow."""
    body = request.get_json(force=True)
    rows = body.get("rows", [])
    if not isinstance(rows, list):
        return error_response("rows must be a list of objects")
    result = store.import_rows(rows)
    debug_log.event(
        "CSV Import", f"Imported {result['imported']} AP(s), {len(result['errors'])} row(s) skipped",
        level="success" if not result["errors"] else "warning",
    )
    return jsonify(result)


@app.post("/api/tracking/rollback-scope")
def tracking_rollback_scope():
    """Expand a rollback scope (single AP, AOS8 AP-group, or Central site) into the
    concrete list of tracked APs it covers, for the GUI to loop per-AP SSH rollback
    over. Group/site rollback is a GUI convenience -- the underlying AOS device
    operation is always per-AP (see README)."""
    body = request.get_json(force=True)
    scope = body.get("scope")
    value = body.get("value")
    if scope == "ap":
        ap = store.get_ap(value)
        return jsonify([ap] if ap else [])
    if scope == "group":
        return jsonify(store.list_by_group(value))
    if scope == "site":
        return jsonify(store.list_by_site(value))
    return error_response("scope must be one of: ap, group, site")


# NOTE: this catch-all <mac> route must stay registered AFTER the literal
# /api/tracking/import and /api/tracking/rollback-scope routes above, or Flask/Werkzeug
# matches those paths as mac="import" / mac="rollback-scope" instead.
@app.post("/api/tracking/<mac>")
def tracking_update(mac):
    body = request.get_json(force=True)
    store.upsert_ap(
        mac,
        name=body.get("name"),
        ap_group=body.get("ap_group"),
        state=body.get("state"),
        notes=body.get("notes"),
    )
    return jsonify(store.get_ap(mac))


if __name__ == "__main__":
    agent_config = config.get("proxy_agent", {})
    app.run(host=agent_config.get("host", "127.0.0.1"), port=agent_config.get("port", 8765), debug=False)
