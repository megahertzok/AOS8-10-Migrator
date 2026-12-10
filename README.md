# AOS8 → AOS10/Central AP Migrator

A GUI tool for the **AP-convert step** of migrating from an AOS8 controller-managed
network to AOS10, managed by Aruba Central. It does not touch WLAN/auth/config —
that stays manual in Central. It covers, end to end: AP inventory (live or CSV),
pre-flight validation, batch conversion, post-migration verification, scoped rollback
(single AP / group / site), migration tracking, and Central site assignment.

> **This is an unofficial, community-built tool.** It is not produced, reviewed, or
> supported by Hewlett Packard Enterprise or Aruba Networks, and does not use HPE's
> logo or Element mark. It follows the color, type, and voice guidance published at
> [design-system.hpe.design](https://design-system.hpe.design) as a courtesy to a
> consistent, familiar experience for HPE Aruba Networking engineers — that's a style
> choice, not a claim of affiliation. I'm just a guy trying to solve a problem and wanted to share it with the world.

## How this is put together

- **The site (`docs/`) is the entire GUI.** It's hosted on GitHub Pages at
  [https://megahertzok.github.io/AOS8-10-Migrator/](https://megahertzok.github.io/AOS8-10-Migrator/). If you're just using the tool,
  you never install or run anything — open that URL.
- **The proxy agent (`proxy-agent/`) is the only thing anyone runs locally**, and only
  because a browser page can't reach an AOS8 controller directly (self-signed cert,
  no CORS headers), call Central's API from a foreign origin, or open an SSH socket.
  It's a small Flask app that the GUI talks to over `localhost`, and it's the only
  thing that ever talks to your controller, Central, or an AP directly. One instance
  covers a whole site/engagement — it doesn't need to run per-person, just somewhere
  with network reach to the controller and APs (a jump box, or an engineer's laptop
  while on-site/VPN'd in). Point the GUI's "Proxy agent URL" field at wherever it's
  running.

## Running the proxy agent

**Requires Python 3.10 or newer** (needed for current, security-patched versions of
Pillow and requests — the launcher scripts check this and tell you clearly if your
`python3`/`python` is too old, rather than failing partway through a cryptic pip error).
On Windows use **Python 3.10–3.13**: `start_proxy_agent.bat` looks for one of those
through the `py` launcher (so it doesn't need to be on PATH) and skips newer installs,
whose pinned packages would have to be compiled from source.

1. Get it onto the machine that has network access to your controller/APs: the
   Connect step (step 1 in the GUI) has a **Download proxy agent (.zip)** link — it
   pulls the whole repo as a zip via GitHub's own archive endpoint, no separate build
   step to maintain. Unzip it and open the `proxy-agent` folder. (Or `git clone` the
   repo if you'd rather.)
2. **macOS**: double-click `start_proxy_agent.command`.  
**Windows**: double-click `start_proxy_agent.bat`.
  
   **Linux**: Coming soon!
   
   **macOS Note:** When you run start_proxy_agent.command from finder, it will bug you about it not being trusted and wanting to send it to the recycle bin. You'll have to go into system preferences, Privacy & Security then run it from the Security tab. This is only because I'm too poor for a code signing certificate.

3. Nothing to type — it creates a virtualenv, upgrades pip (needed for `pystray`'s
   macOS dependencies to install from prebuilt wheels instead of failing to compile —
   see "Known gaps" if this still fails for you), installs dependencies, and starts
   itself on `http://127.0.0.1:8765`.
4. **Look for its icon in your menu bar (Mac) or system tray (Windows).** That's the
   confirmation it's running — this isn't a silent background process. Click the icon
   for a menu: **Open GUI** (opens the tool in your browser — the proxy agent serves
   the GUI itself at `http://127.0.0.1:8765/`, so this works even without GitHub Pages),
   **Debug mode**, and **Quit**. On a headless machine with no display (e.g. a
   server-room jump box), it automatically falls back to console-only mode — set
   `proxy_agent.tray_icon: false` in `config.yaml` to skip the tray attempt entirely.
5. Open the GUI (the tray's "Open GUI," `docs/index.html` locally, or the live Pages
   URL) and, on the Connect step, confirm the Proxy Agent URL matches, then connect to
   your AOS8 Mobility Master and to Central. If you plan to use rollback, also fill in
   AP SSH credentials (or leave them blank to reuse your AOS8 login).
6. Everything else happens in the browser.

To let a team share one proxy agent instance, edit `proxy-agent/config.yaml`
(copied from `config.example.yaml` on first run) and set `proxy_agent.host: 0.0.0.0`,
then point everyone's GUI at `http://<that-machine's-ip>:8765`. In shared mode, the
proxy agent locks each AP for the duration of any conversion/rollback action against
it (`proxy-agent/ap_lock.py`) — if a second person tries to act on an AP someone
else already has in flight, they get a clear "already has an action in progress"
error (HTTP 409) instead of the two actions racing against the same hardware. A
stale lock (the request that held it crashed or was killed) is automatically
reclaimed after 15 minutes.

### Debug console

Click **Debug console** (top right of the GUI) any time to open a drawer showing every
REST call and SSH command the proxy agent makes in real time — method, URL, config_path,
SSH target host, the actual command run — with credentials/tokens always redacted
(`password=***`, `UIDARUBA=***`, etc). Toggle it on with the checkbox in the drawer, or
from the tray icon's menu. Off by default (`proxy_agent.debug: false` in `config.yaml`),
since it's meant for troubleshooting a specific run, not left on all the time.

### Live log viewer (proxy agent's own window)

Separately from the browser's Debug console, the proxy agent keeps a persistent,
color-coded log of what it's actually doing — connects, conversions, rollbacks, CSV
imports, errors — always on (not gated by Debug mode, which only adds the noisier
per-REST-call trace on top). Three ways to see it:

- **Tray icon → View Logs** opens a small native window (dark theme, matching the
  GUI) that tails the log live: <span style="color:#05cc93">green/bold</span> for
  success, plain gray for info, <span style="color:#ec8c25">orange</span> for
  warnings, <span style="color:#fc6161">red/bold</span> for errors.
- Run it directly: `python3 proxy-agent/log_viewer.py` (works even if the tray icon
  itself isn't available).
- Or just watch the raw file — no GUI needed: `tail -f proxy-agent/proxy_agent.log`.
  Each line is `TIMESTAMP [LEVEL] [category] message`, and it rotates automatically
  (3 backups, 2&nbsp;MB each) so it won't grow unbounded.

`proxy-agent/proxy_agent.log*` is gitignored, same as `config.yaml` and the tracking
database — it's local runtime state, never committed.

### Webhook notifications

Set `notifications.webhook_url` in `config.yaml` to get pinged (Slack incoming
webhooks work directly via `{"text": ...}`; any other JSON-accepting endpoint gets
the full payload too) so you don't have to babysit the browser tab. Two events fire
it: a conversion batch being **submitted** (`ap convert active`'s REST call
succeeded or failed — not confirmation that every AP has actually finished
converting, since AOS8 has no callback of its own for that; use the Execute step's
live-status panel or the Verify step for real completion), and a rollback actually
**completing** (that one genuinely runs synchronously, so it's true completion). A
broken or unconfigured webhook never breaks the action that triggered it — failures
are logged, not raised.

## Security model

- Controller, Central, and AP SSH credentials are entered in the browser and sent
  **only** to the proxy agent, over `http://<proxy-host>:8765`. They never reach
  GitHub or any third party.
- The proxy agent holds sessions/tokens in memory for the life of the process only —
  nothing is written to disk unless you deliberately add it to `config.yaml`.
- CORS on the proxy agent is restricted to the Pages origin plus localhost
  (`proxy_agent.allowed_origins` in `config.yaml`).
- `proxy-agent/config.yaml` and `proxy-agent/migration_state.db` are gitignored —
  never commit real credentials or migration history.
- SSH to APs uses `paramiko`'s `AutoAddPolicy` (accepts the AP's host key on first
  connect without a known_hosts prompt) — reasonable given the proxy agent already
  operates inside your trusted management network, but worth knowing.

### What the browser remembers

So you're not retyping hostnames/URLs every visit, the GUI saves a few fields to
`localStorage` (this browser only, never sent anywhere but the proxy agent you
configure): controller host, AOS8/AP SSH *usernames* (not passwords), Central base
URL and Client ID (not secrets/tokens), firmware source host/path, and the
tracking auto-refresh interval — plus the active session IDs so a page refresh
doesn't orphan a live connection. **Every password, secret, and token field is
deliberately excluded** — those live only in the form while you're using it and in
the proxy agent's memory for that request. **Clear saved data** (top right of the
GUI) wipes all of it and reloads the page. This is separate from — and doesn't
touch — actual migration history, which lives in the proxy agent's tracking
database (`proxy-agent/migration_state.db`), not the browser.

### Audit log

Separate from the Tracking dashboard's live-state CSV export (a snapshot of where
each AP is *right now*), the tracking database also keeps an append-only record of
every state change any tracked AP has ever gone through — written automatically
whenever `migration_store.upsert_ap()` sees a state actually change, so nothing has
to remember to log it at each of the many call sites that touch AP state across
`app.py`. **"Export audit log (CSV)"** on the Tracking dashboard downloads the full
history (timestamp, MAC, name, state before/after, notes) for compliance or
change-management recordkeeping independent of current state.

## The migration workflow, step by step

The GUI's left sidebar is a numbered, vertical checklist — follow it top to bottom.
This mirrors HPE's own documented procedure (VSG "Upgrading from ArubaOS 8 to 10" and
the AOS10 "Migrating controller managed APs" guide); each step maps to one of their
documented CLI stages. **Rollback** and the **Tracking dashboard** sit below a divider
in the sidebar, outside the numbered flow — rollback is only for when something needs
to be undone, tracking is available any time.

| # | Sidebar step | What it does | Underlying command |
|---|---|---|---|
| 1 | Connect | Logs into AOS8, Central, and (optionally) sets AP SSH creds for rollback | `POST /v1/api/login`, Central OAuth2 |
| 2 | AP inventory | Loads topology, then builds the AP database — live or from a CSV | `show switches`, `show ap database long` |
| 3 | Pre-flight checks | Stages APs, pre-validates licensing/group, tests the firmware source | `ap convert add`, `ap convert pre-validate` |
| 4 | Execute conversion | Reboots the selected APs into AOS10 | `ap convert active ... server/local-flash/activate ...` |
| 5 | Verify in Central | Confirms online status, name, and site match | Central device inventory |
| 6 | Assign to site | Places a converted-but-unassigned AP into its target site | `POST /central/v2/sites/associate` |
| &mdash; | Rollback *(optional)* | Cancels in-flight jobs, or SSHes to already-converted APs and reverts them | `ap convert cancel` / `convert-aos-ap cap <controller>` |
| &mdash; | Tracking *(always available)* | Dashboard of every AP's current state, with auto-refresh (15s&ndash;5min) | reads the local tracking store |

Fields marked with a red **\*** are required to move on; everything else (TLS
verification, refresh tokens, AP SSH credentials, firmware server auth) is optional —
rollback in particular is entirely optional and never blocks the main flow.

Execute has a **live status** panel: it auto-starts after you click "Execute
conversion" and polls `show ap convert-status` every 5s for the controller(s)
involved, so you can watch a batch progress without manually clicking "Refresh
status" back in Step 3. It stops automatically after 30 minutes if left running, or
any time via the Stop button. `show ap convert-status`'s exact response shape is
`UNVERIFIED`, same caveat as pre-validate's table — it finds whatever array of
per-item results the response contains rather than guessing specific field names.

## Getting your Aruba Central API credentials

The Connect step's Aruba Central card needs four things: **API Gateway base URL**,
**Client ID**, **Client secret**, and **Access token** (plus an optional **Refresh
token**). Per Aruba's own [Central API
FAQ](https://arubanetworking.hpe.com/techdocs/Archived/central/2.5.5/content/faqs/api.htm):

1. In Central, set the filter to **Global**, then go to **Maintain → Organization →
   Platform Integration → Rest API**.
2. Open the **My Apps & Tokens** tab and click **+ Add Apps & Token** to create an
   application — this is where you get the **Client ID** and **Client secret**.
3. Select that application and click **Generate** to create a token, then **Download
   Token** to get the **Access token** and **Refresh token**.
4. The **API Gateway base URL** is shown on the same page — it's region-specific
   (e.g. `apigw-uswest4.central.arubanetworks.com`). The Connect step's **Central
   region** dropdown lists all of Central's documented regions and auto-fills the URL
   field for you — pick "Custom / other" (or just edit the URL field directly) if
   yours isn't listed.

Access tokens expire after **2 hours**; the refresh token is valid for **14 days** and
lets the proxy agent refresh automatically without you regenerating anything by hand —
worth filling in even though the GUI marks it optional. The refresh happens
reactively (`central_client.py`'s `_request()` catches a 401, refreshes, and retries
once) rather than on a timer, which is simpler and self-correcting; a successful
refresh is logged as an always-on event (visible in the live log viewer, not just
Debug mode). Once the *refresh* token itself expires — 14 days — you'll get a clear
error telling you to generate a new one in Central and reconnect, instead of a raw
HTTP error. These same steps are also shown inline in the GUI itself (Connect step →
"How do I get these values?").

Site and device listing (`central_client.py`'s `list_sites()`/`list_devices()`) page
through Central's `offset`/`limit` convention automatically, so a large tenant's full
device inventory or site list isn't silently truncated to one page. A `429` from
Central (its own rate limiter, not a bug) is retried automatically with backoff — the
`Retry-After` header if Central sends one, else a fixed 2s — up to 3 attempts, both
here and in the per-device site-assignment loop, since both go through the same
`_request()`.

## Mobility Conductor / Mobility Device hierarchy

AOS 8 is not built around a single, all-powerful controller. Instead, it uses a hierarchical architecture where a **Mobility Conductor** (formerly known as a **Mobility Master**) manages one or more **Mobility Devices (MDs)**. Aruba updated the terminology as part of its modernization effort, but if you still say "Mobility Master," nobody on the networking team is going to look at you funny. Most of us know exactly what you mean.

The distinction matters because the Mobility Conductor is responsible for orchestration, configuration management, and providing a centralized view of the deployment. It is **not** where APs actually terminate. Every AP is anchored to a specific Mobility Device, and operational commands targeting an AP must be executed against the MD that owns that AP.

This can be confusing when you're looking at the environment from the top of the hierarchy. The AP is visible from the Conductor, the configuration is visible from the Conductor, and the AP may even *appear* to belong to the Conductor. But when it comes time to perform AP-local operations, Aruba expects those commands to be sent to the correct Mobility Device. 

If topology hasn't been loaded yet, AP rows fall back to `config_path: "/md"`, which only works correctly for a standalone controller (not a real MM with multiple MDs) — always load topology first in a real MM deployment. The Connect step has a **"This is a standalone controller"** checkbox specifically so this fallback is an intentional choice, not an accident: leaving it unchecked shows a warning on Inventory if topology hasn't been loaded, so a real-MM user who simply forgot doesn't silently get actions routed to the wrong controller. `show switches` on an actual standalone controller (no MM) is `UNVERIFIED` — confirm it returns something sensible (or errors cleanly) against real standalone hardware; the checkbox's own fallback (skip topology, target `/md` directly) doesn't depend on that either way.


## Pre-flight checks

Before executing a conversion, the Convert & Rollback tab surfaces:

- **AP hardware compatibility** — not every AP model supports `ap convert` (older
  AP-200 series can't run InstantOS past 6.5; some AP-325 units lack enough memory).
  "Check AP model compatibility" cross-references your selection against
  [`proxy-agent/ap_model_support.yaml`](proxy-agent/ap_model_support.yaml), a
  **best-known, deliberately incomplete** list seeded from community reports — a model
  that isn't in it is reported as "unknown, verify manually," never silently assumed
  safe. The Inventory table's Model column shows this for every tracked AP, not just
  the current selection.
- **Controller firmware version** — `ap convert` was introduced in ArubaOS 8.6.0.0;
  on older firmware the command doesn't exist and conversion fails confusingly. "Check
  controller firmware" cross-references your selected APs' anchor controller(s) against
  the version reported by `show switches` (also flagged in the Topology table on the
  Inventory tab) and warns if any are below the minimum.
- **Licensing and group assignment** — `ap convert pre-validate` itself checks that
  each AP is licensed on Central and reports which Central group it will land in.
  This *is* the licensing check; there's no separate Central API call for it. Run it
  and read the result before Execute. The response is broken out per-AP in a table
  where possible — `ap_convert_prevalidate`'s exact response shape is `UNVERIFIED`
  (see "Known gaps"), so rather than guess specific "status"/"reason" field names
  that could misrepresent a result if wrong, this finds whatever array of per-item
  results the response contains and shows each item's full raw content; if no array
  is found at all, it falls back to a note pointing at the raw JSON in the log below
  (now pretty-printed, not a single-line blob).
- **Convert commands are typed over SSH, not sent through REST** — `ap convert` is an
  exec-mode CLI command and a real Mobility Master answers "Invalid object" to the
  `ap_convert_*` REST objects. The proxy agent therefore opens an SSH session (TCP 22)
  from its own machine to each AP's anchor controller, logs in with the same account
  you connected with (held in memory only), and types `ap convert add ap-name ...`,
  `ap convert pre-validate specific-aps`, `ap convert active specific-aps ...`,
  `ap convert cancel` / `clear-all`, and `show ap convert-status`. The log shows each
  command and the controller's answer. That account must be able to SSH to the
  managed devices and land in enable mode. `convert_transport` in
  `proxy-agent/endpoints.yaml` switches back to REST.
- **Execute only runs when the controller's list is exactly your selection** —
  `ap convert active specific-aps` converts *every AP on the controller's own
  conversion list*, and that list (and an "Active" job) persists on the controller
  indefinitely, including names someone staged long ago. Before executing, the proxy
  reads `show ap convert-status` on each controller and refuses if the list holds any
  AP you didn't select, is missing one you did, or a job is already Active.
  "Clear pending job" runs `ap convert cancel` then `ap convert clear-all`; the status
  button in Step 3 reports the same comparison.
- **Firmware source without hosting an image** — two delivery methods avoid running
  your own server: **HPE cloud** sends HPE's documented
  `server http common.cloud.hpe.com path ccssvc/ccs-system-firmware-registry/IAP <image>`
  form (you still type the image filename), and **Activate** sends
  `ap convert active specific-aps activate` with no image details at all. HPE's
  migration guide describes `activate` as available but not currently recommended, so
  try it on a single AP first. The REST field used for it (`"activate": true`) is
  UNVERIFIED, like the rest of the `ap convert` payloads.
- **Firmware source reachability** — pick a delivery method (local-flash, or a
  tftp/ftp/http/https/scp server) and click "Test firmware source." This confirms the
  server/flash is *reachable*, not that the exact image file is present — AOS8 has no
  documented API for the latter. For local-flash, it tries a short list of candidate
  commands (`show storage`, `show image version`, `show flash` — see
  `endpoints.yaml`, none confirmed for certain against a real controller) and uses
  whichever one your firmware accepts, showing you the raw listing to eyeball the
  filename yourself.
- **Configuration-retention warnings** — always shown, from HPE's "Configuration
  retained or migrated" doc: the AP's native/management VLAN is never retained after
  conversion (it always assumes VLAN 1 on the uplink); AP1X, HTTP proxy, PPPoE, and
  mesh settings stay on the AP but are **not** migrated into Central, and a mismatch
  can make the AP flap and auto-restore. If your APs use any of these, configure the
  equivalent settings in the target Central AP group *before* converting.
- **Country code is permanent** — `ap convert` writes the controller's configured
  regulatory domain (country code) onto every AP it converts, and it **cannot be
  changed afterward** without a factory reset; it also permanently ties FCC-locked
  hardware to a US-only regulatory domain. The Pre-flight step shows a best-effort
  detected country code (via a `show ap regulatory-domain-profile` lookup — UNVERIFIED
  exact command, see `endpoints.yaml`) and requires you to check an acknowledgement box
  before Execute unlocks. If you're converting APs destined for a Central site in a
  *different* country than this controller, stop and re-home them from a controller in
  the correct region first — there is no supported way to fix this after the fact.
  ([source](https://airheads.hpe.com/discussion/ap-convert-command-in-86),
  [source](https://blog.theitrebel.com/2020/04/28/two-simple-words/))
- **Cluster auto-join** — always shown: a converted AP can automatically join an
  existing Instant/AOS10 cluster within radio range and inherit *that* cluster's
  configuration, which can look like a failed migration when the AP actually just
  landed somewhere unexpected. If a converted AP doesn't behave as expected, check for
  other clusters nearby before assuming the conversion itself failed. ([source](https://airheads.hpe.com/discussion/ap-convert-command-in-86))
- **AP → Central network reachability (approximate)** — a converted AP that never
  appears in Central is very often not a conversion problem at all, but its VLAN
  having no path to Aruba's cloud onboarding services. "Check reachability" probes
  `device.arubanetworks.com` (Activate) and your configured Central Gateway host —
  but from the *proxy agent's* network, not the AP's own VLAN, so treat it as a useful
  signal, not a guarantee, if those differ. DNS and NTP on the AP's VLAN can't be
  tested from here at all — confirm those manually; a badly-skewed clock can break
  the TLS handshake to Central on its own.
- **Backup AP config (recommended)** — "Snapshot config for selected APs" pulls a
  best-effort raw config dump per AP and saves it locally before you convert, so
  there's something concrete to compare against if rollback doesn't fully restore
  expected behavior (exactly the VLAN/AP1X/proxy/PPPoE/mesh gaps above). The AOS8
  command for a per-AP effective-config dump is `UNVERIFIED` (tries a few candidates
  in `endpoints.yaml`'s `show_ap_config_commands`) and the response isn't parsed into
  specific fields — it's stored raw for manual reference, not a structured diff.
  "Export saved snapshots (JSON)" downloads everything captured so far.

## Post-migration verification

"Verify selected in Central" (Convert & Rollback tab) checks each selected AP's
serial against Central's device inventory and reports: found, online, whether its
Central name matches what was recorded pre-migration, and whether its site matches
the intended target (once assigned). It doesn't block anything — it's a checklist, not
a gate — so you can also cross-check the older way HPE's own guide suggests: look at
`show ap lldp neighbors` from the AP's switch port; a still-AOS8 AP shows as a CAP,
a converted one shows as an IAP.

**If a converted AP never shows up in Central at all**, before assuming this tool
did something wrong, check your Central instance's version. Historically, converted
AP-3xx units weren't recognized by Central — support was added as of the March 2021
update to Central v2.5.3. An unusually old or non-standard Central deployment could
still hit this. (See also "AP → Central network reachability" above — a much more
common cause of the same symptom, and one this tool can actually check for.)

### If the proxy agent restarts mid-migration

Any AP left in a `converting` or `pre_validated` state means an action was started
but never confirmed finished — most likely the proxy agent restarted, or a browser
tab closed before a batch completed. A banner appears at the top of the GUI (any
page, no AOS8/Central session required — it's a pure read of the local tracking
database) listing how many; "Dismiss" won't nag you again for the same count, but it
comes back if the number changes. Nothing resumes automatically — review the
Tracking dashboard and decide per-AP whether to re-check status, re-run pre-validate,
or treat it as done.

## Clearing a stale conversion job

This tool never uses `ap convert active all-aps` — Execute always targets
`specific-aps` — specifically because a community report on HPE Airheads describes a
leftover `all-aps` job silently converting newly-joining APs that were never intended
for migration. Still, a job from `add`/`pre-validate` can be left outstanding on a
controller if you navigate away instead of finishing or cancelling it. The Execute
step has a **"Clear pending job"** button (`ap convert clear-all`) for exactly that —
it's controller-wide, not limited to your current AP selection, so use it deliberately.

## Rollback — single AP, group, or site

HPE's docs are explicit that reverting AOS10 back to AOS8 **"cannot be performed at
the group level"** — it's always a per-AP command (`convert-aos-ap cap
<controller-address>`) issued on the AP's own console. This tool's "group" and "site"
rollback scopes are a GUI convenience: pick a scope, "Load matching APs" expands it to
the concrete AP list (via the local tracking store), and "Roll back scope" loops the
correct per-AP action for each one:

- If an AP is still mid-conversion (`converting`/`pre_validated`/`discovered`), it
  cancels the pending job (`ap convert cancel`) rather than attempting a revert.
- If an AP has already converted, the proxy agent SSHes directly to the AP's
  management IP and runs `convert-aos-ap cap <controller-address>`. Central's Remote
  Console was considered for this but turned out to be an interactive WebSocket
  terminal with no documented single-command API — direct SSH is the reliable path.
  The controller address is auto-filled from the AP's recorded anchor-MD IP.
- **IP staleness**: an AP typically gets a new DHCP lease once it's running AOS10, so
  the pre-migration IP AOS8 reported may no longer be current. If a Central session is
  connected, the rollback flow looks up the AP's *current* IP from Central's device
  inventory first and only falls back to the older recorded IP if that lookup fails.
- After a successful revert, re-run "Refresh AP list" on the Inventory tab and check
  the AP reappears under its `original_ap_group` (a column the tracking store
  preserves from first discovery, separate from the live `ap_group` field) to confirm
  it landed back where it started.
- **SSH host keys are trust-on-first-use**: the first SSH to a given AP IP pins its
  host key to `proxy-agent/ap_known_hosts` (local to your machine, never committed).
  A later connection to that same IP with a *different* key — an AP swapped in
  without updating this file, or a genuine on-path attacker — fails with a clear
  "host key ... does not match" error instead of connecting anyway. If you've
  legitimately re-provisioned an AP at that IP, delete its line from
  `ap_known_hosts` (or the whole file) and retry.

## CSV workflows

Every data table (AP Inventory, Tracking, unassigned-APs list on Site Assignment) has
an **Export CSV** button producing a real file download with the same columns as the
tracking store. AP Inventory also has **Import CSV**, which takes a hand-edited or
externally-exported list of APs. By default the file becomes your **working list**:
the inventory shows and selects only the APs in the file, every other tracked AP is
hidden and dropped from the selection, and **Refresh from controller** only pulls
details for the listed APs (the rest of the controller's AP database is left out of
the tracking store). "Show all tracked APs" goes back to the full list. Untick "Use
the file as my working list" to merge the file into the full list instead — useful
for planning a migration offline, before connecting to a controller.

Identify each AP with a `mac`, `name` or `serial` column — headings such as "AP Name",
"Serial Number" or "MAC Address" are recognised. Optional extra columns: `ap_group`,
`state`, `notes`, `md_ip`, `md_name`, `md_config_path`, `central_site_id`, `ap_ip`;
anything else is ignored, so you can keep your own notes columns in the same file. A
plain file with no header and one MAC, AP name or serial number per line also works.
MACs can be written `aa:bb:cc:dd:ee:ff`, `AA-BB-CC-DD-EE-FF`, `aabb.ccdd.eeff` or
`AABBCCDDEEFF`.

When an AOS8 session is connected, importing a working list immediately loads the
topology (unless "standalone controller" is ticked) and looks the listed APs up in the
controller's AP database, filling in each one's name, serial, MAC and anchor
controller. Entries the controller doesn't know are named in the banner. Rows given
only by name or serial are skipped in merge mode, since `mac` is the tracking store's
row key. The `ap convert` calls send each AP's **name** to the controller (the CLI
form is `ap convert add ap-name <name>`), looked up from the tracking store by MAC.
CSV
parsing/writing is hand-rolled in `docs/assets/app.js` (RFC4180-ish, handles quoted
fields with embedded commas) — no external library, so the page stays dependency-free
and works offline once loaded.

## Migration tracking

The proxy agent keeps a local SQLite table (`proxy-agent/migration_state.db`) of every
AP it's touched, since a fully-converted AP eventually leaves the AOS8 controller's own
visibility. State machine:

```
discovered → pre_validated → converting → converted_unassigned → assigned_to_site
                                    ↓
                               rolled_back (via cancel, or revert-to-campus)
                                    ↓
                                 failed
```

## Known gaps — read before relying on this against a real controller

AOS8's REST API mirrors its CLI hierarchy, but the exact object/action path names are
generated per firmware/controller and aren't fully enumerable from public docs. AP
inventory, topology, and conversion status are sourced through the documented
`showcommand` passthrough (`show switches`, `show ap database long`,
`show ap convert-status`, `show storage`), which is on solid ground — the CLI verb set
for `ap convert add/pre-validate/active/cancel/delete/clear-all` is also confirmed
against HPE's own docs. What's still `UNVERIFIED` in
[`proxy-agent/endpoints.yaml`](proxy-agent/endpoints.yaml) is the exact **REST object
name** each of those write actions maps to (no public doc confirms them) and the exact
JSON field names in showcommand responses (`app.py`'s `_first()`/`_extract_rows()`
helpers try several likely variants, matched case-insensitively as a fallback since
firmware versions have been observed to differ only in key casing). If the AP
inventory silently comes back short, check the proxy agent's log — `aos8_aps()` logs a
warning naming exactly how many rows it had to skip for lacking a recognized MAC
field, so a wrong guess is loud, not silent. Before relying on this against a real
controller:

1. Connect to the MM/controller in the GUI.
2. Open **Connect → Advanced: API diagnostics** and click **Discover API endpoints**
   (probes the controller's own live API index at `/api` after login) to find the real
   endpoint names, or run any `show ...` command directly with **Run a read-only show
   command** to see the raw JSON shape a field-name guess needs to match. Both are
   right there in the GUI now — no separate REST client needed.
3. Correct `proxy-agent/endpoints.yaml` to match, and adjust the field-name lists in
   `app.py` if the "Controller (MD)" column or AP serials don't populate correctly.

**SSH rollback** (`proxy-agent/ssh_client.py`) tries a non-interactive `exec_command`
first, which works for many Aruba CLI single-shot commands over SSH but not
necessarily all — some Aruba CLIs expect an interactive PTY instead, and a command
that triggers an immediate reboot may close the channel before an exit status is
flushed back. `run_ap_command()` now detects both symptoms (an `SSHException`, or
paramiko's exit status `-1`, its documented signal for "channel closed before an exit
status arrived") and automatically retries once via `invoke_shell()` — unit-tested
against mocked SSH behavior for both trigger paths, but still `UNVERIFIED` against a
real AP, since which path AOS10's `convert-aos-ap cap` actually needs can only be
confirmed against real hardware.

**Firmware pre-flight checks** (`proxy-agent/firmware_check.py`) confirm a server is
*reachable*, never that the specific image file exists — AOS8 doesn't expose an API
for that. Read each result's `detail`/`error` field, don't just trust `reachable: true`.

**AP model compatibility** (`proxy-agent/ap_model_support.yaml`) is a best-known,
deliberately incomplete list, not an official HPE support matrix — HPE doesn't publish
one this tool could fetch and parse. It's seeded from two community sources (see the
file itself); a model that matches neither its `unsupported` nor `caveats` list is
reported as "unknown," not "supported." Also UNVERIFIED: the exact key AOS8 uses for
an AP's model/type in `show ap database long` (`app.py`'s `aos8_aps()` tries "AP Type",
"Model Name", "Model" — adjust if your controller doesn't populate the Model column).

**Central error messages** now surface whatever human-readable description Central's
own error response carries (`central_client.py`'s `_format_error()` tries a few
common JSON keys — `description`, `error_description`, `message`, `error`) instead of
a bare HTTP status line, which is all a plain `resp.raise_for_status()` used to show.
This matters most for site assignment: a device that's already claimed under a
different Central customer/app instance, or an invalid `site_id`, now shows Central's
own explanation instead of just "409 Client Error." The exact key Central uses isn't
confirmed for every error type — if you hit one that comes back as a bare status
line, check the raw response body and add the key to `_format_error()`.

**Tray icon dependencies** (`pystray` + `Pillow`, for the menu-bar/system-tray icon):
on macOS, `pystray`'s Objective-C bindings (`pyobjc-core`) fail to *compile* against
recent Xcode if `pip` tries to build them from source — this happened in testing with
an old bundled `pip` (21.x). The launcher scripts now run `pip install --upgrade pip`
before installing requirements specifically to avoid this (a modern pip picks the
prebuilt wheel instead of trying to compile). If `start_proxy_agent.command` still
fails on this, run `pip install --upgrade pip` manually in the `venv` and retry.
Separately, `pystray` 0.19.x's macOS backend references `PIL.Image.ANTIALIAS`, which
Pillow &ge;10 removed — `tray.py` applies the standard compatibility shim
(`PIL.Image.ANTIALIAS = PIL.Image.Resampling.LANCZOS`) before importing `pystray`, so
this shouldn't surface, but it's the fix if a similar `AttributeError` reappears after
a dependency bump.

## Keeping the downloadable zip in sync

The Connect step's "Download proxy agent (.zip)" link points at a **committed** file,
[`docs/downloads/proxy-agent.zip`](docs/downloads/proxy-agent.zip) — not a live GitHub
archive — because GitHub's own repo-archive endpoint always zips the *entire* repo
(docs/ included), and there's no equivalent for just a subfolder. This keeps the
download scoped to exactly what you need to run, but it means the zip has to be
regenerated by hand whenever files under `proxy-agent/` change, before pushing:

```bash
cd AOS8-10-Migrator
rm -f docs/downloads/proxy-agent.zip
git ls-files --cached --others --exclude-standard proxy-agent | zip -q docs/downloads/proxy-agent.zip -@
```

That lists exactly the files git would track (same `.gitignore` rules — `config.yaml`,
`venv/`, `migration_state.db` stay excluded) and zips them with the `proxy-agent/`
path prefix intact, so unzipping produces a clean `proxy-agent/` folder.

## Explicitly out of scope

WLAN, authentication/security profiles, and general configuration migration into
Central — those stay manual.
