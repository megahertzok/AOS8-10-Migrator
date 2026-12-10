(function () {
  "use strict";

  const state = {
    proxyUrl: "http://localhost:8765",
    aos8SessionId: null,
    centralSessionId: null,
    aps: [], // tracked AP rows from /api/aos8/aps, /api/tracking, or a CSV import
    // When set, the AP inventory is limited to the APs in an imported file:
    // { macs: Set, names: Set (lowercased, for rows that had no mac), filename }.
    // null means "show every AP in the tracking store".
    listScope: null,
    selected: new Set(),
    unassignedSelected: new Set(),
    unassignedRows: [],
    sites: [],
    topology: [], // Mobility Controllers from /api/aos8/topology ("show switches")
    rollbackRows: [],
  };

  // ---------------------------------------------------------------- helpers

  async function api(method, path, { body, params } = {}) {
    const url = new URL(state.proxyUrl.replace(/\/$/, "") + path);
    if (params) {
      Object.entries(params).forEach(([k, v]) => v !== undefined && v !== "" && url.searchParams.set(k, v));
    }
    // Convert actions log in to each controller over SSH and type one command per
    // AP, which can take a minute for a large batch. Lock the action buttons and say
    // so while one runs -- a second click would only hit the per-AP lock.
    const isConvertAction = method === "POST" && path.startsWith("/api/aos8/convert/");
    if (isConvertAction) setConvertBusy(+1, path.split("/").pop());
    try {
      const resp = await fetch(url.toString(), {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.error || `Request failed (${resp.status})`);
      }
      return data;
    } finally {
      if (isConvertAction) setConvertBusy(-1);
    }
  }

  const CONVERT_ACTION_BUTTONS = ["btnConvertAdd", "btnConvertPrevalidate", "btnConvertDelete", "btnConvertExecute", "btnConvertCancel", "btnConvertClearAll"];
  let convertBusyCount = 0;
  function setConvertBusy(delta, action) {
    convertBusyCount = Math.max(0, convertBusyCount + delta);
    const busy = convertBusyCount > 0;
    if (delta > 0) {
      ["preflightLog", "convertLog"].forEach((id) => appendLog(id, `Running "${action}" on the controller(s) over SSH — this can take a minute for a large batch. Wait for the result below…`));
    }
    CONVERT_ACTION_BUTTONS.forEach((id) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      if (busy) {
        if (!btn.dataset.busyLabel) { btn.dataset.busyLabel = btn.textContent; btn.dataset.wasDisabled = btn.disabled ? "1" : ""; }
        btn.disabled = true;
        btn.textContent = "Working…";
      } else if (btn.dataset.busyLabel) {
        btn.textContent = btn.dataset.busyLabel;
        btn.disabled = btn.dataset.wasDisabled === "1";
        delete btn.dataset.busyLabel;
      }
    });
    // The Execute button's enabled state also depends on the country-code tick box.
    if (!busy) document.getElementById("btnConvertExecute").disabled = !document.getElementById("ackCountryCode").checked;
  }

  function setStatus(elId, text, kind) {
    const el = document.getElementById(elId);
    el.textContent = text;
    el.className = "status-line" + (kind ? " " + kind : "");
  }

  function appendLog(elId, text) {
    const log = document.getElementById(elId);
    log.textContent += `[${new Date().toLocaleTimeString()}] ${text}\n`;
    log.scrollTop = log.scrollHeight;
  }

  function formatDate(unixSeconds) {
    if (!unixSeconds) return "";
    try {
      return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(unixSeconds * 1000));
    } catch (err) {
      return new Date(unixSeconds * 1000).toLocaleString();
    }
  }

  // -------------------------------------------------------------- CSV helpers

  function toCSV(rows, columns) {
    const esc = (v) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [columns.join(",")];
    rows.forEach((row) => lines.push(columns.map((c) => esc(row[c])).join(",")));
    return lines.join("\n");
  }

  function parseCSV(text) {
    // Minimal RFC4180-ish parser: handles quoted fields, escaped quotes, commas/newlines
    // inside quotes. No external dependency, keeps the site offline-capable.
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
        } else {
          field += c;
        }
      } else if (c === '"') {
        inQuotes = true;
      } else if (c === ",") {
        row.push(field); field = "";
      } else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.length > 1 || row[0] !== "") rows.push(row);
        row = [];
      } else {
        field += c;
      }
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    if (!rows.length) return [];
    const headers = rows[0].map((h) => h.trim());
    return rows.slice(1).map((r) => Object.fromEntries(headers.map((h, idx) => [h, r[idx] !== undefined ? r[idx] : ""])));
  }

  function downloadCSV(filename, csvText) {
    const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function downloadJSON(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  const AP_CSV_COLUMNS = ["mac", "name", "ap_group", "original_ap_group", "state", "md_ip", "md_name", "md_config_path", "serial", "ap_ip", "central_site_id", "model", "notes"];

  // -------------------------------------------------------------- step nav

  document.getElementById("sidebar").addEventListener("click", (e) => {
    const btn = e.target.closest(".step");
    if (!btn) return;
    document.querySelectorAll(".step").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`panel-${btn.dataset.tab}`).classList.add("active");
    window.scrollTo({ top: 0 });
  });

  function markStepDone(step, done) {
    const el = document.getElementById(`check-${step}`);
    if (el) el.classList.toggle("done", !!done);
  }

  // -------------------------------------------------------------- session persistence
  // Session IDs (not credentials) are cached per-browser so a page refresh doesn't
  // orphan an active proxy-agent session. Cleared on explicit Disconnect or
  // "Clear saved data".

  const SESSION_KEY = "aos8-10-migrator-session";
  const FIELDS_KEY = "aos8-10-migrator-fields";

  // Convenience only -- so you don't retype hostnames/URLs every visit. Deliberately
  // excludes every password/secret/token field; those are never written to storage.
  const PERSISTED_FIELD_IDS = [
    "aos8Host", "aos8User", "aos8VerifyTls", "standaloneController",
    "centralBaseUrl", "centralClientId",
    "apSshUser",
    "fwServerType", "fwHost", "fwPort", "fwPath", "fwUsername",
    "trackingAutoRefresh",
  ];

  function saveSession() {
    try {
      localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({ proxyUrl: state.proxyUrl, aos8SessionId: state.aos8SessionId, centralSessionId: state.centralSessionId })
      );
    } catch (err) { /* private browsing / storage unavailable -- fine, just skip persistence */ }
  }

  function restoreSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved.proxyUrl) {
        state.proxyUrl = saved.proxyUrl;
        document.getElementById("proxyUrl").value = saved.proxyUrl;
      }
      if (saved.aos8SessionId) {
        state.aos8SessionId = saved.aos8SessionId;
        document.getElementById("aos8Dot").className = "dot dot-on";
        setStatus("aos8Status", "Restored previous session (reload AP inventory to confirm it's still valid).", "ok");
        markStepDone("connect", true);
        fetchCountryCode();
      }
      if (saved.centralSessionId) {
        state.centralSessionId = saved.centralSessionId;
        document.getElementById("centralDot").className = "dot dot-on";
      }
    } catch (err) { /* ignore malformed/blocked storage */ }
  }

  function saveFields() {
    try {
      const values = {};
      PERSISTED_FIELD_IDS.forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        values[id] = el.type === "checkbox" ? el.checked : el.value;
      });
      localStorage.setItem(FIELDS_KEY, JSON.stringify(values));
    } catch (err) { /* private browsing / storage unavailable -- fine, just skip persistence */ }
  }

  function restoreFields() {
    try {
      const raw = localStorage.getItem(FIELDS_KEY);
      if (!raw) return;
      const values = JSON.parse(raw);
      PERSISTED_FIELD_IDS.forEach((id) => {
        const el = document.getElementById(id);
        if (!el || values[id] === undefined) return;
        if (el.type === "checkbox") el.checked = values[id];
        else el.value = values[id];
      });
    } catch (err) { /* ignore malformed/blocked storage */ }
  }

  function wirePersistedFields() {
    PERSISTED_FIELD_IDS.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener(el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input", saveFields);
    });
  }

  document.getElementById("btnClearSavedData").addEventListener("click", () => {
    if (!confirm("Clear saved connection info (hostnames, URLs, remembered session) from this browser? This does not delete any migration history -- that lives in the proxy agent's tracking store, not here.")) return;
    try {
      localStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(FIELDS_KEY);
    } catch (err) { /* ignore */ }
    location.reload();
  });

  // -------------------------------------------------------------- connect

  document.getElementById("proxyUrl").addEventListener("change", (e) => {
    state.proxyUrl = e.target.value.trim();
    saveSession();
  });

  document.getElementById("btnCheckProxy").addEventListener("click", async () => {
    state.proxyUrl = document.getElementById("proxyUrl").value.trim();
    try {
      await api("GET", "/api/health");
      setStatus("proxyStatus", "Proxy agent reachable.", "ok");
    } catch (err) {
      setStatus("proxyStatus", `Cannot reach proxy agent: ${err.message}`, "error");
    }
  });

  document.getElementById("btnAos8Connect").addEventListener("click", async () => {
    const host = document.getElementById("aos8Host").value.trim();
    const username = document.getElementById("aos8User").value.trim();
    const password = document.getElementById("aos8Pass").value;
    const verify_tls = document.getElementById("aos8VerifyTls").checked;
    if (!host || !username || !password) return setStatus("aos8Status", "Host, username, and password are required.", "error");
    try {
      const data = await api("POST", "/api/aos8/connect", { body: { host, username, password, verify_tls } });
      state.aos8SessionId = data.session_id;
      document.getElementById("aos8Dot").className = "dot dot-on";
      setStatus("aos8Status", `Connected to ${host}.`, "ok");
      markStepDone("connect", !!state.centralSessionId || true);
      saveSession();
      checkInProgress();
      fetchCountryCode();
    } catch (err) {
      document.getElementById("aos8Dot").className = "dot dot-off";
      setStatus("aos8Status", `Connect failed: ${err.message}`, "error");
    }
  });

  /** Best-effort: shows the controller's configured regulatory domain / country code
   * next to the pre-flight warning that `ap convert` permanently writes it onto every
   * AP it converts. Never blocks the workflow if the lookup itself fails. */
  async function fetchCountryCode() {
    const el = document.getElementById("countryCodeValue");
    if (!state.aos8SessionId || !el) return;
    try {
      const data = await api("GET", "/api/aos8/country-code", { params: { session_id: state.aos8SessionId } });
      el.textContent = data.country_code
        ? `${data.country_code} (double-check this is correct for the APs' destination before continuing)`
        : "could not be detected automatically — confirm manually on the controller before continuing";
    } catch (err) {
      el.textContent = "could not be detected automatically — confirm manually on the controller before continuing";
    }
  }

  document.getElementById("btnAos8Disconnect").addEventListener("click", async () => {
    try {
      if (state.aos8SessionId) await api("POST", "/api/aos8/disconnect", { body: { session_id: state.aos8SessionId } });
    } catch (err) { /* best-effort */ }
    state.aos8SessionId = null;
    document.getElementById("aos8Dot").className = "dot dot-off";
    setStatus("aos8Status", "Disconnected.", "");
    markStepDone("connect", false);
    saveSession();
  });

  document.getElementById("btnAos8Discover").addEventListener("click", async () => {
    try {
      requireAos8();
      const data = await api("GET", "/api/aos8/discover", { params: { session_id: state.aos8SessionId } });
      appendLog("diagnosticsLog", `Discover: ${JSON.stringify(data, null, 2)}`);
    } catch (err) {
      appendLog("diagnosticsLog", `ERROR: ${err.message}`);
    }
  });

  document.getElementById("btnRunShowCommand").addEventListener("click", async () => {
    try {
      requireAos8();
      const command = document.getElementById("showCommandInput").value.trim();
      const config_path = document.getElementById("showCommandConfigPath").value.trim() || undefined;
      if (!command) throw new Error('Enter a command, e.g. "show ap database long".');
      const data = await api("GET", "/api/aos8/show", { params: { session_id: state.aos8SessionId, command, config_path } });
      appendLog("diagnosticsLog", `${command}${config_path ? ` @ ${config_path}` : ""}: ${JSON.stringify(data, null, 2)}`);
    } catch (err) {
      appendLog("diagnosticsLog", `ERROR: ${err.message}`);
    }
  });

  // Central's own docs list per-region API Gateway domains (see the dropdown's
  // options) -- picking one auto-fills the actual URL field below, which stays the
  // single source of truth everywhere else in the app (connect, reachability check,
  // persistence) so nothing else needed to change to support this.
  document.getElementById("centralBaseUrlRegion").addEventListener("change", (e) => {
    if (e.target.value && e.target.value !== "custom") {
      document.getElementById("centralBaseUrl").value = e.target.value;
      saveFields();
    }
  });

  /** Reflects a restored/typed URL back onto the region dropdown, so a page reload
   * shows which region is active instead of always resetting to "Select a region…".
   * A URL that doesn't match any listed region (including one typed by hand) selects
   * "Custom / other" rather than silently clearing the field. */
  function syncCentralRegionFromUrl() {
    const url = document.getElementById("centralBaseUrl").value.trim();
    const select = document.getElementById("centralBaseUrlRegion");
    if (!url) { select.value = ""; return; }
    const match = Array.from(select.options).some((o) => o.value === url);
    select.value = match ? url : "custom";
  }

  document.getElementById("centralBaseUrl").addEventListener("input", syncCentralRegionFromUrl);

  document.getElementById("btnCentralConnect").addEventListener("click", async () => {
    const base_url = document.getElementById("centralBaseUrl").value.trim();
    const client_id = document.getElementById("centralClientId").value.trim();
    const client_secret = document.getElementById("centralClientSecret").value;
    const access_token = document.getElementById("centralAccessToken").value;
    if (!base_url || !client_id || !client_secret || !access_token) {
      return setStatus("centralStatus", "API Gateway base URL, Client ID, Client secret, and Access token are required.", "error");
    }
    const body = { base_url, client_id, client_secret, access_token, refresh_token: document.getElementById("centralRefreshToken").value || undefined };
    try {
      const data = await api("POST", "/api/central/connect", { body });
      state.centralSessionId = data.session_id;
      document.getElementById("centralDot").className = "dot dot-on";
      setStatus("centralStatus", "Connected to Central.", "ok");
      saveSession();
    } catch (err) {
      document.getElementById("centralDot").className = "dot dot-off";
      setStatus("centralStatus", `Connect failed: ${err.message}`, "error");
    }
  });

  document.getElementById("btnCentralDisconnect").addEventListener("click", async () => {
    try {
      if (state.centralSessionId) await api("POST", "/api/central/disconnect", { body: { session_id: state.centralSessionId } });
    } catch (err) { /* best-effort */ }
    state.centralSessionId = null;
    document.getElementById("centralDot").className = "dot dot-off";
    setStatus("centralStatus", "Disconnected.", "");
    saveSession();
  });

  function apSshCreds() {
    const user = document.getElementById("apSshUser").value.trim() || document.getElementById("aos8User").value.trim();
    const pass = document.getElementById("apSshPass").value || document.getElementById("aos8Pass").value;
    return { user, pass };
  }

  // ------------------------------------------------------------ inventory

  function requireAos8() {
    if (!state.aos8SessionId) throw new Error("Connect to the AOS8 controller first (Connect tab).");
  }

  /** Distinguishes "intentionally standalone" from "forgot to load topology on a
   * real MM" -- both silently fall back to targeting /md directly, but only one of
   * those is correct. See the standaloneController checkbox's field-hint on Connect. */
  function syncTopologyWarning() {
    const isStandalone = document.getElementById("standaloneController").checked;
    document.getElementById("noTopologyWarning").hidden = isStandalone || state.topology.length > 0;
  }

  document.getElementById("standaloneController").addEventListener("change", syncTopologyWarning);

  /** ap convert needs ArubaOS 8.6.0.0+ -- firmware_ok is true/false if the topology
   * endpoint could parse and compare the controller's version, or null/undefined if
   * the version string didn't parse (treated as "verify manually", not a pass). */
  function firmwareBadge(firmwareOk) {
    if (firmwareOk === true) return '<span class="status-line ok">8.6+ OK</span>';
    if (firmwareOk === false) return '<span class="status-line error">Below 8.6.0.0</span>';
    return '<span class="status-line">unknown &mdash; verify manually</span>';
  }

  async function ensureTopologyLoaded() {
    if (state.topology.length) return;
    const data = await api("GET", "/api/aos8/topology", { params: { session_id: state.aos8SessionId } });
    state.topology = data.switches || [];
  }

  document.getElementById("btnFirmwareVersionCheck").addEventListener("click", async () => {
    try {
      requireAos8();
      if (!state.selected.size) throw new Error("No APs selected — check some in the Inventory tab.");
      await ensureTopologyLoaded();
      const selectedAps = state.aps.filter((ap) => state.selected.has(ap.mac));
      const anchorIps = new Set(selectedAps.map((ap) => ap.md_ip).filter(Boolean));
      const controllers = state.topology.filter((sw) => anchorIps.has(sw.ip));
      if (!controllers.length) {
        setStatus("firmwareVersionStatus", "Couldn't match selected APs to a loaded controller — load Topology on the Inventory tab, then retry.", "error");
        return;
      }
      const failing = controllers.filter((sw) => sw.firmware_ok === false);
      const unknown = controllers.filter((sw) => sw.firmware_ok === null || sw.firmware_ok === undefined);
      const lines = controllers.map((sw) => `${sw.name || sw.ip}: ${sw.version || "unknown version"} — ${sw.firmware_ok === true ? "OK" : sw.firmware_ok === false ? "BELOW 8.6.0.0" : "unknown, verify manually"}`);
      const summary = lines.join("\n");
      if (failing.length) {
        setStatus("firmwareVersionStatus", `${failing.length} controller(s) below the minimum firmware for ap convert:\n${summary}`, "error");
      } else if (unknown.length) {
        setStatus("firmwareVersionStatus", `Couldn't confirm firmware version for ${unknown.length} controller(s) — verify manually before converting:\n${summary}`, "");
      } else {
        setStatus("firmwareVersionStatus", `All anchor controllers meet the 8.6.0.0 minimum:\n${summary}`, "ok");
      }
    } catch (err) {
      setStatus("firmwareVersionStatus", `Check failed: ${err.message}`, "error");
    }
  });

  async function loadTopology() {
    requireAos8();
    const data = await api("GET", "/api/aos8/topology", { params: { session_id: state.aos8SessionId } });
    state.topology = data.switches || [];
    const tbody = document.getElementById("topologyTableBody");
    tbody.innerHTML = "";
    state.topology.forEach((sw) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${sw.name || ""}</td><td>${sw.ip || ""}</td><td>${sw.location || ""}</td><td>${sw.config_path || "<span class='status-line error'>not found — uses /md</span>"}</td><td>${sw.type || ""}</td><td>${sw.status || ""}</td><td>${sw.model || ""}</td><td>${sw.version || ""}</td><td>${firmwareBadge(sw.firmware_ok)}</td>`;
      tbody.appendChild(tr);
    });
    syncTopologyWarning();
  }

  document.getElementById("btnLoadTopology").addEventListener("click", async () => {
    try {
      await loadTopology();
    } catch (err) {
      alert(err.message);
    }
  });

  /** model_support/model_support_reason come from the proxy agent's deliberately
   * incomplete ap_model_support.yaml check -- "unknown" is the honest default for
   * anything not in that list, not a silent pass. */
  function modelBadge(ap) {
    const model = ap.model || "unknown";
    const title = ap.model_support_reason ? ` title="${ap.model_support_reason.replace(/"/g, "&quot;")}"` : "";
    if (ap.model_support === "unsupported") return `<span class="status-line error"${title}>${model} — unsupported</span>`;
    if (ap.model_support === "caveat") return `<span class="status-line"${title} style="color:var(--warning)">${model} — caveat</span>`;
    return `<span class="status-line"${title}>${model}</span>`;
  }

  function renderApTable() {
    const tbody = document.getElementById("apTableBody");
    tbody.innerHTML = "";
    const groups = new Set();
    state.aps.forEach((ap) => {
      groups.add(ap.ap_group || "");
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><input type="checkbox" class="ap-check" data-mac="${ap.mac}" ${state.selected.has(ap.mac) ? "checked" : ""}></td>
        <td>${ap.name || ""}</td>
        <td>${ap.mac}</td>
        <td>${ap.serial || ""}</td>
        <td>${ap.ap_group || ""}</td>
        <td>${ap.md_name || ap.md_ip || ""}</td>
        <td>${modelBadge(ap)}</td>
        <td><span class="state-badge state-${ap.state}">${ap.state}</span></td>
        <td>${ap.notes || ""}</td>
      `;
      tbody.appendChild(tr);
    });

    tbody.querySelectorAll(".ap-check").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.selected.add(cb.dataset.mac);
        else state.selected.delete(cb.dataset.mac);
        updateSelectedCount();
      });
    });

    const bar = document.getElementById("groupFilterBar");
    bar.innerHTML = "<span class='hint-inline'>Select by group:</span>";
    groups.forEach((g) => {
      if (!g) return;
      const b = document.createElement("button");
      b.className = "secondary";
      b.textContent = g;
      b.addEventListener("click", () => {
        state.aps.filter((ap) => ap.ap_group === g).forEach((ap) => state.selected.add(ap.mac));
        renderApTable();
        updateSelectedCount();
      });
      bar.appendChild(b);
    });
  }

  // ---------------------------------------------------- imported working list

  function normalizeMac(mac) {
    const text = String(mac || "").trim();
    const digits = text.replace(/[:\-. ]/g, "").toLowerCase();
    return /^[0-9a-f]{12}$/.test(digits) ? digits.match(/.{2}/g).join(":") : text;
  }

  const lower = (v) => String(v || "").trim().toLowerCase();

  function inListScope(ap) {
    const scope = state.listScope;
    if (!scope) return true;
    return scope.macs.has(normalizeMac(ap.mac)) || scope.names.has(lower(ap.name)) || scope.serials.has(lower(ap.serial));
  }

  /** Lines of the imported file that don't match any AP in the table yet. Entries
   * given only by name or serial stay here until the controller has been asked
   * about them -- and for good if the controller doesn't know them either. */
  function unresolvedListEntries() {
    if (!state.listScope) return [];
    const macs = new Set(state.aps.map((ap) => normalizeMac(ap.mac)));
    const names = new Set(state.aps.map((ap) => lower(ap.name)));
    const serials = new Set(state.aps.map((ap) => lower(ap.serial)));
    return state.listScope.entries
      .filter((e) => !((e.mac && macs.has(e.mac)) || (e.name && names.has(e.name)) || (e.serial && serials.has(e.serial))))
      .map((e) => e.label);
  }

  /** APs in the working list the controller hasn't supplied details for -- without
   * a name the controller can't be told which AP to convert, and without an anchor
   * controller path the action lands on the wrong device. */
  function listApsMissingControllerDetails() {
    return state.aps.filter((ap) => !ap.name || !ap.md_ip);
  }

  /** Single place state.aps gets replaced. With an imported working list active,
   * everything outside that list is dropped from the table AND from the selection,
   * so pre-flight / convert / site assignment can't touch an AP that wasn't in the file. */
  function setApList(rows) {
    state.aps = (rows || []).filter(inListScope);
    if (state.listScope) {
      const visible = new Set(state.aps.map((ap) => ap.mac));
      state.selected.forEach((mac) => { if (!visible.has(mac)) state.selected.delete(mac); });
    }
    renderApTable();
    updateSelectedCount();
    renderListScopeBanner();
    markStepDone("inventory", state.aps.length > 0);
  }

  function renderListScopeBanner() {
    const banner = document.getElementById("listScopeBanner");
    const scope = state.listScope;
    banner.hidden = !scope;
    if (!scope) return;
    const missing = unresolvedListEntries();
    const noDetails = listApsMissingControllerDetails();
    let text = `Working list: ${state.aps.length} AP(s) from ${scope.filename}. Every other AP is hidden and can't be selected or converted.`;
    if (missing.length) {
      text += ` ${missing.length} entr${missing.length === 1 ? "y" : "ies"} from the file ${scope.lookedUp ? "not found on the controller" : "not looked up yet — connect and use \"Refresh from controller\""}: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", …" : ""}.`;
    }
    if (noDetails.length) {
      text += ` ${noDetails.length} AP(s) have no name or controller from the controller's AP database${scope.lookedUp ? " — the controller didn't report them" : " yet"}, so they can't be converted: ${noDetails.slice(0, 10).map((ap) => ap.name || ap.mac).join(", ")}${noDetails.length > 10 ? ", …" : ""}.`;
    }
    document.getElementById("listScopeText").textContent = text;
  }

  document.getElementById("btnClearListScope").addEventListener("click", async () => {
    state.listScope = null;
    try {
      setApList(await api("GET", "/api/tracking", {}));
      setStatus("csvImportStatus", "Showing every tracked AP again. Your selection was kept.", "");
    } catch (err) {
      renderListScopeBanner();
      setStatus("csvImportStatus", `Couldn't reload the full list: ${err.message}`, "error");
    }
  });

  // Column headings people actually use, mapped to this tool's field names. Compared
  // with case, spaces and punctuation removed ("AP Name", "ap_name", "Serial #" ...).
  const HEADER_ALIASES = {
    mac: "mac", macaddress: "mac", wiredmac: "mac", wiredmacaddress: "mac", apmac: "mac", apwiredmacaddress: "mac", ethernetmac: "mac",
    name: "name", apname: "name", hostname: "name", devicename: "name", ap: "name",
    serial: "serial", serialnumber: "serial", apserial: "serial", apserialnumber: "serial", serialno: "serial", sn: "serial",
    group: "ap_group", apgroup: "ap_group",
  };
  const fieldForHeader = (h) => HEADER_ALIASES[h.toLowerCase().replace(/[^a-z0-9]/g, "")] || h.trim().toLowerCase();
  const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

  /** Accepts a real CSV (header row with a MAC, AP name and/or serial number column)
   * or a bare one-per-line list of MACs / AP names / serial numbers with no header. */
  function parseApListFile(text) {
    const lines = parseCSV(text.replace(/^\uFEFF/, ""));
    const headerKeys = lines.length ? Object.keys(lines[0]) : (text.trim() ? [text.trim().split(/[\r\n,]/)[0].trim()] : []);
    const hasHeader = headerKeys.some((k) => ["mac", "name", "serial"].includes(fieldForHeader(k)));
    if (hasHeader) {
      return lines.map((row) => {
        const out = {};
        Object.entries(row).forEach(([k, v]) => {
          const key = fieldForHeader(k);
          const value = key === "mac" ? normalizeMac(v) : String(v || "").trim();
          if (value || !(key in out)) out[key] = value;
        });
        return out;
      });
    }
    // No header: parseCSV consumed the first line as one, so put it back. A value
    // that isn't a MAC could be a name or a serial number -- "ident" matches either.
    const firstCells = [headerKeys[0]].concat(lines.map((row) => Object.values(row)[0]));
    return firstCells
      .map((cell) => String(cell || "").trim())
      .filter(Boolean)
      .map((cell) => {
        const mac = normalizeMac(cell);
        return MAC_RE.test(mac) ? { mac } : { ident: cell };
      });
  }

  /** Pull the AP database from the controller. With an imported working list active
   * only the listed APs are fetched (matched by MAC, name or serial number), so the
   * rest of the controller's AP database stays out of this migration. */
  async function refreshFromController() {
    requireAos8();
    const scope = state.listScope;
    const before = new Set(state.aps.map((ap) => ap.mac));
    const data = scope
      ? await api("POST", "/api/aos8/aps", {
          params: { session_id: state.aos8SessionId },
          body: { only_macs: Array.from(scope.macs), only_names: Array.from(scope.names), only_serials: Array.from(scope.serials) },
        })
      : await api("GET", "/api/aos8/aps", { params: { session_id: state.aos8SessionId } });
    const tracked = data.tracked || [];
    if (scope) {
      scope.lookedUp = true;
      // APs listed by name or serial only show up here for the first time -- select them like the rest of the file.
      tracked.filter(inListScope).forEach((ap) => { if (!before.has(ap.mac)) state.selected.add(ap.mac); });
    }
    setApList(tracked);
    syncTopologyWarning();
  }

  function updateSelectedCount() {
    document.getElementById("selectedCountPreflight").textContent = state.selected.size;
    document.getElementById("selectedCountExecute").textContent = state.selected.size;
  }

  document.getElementById("btnLoadAps").addEventListener("click", async () => {
    try {
      await refreshFromController();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("selectAllAps").addEventListener("change", (e) => {
    if (e.target.checked) state.aps.forEach((ap) => state.selected.add(ap.mac));
    else state.selected.clear();
    renderApTable();
    updateSelectedCount();
  });

  document.getElementById("btnExportApsCsv").addEventListener("click", () => {
    downloadCSV("ap-inventory.csv", toCSV(state.aps, AP_CSV_COLUMNS));
  });

  document.getElementById("btnImportCsvTrigger").addEventListener("click", () => {
    document.getElementById("csvImportInput").click();
  });

  document.getElementById("csvImportInput").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const rows = parseApListFile(text);
      if (!rows.length) throw new Error("File had no AP rows.");
      const useAsWorkingList = document.getElementById("csvImportAsWorkingList").checked;
      // Rows with a mac go into the tracking store. Rows identified only by name or
      // serial number can't (mac is the row key) -- as a working list they're matched
      // against the controller's AP database instead.
      const macRows = rows.filter((r) => r.mac);
      const lookupRows = rows.filter((r) => !r.mac && (r.name || r.serial || r.ident));
      const blank = rows.length - macRows.length - lookupRows.length;
      if (!useAsWorkingList && !macRows.length) throw new Error("No row has a MAC. Rows with only a name or serial number need \"Use the file as my working list\" ticked.");
      const data = macRows.length
        ? await api("POST", "/api/tracking/import", { body: { rows: macRows } })
        : { imported: 0, errors: [], macs: [] };
      const skipped = data.errors.length + blank + (useAsWorkingList ? 0 : lookupRows.length);
      const skippedText = skipped ? ` ${skipped} row(s) skipped.` : "";
      if (useAsWorkingList) {
        const entries = rows
          .map((r) => ({
            label: r.name || r.serial || r.ident || r.mac,
            mac: r.mac ? normalizeMac(r.mac) : "",
            name: lower(r.name || r.ident),
            serial: lower(r.serial || r.ident),
          }))
          .filter((e) => e.label);
        state.listScope = {
          macs: new Set(entries.map((e) => e.mac).filter(Boolean)),
          names: new Set(entries.map((e) => e.name).filter(Boolean)),
          serials: new Set(entries.map((e) => e.serial).filter(Boolean)),
          entries,
          filename: file.name,
          lookedUp: false,
        };
        state.selected.clear();
      } else {
        state.listScope = null;
      }
      const tracked = await api("GET", "/api/tracking", {});
      if (useAsWorkingList) tracked.filter(inListScope).forEach((ap) => state.selected.add(ap.mac));
      setApList(tracked);
      if (!useAsWorkingList) {
        setStatus("csvImportStatus", `Imported ${data.imported} AP(s) into the full list.${skippedText}`, skipped ? "error" : "ok");
        return;
      }
      // A list only says WHICH APs; the controller knows each one's name, serial and
      // anchor controller, which conversion needs. Look them up straight away when connected.
      let lookupNote = " Not connected to the controller, so nothing was looked up — connect, then use \"Refresh from controller\".";
      let lookupFailed = !state.aos8SessionId;
      if (state.aos8SessionId) {
        setStatus("csvImportStatus", `Looking up the APs from ${file.name} on the controller…`, "");
        try {
          if (!document.getElementById("standaloneController").checked && !state.topology.length) await loadTopology();
          await refreshFromController();
          lookupNote = " Details looked up on the controller.";
        } catch (err) {
          lookupFailed = true;
          lookupNote = ` Looking them up on the controller failed: ${err.message}`;
        }
      }
      const missing = unresolvedListEntries().length;
      const noDetails = listApsMissingControllerDetails().length;
      setStatus(
        "csvImportStatus",
        `Working list set to ${state.aps.length} AP(s) from ${file.name}, all selected.${lookupNote}${missing ? ` ${missing} entr${missing === 1 ? "y" : "ies"} not matched.` : ""}${noDetails ? ` ${noDetails} AP(s) without controller details.` : ""}${skippedText}`,
        skipped || missing || noDetails || lookupFailed ? "error" : "ok"
      );
    } catch (err) {
      setStatus("csvImportStatus", `Import failed: ${err.message}`, "error");
    } finally {
      e.target.value = "";
    }
  });

  // -------------------------------------------------------------- convert

  function selectedMacs() {
    return Array.from(state.selected);
  }

  /** Group the current selection by each AP's anchor MD (config_path), so a batch
   * spanning multiple Mobility Controllers is executed as one action per MD instead
   * of accidentally landing on the wrong controller (or the Mobility Master, which
   * never terminates APs and can't run AP-local actions). */
  function selectedGroups() {
    const byPath = new Map();
    state.aps
      .filter((ap) => state.selected.has(ap.mac))
      .forEach((ap) => {
        const configPath = ap.md_config_path || "/md";
        if (!byPath.has(configPath)) byPath.set(configPath, []);
        byPath.get(configPath).push(ap.mac);
      });
    return Array.from(byPath.entries()).map(([config_path, ap_names]) => ({ config_path, ap_names }));
  }

  /** Convert actions are typed on the controller's CLI over SSH; show what was
   * typed and what the controller answered instead of a JSON blob. */
  function formatActionResult(result) {
    if (!result || !Array.isArray(result.commands)) return JSON.stringify(result, null, 2);
    return `on controller ${result.controller}\n` + result.commands.map((c) => `  # ${c.command}\n${(c.output || "(accepted, no output)").split("\n").map((l) => "    " + l).join("\n")}`).join("\n");
  }

  function logGroupResults(logId, label, groups) {
    (groups.groups || []).forEach((g) => {
      appendLog(logId, `${label} @ ${g.config_path} (${g.ap_names.length} AP${g.sent_ap_names ? ": " + g.sent_ap_names.join(", ") : ""}): ${g.error ? "ERROR " + g.error : formatActionResult(g.result)}`);
    });
  }

  document.getElementById("btnModelCompatCheck").addEventListener("click", () => {
    if (!state.selected.size) return setStatus("modelCompatStatus", "No APs selected — check some in the Inventory tab.", "error");
    const selectedAps = state.aps.filter((ap) => state.selected.has(ap.mac));
    const unsupported = selectedAps.filter((ap) => ap.model_support === "unsupported");
    const caveats = selectedAps.filter((ap) => ap.model_support === "caveat");
    const unknown = selectedAps.filter((ap) => !ap.model_support || ap.model_support === "unknown");
    const lines = [];
    unsupported.forEach((ap) => lines.push(`UNSUPPORTED — ${ap.name || ap.mac} (${ap.model || "unknown model"}): ${ap.model_support_reason || ""}`));
    caveats.forEach((ap) => lines.push(`CAVEAT — ${ap.name || ap.mac} (${ap.model || "unknown model"}): ${ap.model_support_reason || ""}`));
    unknown.forEach((ap) => lines.push(`unknown — ${ap.name || ap.mac} (${ap.model || "unknown model"}): verify manually`));
    const summary = lines.join("\n");
    // Note: the compatibility list only knows "unsupported"/"caveat" entries -- there's
    // no comprehensive "known good" list to match against, so "unknown" (verify
    // manually) is the honest outcome for most APs, not a rare edge case.
    if (unsupported.length) {
      setStatus("modelCompatStatus", `${unsupported.length} selected AP(s) are known-unsupported:\n${summary}`, "error");
    } else {
      setStatus("modelCompatStatus", `No known-unsupported models in this selection (${caveats.length} caveat(s), ${unknown.length} unverified — see list, this check is deliberately incomplete):\n${summary}`, caveats.length ? "" : "ok");
    }
  });

  /** ap_convert_prevalidate's exact REST response shape is UNVERIFIED (see README
   * "Known gaps") -- rather than guess specific field names for "status"/"reason"
   * (which could misrepresent the result if wrong), this finds whatever array of
   * per-item results the response contains and renders one row per item with its
   * full raw content, so pre-validate's per-AP detail is broken out visually
   * without fabricating a field mapping we can't confirm. Falls back to a note
   * pointing at the raw JSON log if no array is found anywhere in the response. */
  function findResultRows(result) {
    if (!result || typeof result !== "object") return null;
    for (const key of ["Pre-Validate", "AP Status", "Results", "aps", "APs"]) {
      if (Array.isArray(result[key])) return result[key];
    }
    for (const value of Object.values(result)) {
      if (Array.isArray(value) && value.length && typeof value[0] === "object") return value;
    }
    return null;
  }

  function apLabelFor(item) {
    for (const key of ["AP Name", "Name", "ap_name", "AP Wired MAC Address", "Wired MAC Address", "mac", "MAC Address"]) {
      if (item && item[key]) return item[key];
    }
    return null;
  }

  function renderPrevalidateTable(data) {
    const table = document.getElementById("prevalidateTable");
    const tbody = document.getElementById("prevalidateTableBody");
    const fallback = document.getElementById("prevalidateFallbackNote");
    tbody.innerHTML = "";
    let rowCount = 0;
    (data.groups || []).forEach((g) => {
      if (g.error) return;
      const rows = findResultRows(g.result);
      if (!rows) return;
      rows.forEach((item, idx) => {
        const tr = document.createElement("tr");
        const label = apLabelFor(item) || `AP #${idx + 1} @ ${g.config_path}`;
        const detail = typeof item === "object" ? JSON.stringify(item) : String(item);
        tr.innerHTML = `<td>${label}</td><td>${detail}</td>`;
        tbody.appendChild(tr);
        rowCount++;
      });
    });
    table.hidden = rowCount === 0;
    fallback.hidden = rowCount > 0;
  }

  document.getElementById("btnSnapshotConfig").addEventListener("click", async () => {
    try {
      requireAos8();
      const selectedAps = state.aps.filter((ap) => state.selected.has(ap.mac));
      if (!selectedAps.length) throw new Error("No APs selected — check some in the Inventory tab.");
      const aps = selectedAps.map((ap) => ({ mac: ap.mac, name: ap.name || ap.mac, config_path: ap.md_config_path }));
      const data = await api("POST", "/api/aos8/snapshot-config", { body: { session_id: state.aos8SessionId, aps } });
      const ok = data.results.filter((r) => r.command_used).length;
      const failed = data.results.filter((r) => r.error);
      setStatus(
        "snapshotConfigStatus",
        `Snapshotted ${ok}/${aps.length} AP(s).` + (failed.length ? ` ${failed.length} failed: ${failed.map((f) => `${f.mac} (${f.error})`).join("; ")}` : ""),
        failed.length === aps.length ? "error" : "ok"
      );
    } catch (err) {
      setStatus("snapshotConfigStatus", `Snapshot failed: ${err.message}`, "error");
    }
  });

  document.getElementById("btnExportSnapshots").addEventListener("click", async () => {
    try {
      const rows = await api("GET", "/api/tracking/config-snapshots", {});
      if (!rows.length) return setStatus("snapshotConfigStatus", "No saved snapshots yet.", "");
      downloadJSON("ap-config-snapshots.json", rows);
    } catch (err) {
      setStatus("snapshotConfigStatus", `Export failed: ${err.message}`, "error");
    }
  });

  document.getElementById("btnConvertAdd").addEventListener("click", async () => {
    try {
      requireAos8();
      const groups = selectedGroups();
      if (!groups.length) throw new Error("No APs selected — check some in the Inventory tab.");
      let data = await api("POST", "/api/aos8/convert/add", { body: { session_id: state.aos8SessionId, groups } });
      // A controller with a job still Active converts newly listed APs right away,
      // so the proxy agent refuses to stage there until you say so explicitly.
      const blocked = (data.groups || []).filter((g) => (g.error || "").startsWith("ACTIVE_JOB"));
      if (blocked.length) {
        logGroupResults("preflightLog", "Add", { groups: (data.groups || []).filter((g) => !blocked.includes(g)) });
        const count = blocked.reduce((n, g) => n + g.ap_names.length, 0);
        const go = confirm(
          `${blocked.length} controller(s) already have a conversion job ACTIVE:\n${blocked.map((g) => "  " + (g.controller || g.config_path)).join("\n")}\n\n` +
          `Adding ${count} AP(s) to those lists will most likely start converting them IMMEDIATELY — rebooting them into AOS10 — without the Execute step.\n\n` +
          `OK = add them anyway and let them convert now.\nCancel = don't add (use "Clear pending job" in Step 4 first for a controlled run).`
        );
        if (!go) {
          appendLog("preflightLog", `Not staged on ${blocked.length} controller(s) with an Active job (${count} AP). Nothing was sent to them.`);
          return;
        }
        data = await api("POST", "/api/aos8/convert/add", {
          body: { session_id: state.aos8SessionId, allow_active_job: true, groups: blocked.map((g) => ({ config_path: g.config_path, ap_names: g.ap_names })) },
        });
      }
      logGroupResults("preflightLog", "Add", data);
    } catch (err) {
      appendLog("preflightLog", `ERROR: ${err.message}`);
    }
  });

  document.getElementById("btnConvertDelete").addEventListener("click", async () => {
    try {
      requireAos8();
      const groups = selectedGroups();
      if (!groups.length) throw new Error("No APs selected — check some in the Inventory tab.");
      if (!confirm(`Remove ${state.selected.size} selected AP(s) from their controllers' conversion lists? Other APs on those lists are left alone.`)) return;
      const data = await api("POST", "/api/aos8/convert/delete", { body: { session_id: state.aos8SessionId, groups } });
      logGroupResults("preflightLog", "Remove from list", data);
    } catch (err) {
      appendLog("preflightLog", `ERROR: ${err.message}`);
    }
  });

  document.getElementById("btnConvertPrevalidate").addEventListener("click", async () => {
    try {
      requireAos8();
      const groups = selectedGroups();
      const data = await api("POST", "/api/aos8/convert/prevalidate", { body: { session_id: state.aos8SessionId, groups } });
      logGroupResults("preflightLog", "Pre-validate", data);
      renderPrevalidateTable(data);
    } catch (err) {
      appendLog("preflightLog", `ERROR: ${err.message}`);
    }
  });

  document.getElementById("btnConvertStatus").addEventListener("click", async () => {
    try {
      requireAos8();
      const groups = selectedGroups();
      const configPaths = groups.length ? groups.map((g) => g.config_path) : ["/md"];
      for (const config_path of configPaths) {
        const data = await api("GET", "/api/aos8/convert/status", {
          params: { session_id: state.aos8SessionId, config_path },
        });
        appendLog("preflightLog", `Status @ ${config_path}${data.controller ? " (controller " + data.controller + ")" : ""}: ${data.cli_output !== undefined ? "\n" + (data.cli_output || "(no output)") : JSON.stringify(data)}`);
        if (Array.isArray(data.listed)) {
          // "specific-aps" converts everything on the controller's own list, which
          // outlives this tool's sessions -- call out anything on it you didn't pick.
          const mine = new Set(state.aps.filter((ap) => state.selected.has(ap.mac) && (ap.md_config_path || "/md") === config_path).map((ap) => (ap.name || "").trim()));
          const extra = data.listed.filter((n) => !mine.has(n));
          const missing = Array.from(mine).filter((n) => n && !data.listed.includes(n));
          appendLog("preflightLog", extra.length || missing.length || data.active
            ? `CHECK @ ${config_path}: ${data.active ? "a conversion job is already ACTIVE on this controller. " : ""}${extra.length ? `${extra.length} AP(s) on the controller's conversion list are NOT in your selection and would be converted too: ${extra.join(", ")}. ` : ""}${missing.length ? `${missing.length} selected AP(s) are not on the list yet: ${missing.join(", ")}. ` : ""}Execute will refuse until the list matches your selection — use "Clear pending job" in Step 4, then stage again.`
            : `CHECK @ ${config_path}: the controller's conversion list matches your selection exactly (${data.listed.length} AP).`);
        }
      }
    } catch (err) {
      appendLog("preflightLog", `ERROR: ${err.message}`);
    }
  });

  // HPE's documented cloud source for AOS10 AP images (Migrating controller managed
  // APs to AOS 10): `... server http common.cloud.hpe.com path ccssvc/ccs-system-firmware-registry/IAP <image>`
  const HPE_CLOUD_FIRMWARE = { host: "common.cloud.hpe.com", path: "ccssvc/ccs-system-firmware-registry/IAP" };

  function firmwareParams() {
    const type = document.getElementById("fwServerType").value;
    if (type === "activate") return { server_type: "activate" };
    if (type === "hpe-cloud") {
      return { server_type: "http", ...HPE_CLOUD_FIRMWARE, filename: document.getElementById("fwFilename").value.trim() };
    }
    return {
      server_type: type,
      host: document.getElementById("fwHost").value.trim(),
      port: document.getElementById("fwPort").value ? Number(document.getElementById("fwPort").value) : undefined,
      path: document.getElementById("fwPath").value.trim(),
      filename: document.getElementById("fwFilename").value.trim(),
      username: document.getElementById("fwUsername").value.trim(),
      password: document.getElementById("fwPassword").value,
    };
  }

  /** Grey out the fields the chosen delivery method doesn't use, so "Activate"
   * visibly needs nothing and "HPE cloud" visibly needs only the image filename. */
  function syncFirmwareFields() {
    const type = document.getElementById("fwServerType").value;
    const isActivate = type === "activate";
    const isCloud = type === "hpe-cloud";
    const noServer = isActivate || isCloud || type === "local-flash";
    ["fwHost", "fwPort", "fwPath", "fwUsername", "fwPassword"].forEach((id) => {
      document.getElementById(id).disabled = noServer;
    });
    const filename = document.getElementById("fwFilename");
    filename.disabled = isActivate;
    filename.required = !isActivate;
    document.getElementById("fwFilenameRequired").hidden = isActivate;
    document.getElementById("fwHostRequired").hidden = noServer;
    document.getElementById("fwActivateNote").hidden = !isActivate;
    document.getElementById("fwHpeCloudNote").hidden = !isCloud;
  }
  document.getElementById("fwServerType").addEventListener("change", syncFirmwareFields);

  document.getElementById("btnFirmwareCheck").addEventListener("click", async () => {
    const fw = firmwareParams();
    try {
      const body = { ...fw };
      if (fw.server_type === "local-flash") {
        requireAos8();
        body.session_id = state.aos8SessionId;
        const groups = selectedGroups();
        body.config_path = groups[0] ? groups[0].config_path : "/md";
      }
      const data = await api("POST", "/api/aos8/firmware-check", { body });
      setStatus("firmwareCheckStatus", data.reachable ? `Reachable: ${data.detail || ""}` : `Not reachable: ${data.error || data.detail || ""}`, data.reachable ? "ok" : "error");
      if (data.raw) appendLog("preflightLog", `Storage listing: ${JSON.stringify(data.raw)}`);
    } catch (err) {
      setStatus("firmwareCheckStatus", `Check failed: ${err.message}`, "error");
    }
  });

  document.getElementById("btnCentralReachabilityCheck").addEventListener("click", async () => {
    try {
      const central_host = (document.getElementById("centralBaseUrl").value || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const data = await api("POST", "/api/network/central-reachability", { body: { central_host: central_host || undefined } });
      const lines = Object.entries(data).map(([label, result]) => `${result.reachable ? "OK" : "FAIL"} — ${label}: ${result.detail || result.error || ""}`);
      const anyFailed = Object.values(data).some((r) => !r.reachable);
      setStatus("centralReachabilityStatus", lines.join("\n"), anyFailed ? "error" : "ok");
    } catch (err) {
      setStatus("centralReachabilityStatus", `Check failed: ${err.message}`, "error");
    }
  });

  const ackCountryCodeBox = document.getElementById("ackCountryCode");
  const btnConvertExecuteEl = document.getElementById("btnConvertExecute");
  function syncExecuteButtonState() {
    btnConvertExecuteEl.disabled = !ackCountryCodeBox.checked;
  }
  ackCountryCodeBox.addEventListener("change", syncExecuteButtonState);
  syncExecuteButtonState();

  // ------------------------------------------------- live execute status
  // show ap convert-status's exact response shape is UNVERIFIED (same caveat as
  // pre-validate), so this uses its own generic per-item extraction -- named
  // distinctly from the Pre-flight table's helpers rather than sharing them, since
  // the two features are independent and this keeps them that way.

  let executeStatusTimer = null;
  let executeStatusStopAt = null;

  function findStatusRows(result) {
    if (!result || typeof result !== "object") return null;
    for (const key of ["Convert Status", "AP Convert Status", "Status", "aps", "APs"]) {
      if (Array.isArray(result[key])) return result[key];
    }
    for (const value of Object.values(result)) {
      if (Array.isArray(value) && value.length && typeof value[0] === "object") return value;
    }
    return null;
  }

  function statusItemLabel(item) {
    for (const key of ["AP Name", "Name", "ap_name", "AP Wired MAC Address", "Wired MAC Address", "mac", "MAC Address"]) {
      if (item && item[key]) return item[key];
    }
    return null;
  }

  async function pollExecuteStatusOnce(configPaths) {
    const tbody = document.getElementById("executeStatusTableBody");
    const table = document.getElementById("executeStatusTable");
    tbody.innerHTML = "";
    let rowCount = 0;
    for (const config_path of configPaths) {
      try {
        const data = await api("GET", "/api/aos8/convert/status", { params: { session_id: state.aos8SessionId, config_path } });
        const rows = findStatusRows(data);
        if (rows && rows.length) {
          rows.forEach((item, idx) => {
            const tr = document.createElement("tr");
            const label = statusItemLabel(item) || `AP #${idx + 1}`;
            tr.innerHTML = `<td>${config_path} &mdash; ${label}</td><td>${typeof item === "object" ? JSON.stringify(item) : String(item)}</td>`;
            tbody.appendChild(tr);
            rowCount++;
          });
        } else {
          const tr = document.createElement("tr");
          tr.innerHTML = `<td>${config_path}</td><td></td>`;
          if (data && data.cli_output !== undefined) {
            const pre = document.createElement("pre");
            pre.textContent = data.cli_output || "(no output)";
            tr.lastChild.appendChild(pre);
          } else {
            tr.lastChild.textContent = JSON.stringify(data);
          }
          tbody.appendChild(tr);
          rowCount++;
        }
      } catch (err) {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${config_path}</td><td>ERROR: ${err.message}</td>`;
        tbody.appendChild(tr);
        rowCount++;
      }
    }
    table.hidden = rowCount === 0;
    if (executeStatusStopAt && Date.now() > executeStatusStopAt) stopExecutePolling();
  }

  function startExecutePolling() {
    try {
      requireAos8();
    } catch (err) {
      return alert(err.message);
    }
    const groups = selectedGroups();
    if (!groups.length) return alert("No APs selected — check some in the Inventory tab.");
    stopExecutePolling();
    const configPaths = groups.map((g) => g.config_path);
    executeStatusStopAt = Date.now() + 30 * 60 * 1000; // auto-stop after 30 minutes
    pollExecuteStatusOnce(configPaths);
    executeStatusTimer = setInterval(() => pollExecuteStatusOnce(configPaths), 5000);
    document.getElementById("btnStartExecutePolling").disabled = true;
    document.getElementById("btnStopExecutePolling").disabled = false;
  }

  function stopExecutePolling() {
    if (executeStatusTimer) { clearInterval(executeStatusTimer); executeStatusTimer = null; }
    executeStatusStopAt = null;
    document.getElementById("btnStartExecutePolling").disabled = false;
    document.getElementById("btnStopExecutePolling").disabled = true;
  }

  document.getElementById("btnStartExecutePolling").addEventListener("click", startExecutePolling);
  document.getElementById("btnStopExecutePolling").addEventListener("click", stopExecutePolling);

  document.getElementById("btnConvertExecute").addEventListener("click", async () => {
    if (!ackCountryCodeBox.checked) return alert("Check the country-code acknowledgement in Step 3 before executing.");
    if (!confirm(`Execute conversion for ${state.selected.size} AP(s)? This reboots them into AOS10 and permanently writes the controller's country code onto each one.`)) return;
    try {
      requireAos8();
      const groups = selectedGroups();
      const firmware = firmwareParams();
      if (firmware.server_type !== "activate" && !firmware.filename) throw new Error("Enter the image filename in Step 3e (Firmware source), or choose Activate there.");
      const data = await api("POST", "/api/aos8/convert/execute", { body: { session_id: state.aos8SessionId, groups, firmware } });
      logGroupResults("convertLog", "Execute", data);
      startExecutePolling();
    } catch (err) {
      appendLog("convertLog", `ERROR: ${err.message}`);
    }
  });

  document.getElementById("btnConvertCancel").addEventListener("click", async () => {
    try {
      requireAos8();
      const groups = selectedGroups();
      const data = await api("POST", "/api/aos8/convert/cancel", { body: { session_id: state.aos8SessionId, groups } });
      logGroupResults("convertLog", "Cancel", data);
    } catch (err) {
      appendLog("convertLog", `ERROR: ${err.message}`);
    }
  });

  document.getElementById("btnConvertClearAll").addEventListener("click", async () => {
    try {
      requireAos8();
      const groups = selectedGroups();
      if (!groups.length) throw new Error("No APs selected — check some in the Inventory tab so their anchor controller(s) can be resolved.");
      const config_paths = groups.map((g) => g.config_path);
      if (!confirm(`Clear any pending ap convert job on ${config_paths.length} controller(s)? This is controller-wide, not limited to your current AP selection.`)) return;
      const data = await api("POST", "/api/aos8/convert/clear-all", { body: { session_id: state.aos8SessionId, config_paths } });
      const failed = (data.groups || []).filter((g) => g.error);
      setStatus("clearAllStatus", failed.length ? `${failed.length} controller(s) failed to clear — see debug log.` : `Cleared pending job on ${config_paths.length} controller(s).`, failed.length ? "error" : "ok");
    } catch (err) {
      setStatus("clearAllStatus", `Clear failed: ${err.message}`, "error");
    }
  });

  // ----------------------------------------------------- post-migration verify

  document.getElementById("btnVerifyCentral").addEventListener("click", async () => {
    if (!state.centralSessionId) return alert("Connect to Central first (Connect tab).");
    const rows = state.aps.filter((ap) => state.selected.has(ap.mac) && ap.serial);
    if (!rows.length) return alert("Select at least one AP with a known serial.");
    const tbody = document.getElementById("verifyTableBody");
    tbody.innerHTML = "";
    for (const ap of rows) {
      let result;
      try {
        result = await api("POST", "/api/central/verify", {
          body: { session_id: state.centralSessionId, serial: ap.serial, expected_name: ap.name, expected_site_id: ap.central_site_id },
        });
      } catch (err) {
        result = { found: false, online: false, name_match: false, site_match: false, error: err.message };
      }
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${ap.mac}</td><td>${ap.serial}</td>
        <td>${result.found ? "yes" : "no"}</td>
        <td>${result.online ? "yes" : "no"}</td>
        <td>${result.name_match ? "yes" : "no"}</td>
        <td>${result.site_match ? "yes" : "no"}</td>
      `;
      tbody.appendChild(tr);
    }
  });

  // -------------------------------------------------------------- rollback

  document.getElementById("btnLoadRollbackScope").addEventListener("click", async () => {
    const scope = document.getElementById("rollbackScope").value;
    let value;
    if (scope === "ap") {
      const macs = selectedMacs();
      if (!macs.length) return alert("Select an AP in the Inventory tab first.");
      value = macs[0];
    } else if (scope === "group") {
      value = document.getElementById("rollbackGroupValue").value.trim();
      if (!value) return alert("Enter an AP group name.");
    } else {
      value = document.getElementById("rollbackSiteValue").value;
      if (!value) return alert("Load Central sites (Site Assignment tab) and pick one.");
    }
    try {
      const rows = await api("POST", "/api/tracking/rollback-scope", { body: { scope, value } });
      state.rollbackRows = rows;
      const tbody = document.getElementById("rollbackScopeTableBody");
      tbody.innerHTML = "";
      rows.forEach((ap) => {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${ap.mac}</td><td>${ap.name || ""}</td><td>${ap.original_ap_group || ""}</td><td><span class="state-badge state-${ap.state}">${ap.state}</span></td><td>${ap.md_name || ap.md_ip || ""}</td>`;
        tbody.appendChild(tr);
      });
      appendLog("rollbackLog", `Loaded ${rows.length} AP(s) for scope "${scope}"=${value}.`);
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("btnRollbackExecute").addEventListener("click", async () => {
    if (!state.rollbackRows.length) return alert("Load a rollback scope first.");
    if (!confirm(`Roll back ${state.rollbackRows.length} AP(s)? In-flight conversions are cancelled; already-converted APs are reverted to Campus AP mode over SSH.`)) return;

    const { user: sshUser, pass: sshPass } = apSshCreds();

    for (const ap of state.rollbackRows) {
      if (ap.state === "converting" || ap.state === "pre_validated" || ap.state === "discovered") {
        try {
          requireAos8();
          const data = await api("POST", "/api/aos8/convert/cancel", {
            body: { session_id: state.aos8SessionId, groups: [{ config_path: ap.md_config_path || "/md", ap_names: [ap.mac] }] },
          });
          logGroupResults("rollbackLog", `Cancel ${ap.mac}`, data);
        } catch (err) {
          appendLog("rollbackLog", `${ap.mac}: cancel failed — ${err.message}`);
        }
        continue;
      }

      // Already converted -- SSH revert. Prefer Central's current IP over the
      // pre-migration ap_ip, since the AP typically gets a new DHCP lease post-conversion.
      let ap_host = ap.ap_ip;
      if (state.centralSessionId && ap.serial) {
        try {
          const verify = await api("POST", "/api/central/verify", { body: { session_id: state.centralSessionId, serial: ap.serial } });
          if (verify.current_ip) ap_host = verify.current_ip;
        } catch (err) {
          appendLog("rollbackLog", `${ap.mac}: Central IP lookup failed (${err.message}), falling back to last-known IP ${ap.ap_ip || "(none)"}`);
        }
      }
      if (!ap_host) {
        appendLog("rollbackLog", `${ap.mac}: no known IP to SSH to — skipped. Refresh AP inventory or connect Central to resolve this.`);
        continue;
      }
      if (!ap.md_ip) {
        appendLog("rollbackLog", `${ap.mac}: no anchor-controller IP recorded — skipped.`);
        continue;
      }
      try {
        const data = await api("POST", "/api/aos8/rollback", {
          body: {
            ap_host,
            ap_username: sshUser,
            ap_password: sshPass,
            controller_address: ap.md_ip,
            mac: ap.mac,
            aos8_session_id: state.aos8SessionId,
            config_path: ap.md_config_path,
          },
        });
        appendLog("rollbackLog", `${ap.mac}: reverted via SSH to ${ap_host} → ${ap.md_ip}. ${JSON.stringify(data)}`);
      } catch (err) {
        appendLog("rollbackLog", `${ap.mac}: SSH rollback failed — ${err.message}`);
      }
    }
  });

  // ------------------------------------------------------------- tracking

  function renderTrackingTable(rows) {
    const tbody = document.getElementById("trackingTableBody");
    tbody.innerHTML = "";
    rows.forEach((ap) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${ap.mac}</td>
        <td>${ap.serial || ""}</td>
        <td>${ap.name || ""}</td>
        <td>${ap.ap_group || ""}</td>
        <td>${ap.original_ap_group || ""}</td>
        <td>${ap.md_name || ap.md_ip || ""}</td>
        <td><span class="state-badge state-${ap.state}">${ap.state}</span></td>
        <td>${formatDate(ap.last_updated)}</td>
        <td>${ap.notes || ""}</td>
      `;
      tbody.appendChild(tr);
    });
    return rows;
  }

  let lastTrackingRows = [];

  document.getElementById("btnLoadTracking").addEventListener("click", async () => {
    try {
      const state_filter = document.getElementById("trackingStateFilter").value;
      const rows = await api("GET", "/api/tracking", { params: { state: state_filter } });
      lastTrackingRows = rows;
      renderTrackingTable(rows);
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("btnExportTrackingCsv").addEventListener("click", () => {
    downloadCSV("migration-tracking.csv", toCSV(lastTrackingRows, AP_CSV_COLUMNS.concat(["last_updated"])));
  });

  const AUDIT_LOG_CSV_COLUMNS = ["timestamp", "mac", "name", "state_before", "state_after", "notes"];

  document.getElementById("btnExportAuditLogCsv").addEventListener("click", async () => {
    try {
      const rows = await api("GET", "/api/tracking/audit-log", {});
      const formatted = rows.map((r) => ({ ...r, timestamp: formatDate(r.timestamp) }));
      downloadCSV("migration-audit-log.csv", toCSV(formatted, AUDIT_LOG_CSV_COLUMNS));
    } catch (err) {
      alert(`Audit log export failed: ${err.message}`);
    }
  });

  // -------------------------------------------------------------- sites

  function renderUnassignedTable(rows) {
    state.unassignedRows = rows;
    const tbody = document.getElementById("unassignedTableBody");
    tbody.innerHTML = "";
    state.unassignedSelected.clear();
    rows.forEach((ap) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><input type="checkbox" class="unassigned-check" data-mac="${ap.mac}" ${ap.serial ? "" : "disabled title='No serial captured for this AP yet — reload AP inventory after conversion.'"}></td>
        <td>${ap.serial || "<em>missing</em>"}</td>
        <td>${ap.mac}</td>
        <td>${ap.name || ""}</td>
        <td>${ap.ap_group || ""}</td>
      `;
      tbody.appendChild(tr);
    });
    tbody.querySelectorAll(".unassigned-check").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.unassignedSelected.add(cb.dataset.mac);
        else state.unassignedSelected.delete(cb.dataset.mac);
      });
    });
  }

  document.getElementById("btnLoadUnassigned").addEventListener("click", async () => {
    try {
      const rows = await api("GET", "/api/tracking", { params: { state: "converted_unassigned" } });
      renderUnassignedTable(rows);
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("btnExportUnassignedCsv").addEventListener("click", () => {
    downloadCSV("unassigned-aps.csv", toCSV(state.unassignedRows, AP_CSV_COLUMNS));
  });

  document.getElementById("selectAllUnassigned").addEventListener("change", (e) => {
    document.querySelectorAll(".unassigned-check:not(:disabled)").forEach((cb) => {
      cb.checked = e.target.checked;
      if (e.target.checked) state.unassignedSelected.add(cb.dataset.mac);
      else state.unassignedSelected.delete(cb.dataset.mac);
    });
  });

  function populateSiteSelects() {
    [document.getElementById("siteSelect"), document.getElementById("rollbackSiteValue")].forEach((select) => {
      select.innerHTML = "";
      state.sites.forEach((site) => {
        const opt = document.createElement("option");
        opt.value = site.site_id || site.id;
        opt.textContent = site.site_name || site.name || opt.value;
        select.appendChild(opt);
      });
    });
  }

  document.getElementById("btnLoadSites").addEventListener("click", async () => {
    try {
      if (!state.centralSessionId) throw new Error("Connect to Central first (Connect tab).");
      const data = await api("GET", "/api/central/sites", { params: { session_id: state.centralSessionId } });
      state.sites = data.sites || data.data || (Array.isArray(data) ? data : []);
      populateSiteSelects();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("btnAssignSite").addEventListener("click", async () => {
    const site_id = document.getElementById("siteSelect").value;
    const device_type = document.getElementById("deviceTypeSelect").value;
    const macs = Array.from(state.unassignedSelected);
    if (!macs.length) return alert("Select at least one AP.");
    if (!site_id) return alert("Load and pick a target site first.");
    const rowsByMac = new Map(state.unassignedRows.map((r) => [r.mac, r]));
    const serials = macs.map((mac) => rowsByMac.get(mac)?.serial).filter(Boolean);
    if (serials.length !== macs.length) {
      return alert("One or more selected APs is missing a serial number — reload AP inventory (Inventory tab) after conversion so serials are captured, then reload this list.");
    }
    try {
      const data = await api("POST", "/api/central/devices/assign-site", {
        body: { session_id: state.centralSessionId, serials, macs, site_id, device_type },
      });
      setStatus("assignStatus", `Assigned ${serials.length} AP(s) to site: ${JSON.stringify(data)}`, "ok");
      document.querySelectorAll(".unassigned-check:checked").forEach((cb) => {
        const row = state.unassignedRows.find((r) => r.mac === cb.dataset.mac);
        if (row) row.central_site_id = site_id;
      });
    } catch (err) {
      setStatus("assignStatus", `Assignment failed: ${err.message}`, "error");
    }
  });

  // -------------------------------------------------------------- debug console

  let debugPollTimer = null;
  let debugSince = 0;

  function renderDebugEntries(entries) {
    if (!entries.length) return;
    const log = document.getElementById("debugLogBody");
    entries.forEach((e) => {
      debugSince = Math.max(debugSince, e.ts);
      const time = new Date(e.ts * 1000).toLocaleTimeString();
      log.textContent += `[${time}] [${e.category}] ${e.message}\n`;
    });
    log.scrollTop = log.scrollHeight;
  }

  async function pollDebugLog() {
    try {
      const data = await api("GET", "/api/debug/log", { params: { since: debugSince || undefined } });
      document.getElementById("debugModeToggle").checked = data.enabled;
      renderDebugEntries(data.entries || []);
    } catch (err) { /* proxy agent not reachable yet -- stay quiet, the Connect step surfaces this */ }
  }

  document.getElementById("btnToggleDebug").addEventListener("click", () => {
    const drawer = document.getElementById("debugDrawer");
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) {
      pollDebugLog();
      if (!debugPollTimer) debugPollTimer = setInterval(pollDebugLog, 3000);
    }
  });

  document.getElementById("btnCloseDebug").addEventListener("click", () => {
    document.getElementById("debugDrawer").hidden = true;
  });

  document.getElementById("debugModeToggle").addEventListener("change", async (e) => {
    try {
      await api("POST", "/api/debug/mode", { body: { enabled: e.target.checked } });
    } catch (err) {
      alert(`Could not change debug mode: ${err.message}`);
      e.target.checked = !e.target.checked;
    }
  });

  // -------------------------------------------------------------- tracking auto-refresh

  let trackingAutoTimer = null;

  function armTrackingAutoRefresh() {
    if (trackingAutoTimer) { clearInterval(trackingAutoTimer); trackingAutoTimer = null; }
    const seconds = Number(document.getElementById("trackingAutoRefresh").value);
    if (seconds > 0) {
      trackingAutoTimer = setInterval(() => document.getElementById("btnLoadTracking").click(), seconds * 1000);
    }
  }

  document.getElementById("trackingAutoRefresh").addEventListener("change", armTrackingAutoRefresh);

  // ------------------------------------------------- in-progress banner
  // Surfaces APs left in "converting"/"pre_validated" from a previous proxy-agent
  // run (crash, restart, or a closed browser tab mid-migration) -- doesn't resume
  // anything automatically, just makes sure it isn't silently forgotten. This is a
  // pure DB read, no AOS8/Central session required, so it can run right at page load.

  const INPROGRESS_DISMISS_KEY = "aos8-10-migrator-inprogress-dismissed-count";

  async function checkInProgress() {
    try {
      const rows = await api("GET", "/api/tracking/in-progress", {});
      const banner = document.getElementById("inProgressBanner");
      if (!rows.length) { banner.hidden = true; return; }
      // Only re-show if the count changed since last dismissal, so a user who
      // dismissed it isn't nagged again every page load for the same APs.
      let dismissedAt = null;
      try { dismissedAt = Number(sessionStorage.getItem(INPROGRESS_DISMISS_KEY)); } catch (err) { /* ignore */ }
      if (dismissedAt === rows.length) { banner.hidden = true; return; }
      document.getElementById("inProgressBannerText").textContent =
        `${rows.length} AP(s) have an in-progress migration from a previous session. `;
      banner.hidden = false;
    } catch (err) { /* best-effort -- proxy agent may not be reachable yet, that's fine */ }
  }

  document.getElementById("inProgressBannerLink").addEventListener("click", (e) => {
    e.preventDefault();
    document.querySelector('.step[data-tab="tracking"]').click();
  });

  document.getElementById("btnDismissInProgressBanner").addEventListener("click", () => {
    const banner = document.getElementById("inProgressBanner");
    banner.hidden = true;
    try {
      const text = document.getElementById("inProgressBannerText").textContent;
      const count = Number((text.match(/\d+/) || [0])[0]);
      sessionStorage.setItem(INPROGRESS_DISMISS_KEY, String(count));
    } catch (err) { /* ignore */ }
  });

  // -------------------------------------------------------------- init

  restoreSession();
  restoreFields();
  syncCentralRegionFromUrl();
  syncFirmwareFields();
  wirePersistedFields();
  armTrackingAutoRefresh(); // in case a saved auto-refresh interval was just restored
  pollDebugLog();
  syncTopologyWarning();
  checkInProgress();
})();
