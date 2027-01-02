# Security Policy

Power (`ecoflow_panel`) is a Home Assistant add-on that monitors a grid-tied EcoFlow solar/battery
system, which runs with or without the grid. It also drives a **life-safety depletion alarm**. It
runs on the operator's own Home Assistant OS host (typically a Raspberry Pi) on a private LAN, and
signs in to the local Home Assistant Supervisor.

It is not a multi-tenant or internet-facing service. Its security still matters, because it can read
household telemetry and publish Home Assistant entities. When explicitly enabled, it can also send
write commands to the battery hardware.

## Supported versions

The add-on ships as a single rolling release from `main`, and only the **latest published version**
receives fixes. Upgrade to the newest tag before you report an issue, and include the version
(`GET /api/version` returns `{version, builtAt, ref}`).

| Version | Supported |
|---------|-----------|
| Latest published (`main`) | ✅ |
| Any older tag | ❌ (upgrade first) |

## Reporting a vulnerability

**Please do not open a public GitHub issue for security problems.**

Report privately via GitHub Private Vulnerability Reporting: open
[**tesseractAZ/power → Security → Report a vulnerability**](https://github.com/tesseractAZ/power/security/advisories/new).
Include:

- affected version (`ref` SHA if known) and component (server API, MQTT ingest,
  broadcast/TTS, config, SSH TUI, night-charge write path, …),
- a description and, ideally, a minimal reproduction,
- the impact you believe it has.

You'll get an acknowledgement. A fix or mitigation ships as a normal versioned release (tests +
adversarial review + deploy), with credit in the changelog if you'd like it.

## Security posture

### Trust boundary and network exposure

The add-on trusts its own host, the other add-ons on the Home Assistant Supervisor
network, and the local network it is installed on. It is designed so that nothing
outside that boundary needs to reach it.

| Port | Serves | Access control |
|------|--------|----------------|
| `8787/tcp` | Web dashboard, REST API, WebSocket, the browser console (`/console`), audio files for the speakers. Also the Ingress port. | Reads are open. Writes need write authorization (below). |
| `2323/tcp` | SSH control-room TUI | **Off by default** (`SSH_ENABLED: false`). Password login (`TUI_USERNAME` / `TUI_PASSWORD`); every login is refused until a password is set. |

- **Reads are unauthenticated by design.** Anything that can reach port 8787 can read telemetry,
  history and forecasts. The reason is the alarm: Home Assistant media players, Music Assistant and
  the SIP intercom fetch its chime and speech files from the add-on at alarm time. A credential
  check there would turn an alarm into silence.
- **Write authorization** accepts a request that meets any one of three conditions:
  - **Through Ingress:** The request arrives through **HA Ingress**. It needs an ingress header
    *and* a TCP peer that is the Supervisor itself, `172.30.32.2`.
    - The peer address is taken from the socket, never from a forwarded header.
    - The ingress header is either `X-Forwarded-Prefix`, which Home Assistant Core sets since
      2026.12, or the deprecated `X-Ingress-Path`.
    - Another add-on or a reverse proxy on the Supervisor network does not qualify this way. Its
      request may still meet one of the other two conditions.
  - **By origin:** The request carries an **`Origin`** in the add-on's same-origin list (plus any
    `TUI_TRUSTED_ORIGINS`).
  - **By token:** The request carries the **`X-Panel-Write-Token`**, a random token that is compared
    in constant time. It is stored at `/data/panel-write-token.txt` with mode 0600. To rotate it,
    delete the file and restart.
  - **Limits of the origin check:** The `Origin` condition stops a web page on another site from
    writing through a browser. It is not an identity check: a program on the LAN can send any
    header. Port 8787 is therefore a **trusted-LAN interface**. For remote access, use Home
    Assistant Ingress, which carries Home Assistant's own authentication.
- **The console is display-only.** The SSH TUI and the browser console at `/console`
  show the same screens and issue no commands.
  - **The browser console** refuses a WebSocket upgrade from an `Origin` outside the CORS list
    below. A request without an `Origin` passes. The console caps concurrent sessions at 16 and
    closes idle sessions after 5 minutes.
  - **The SSH server** gives one terminal per connection and refuses exec, sftp and port forwarding.
    Its limits:
    - It accepts at most 16 connections, 4 per address.
    - It closes a connection that receives nothing for 5 minutes, and ends one that has not logged
      in within 2 minutes.
    - It holds the terminal size a client asks for to 60–200 columns by 16–80 rows.
  - **Login:** With a password set, both transports require a login. Without one, the SSH console
    refuses every login. Usernames and passwords are never logged.
    - Each connection gets 3 attempts.
    - At most 10 failures in 10 minutes are allowed from one address. After that, that address alone
      is refused. A login that succeeds clears the count.
  - **The SSH host key** is generated on first start in `/data`. The add-on log prints its
    fingerprint at every start, so that you can compare it with what `ssh` shows on the first
    connection.
- **CORS** lets three kinds of origin read API responses: the add-on's own, Home Assistant's, and
  private-network or loopback origins. The last kind is `10.x`, `127.x`, `172.16–31.x`, `192.168.x`
  and single-label `<name>.local`, with any port or none. Other origins get no
  `Access-Control-Allow-Origin`.
- **Every POST, PUT and DELETE route requires write authorization**, and so do the three administrative reads: the write log, the add-on list and speaker discovery.
  - **Exceptions:** The only ones are the two loopback-only backup-hook routes described in the next bullet (v1.187.20).
  - **Build test:** `server/test/writeRoutesGated.test.ts` fails the build if any server module registers a write route with neither the write gate nor the loopback gate. The last two routes without the gate, the alert-outcome and vendor-history backfill routes, carry it since v1.187.16.
  - **Rate limits:** These routes are also rate-limited: chime, broadcast configuration, database export, statistics export, reserve floor, defective pack, alarm acknowledgement, maintenance and Energy settings check.
- **The two backup-window hook routes are loopback-only** (v1.187.20). The Supervisor's `backup_pre`
  / `backup_post` hook calls `POST /api/internal/backup-window/pre` and `/post` from inside the
  container, with no token.
  - **Who may call them:** They answer only a TCP peer on the container's own loopback (`127.0.0.1`,
    `::ffff:127.0.0.1`, `::1`). The address is read from the raw socket, never from a header. The
    LAN port and Ingress get 403.
  - **What they can do:** They can only pause and resume the database's WAL checkpoints (the merging
    of its write-ahead log) for a backup copy. If `post` never arrives, a 10-minute dead-man timer
    resumes them.
  - **Build test:** The write-route test scans every server module, so a route registered outside
    `index.ts` with neither gate fails the build.

Do not forward ports 8787 or 2323 to the internet.

### Device writes are off by default, bounded, and audited

With the shipped defaults (`NIGHT_CHARGE_MODE: advisory`, `CHARGE_NOW_RESPONSE: advisory`,
`WRITE_DEBUG_TOKEN` empty) the add-on changes no device setting on its own. The reserve floor and
the cloud-presence refresh below need only a request with write authorization. The write paths, and
what enables each:

| Write | Enabled by | Bounds |
|-------|-----------|--------|
| Night-charge **reserve raise** (`backupReserveSoc`) | `NIGHT_CHARGE_MODE: supervised` or `auto` (`auto` behaves exactly as `supervised`) | One raise per charge night, re-sent at most twice while it does not read back. With `ARB_COST_WINDOW: super_off_peak`, a charge in the next day's super-off-peak window can take the night's place. Validated into the panel's [10, 50] % range before any network call. Armed only after an announcement channel confirms delivery, and cancellable until it is restored. Readback-verified on apply and on revert. Restored at the window close, or at once on a cancel or a grid loss. A restore that does not read back is sent again, every quarter of an hour for up to a day. |
| Night **force-charge** (per-channel force-charge and its ceiling, `foceChargeHight`) | The above, plus one of two conditions. The cost force-charge needs `ARB_OBJECTIVE: cost` and `ARB_COST_MAX_SOC_PCT` above 50; set the latter to 50 to disable it. The line force-charge needs an outage line above 49 % (what the panel holds under a 50 % reserve), whatever those two options say. `ARB_COST_MAX_SOC_PCT` 50 does not stop the line force-charge; `NIGHT_CHARGE_MODE` `advisory` or the night's cancel does | Runs on a night whose reserve write has read back. Also on a line night whose reserve already read the target: same guards, but no reserve write proves the path first. Timed to reach its target by the window close, so a line night can start early in the window. Ceiling validated into [80, 100]. Switching it off is unconditional: cost target reached, window end, cancel, revert, grid loss, or a backstop of 7 hours (the cheap window plus one hour where that is longer). The switch-off is readback-verified, re-issued while it still reads on, and escalated aloud. |
| **Charge Now responder** | `CHARGE_NOW_RESPONSE: supervised` | Only ever switches the app's force-charge **off**, during on-peak grid buying. |
| **Reserve floor** set by the owner | `POST /api/reserve-floor` with write authorization | [10, 50] %; refused while a night-charge write holds the reserve up. |
| Cloud-presence refresh | `POST /api/device/refresh-cloud/:sn` with write authorization | Re-sends the last reserve value read from the panel; 30 s per-device cooldown. |
| Raw command (debug) | `WRITE_DEBUG_TOKEN` set, plus write authorization, plus that token on the request | Command-set allow-list, parameter shape limits, 30 s per-device cooldown. |

Every device write goes through one audited helper, which appends it to `/data/writes.log` with its
source, outcome and duration. The log is readable only with write authorization. Writes carry
per-device cooldowns.

With two Smart Home Panels on the account, the first four writes of the table go only to the
recorded house panel. No new one is made while that panel is missing or unconfirmed, but a restore
is never blocked. The last two writes go to the device named in the request.

### Container confinement

- **AppArmor** (`ecoflow_panel/apparmor.txt`) limits what the add-on's container may do. The profile
  was narrowed in v1.187.15, after complain-mode profiling of a running instance and of an isolated
  boot. Reads are confined per folder since v1.197.2, after an isolated boot test, first in complain
  mode and then enforced.
  - **Capabilities:** **`chown` and `dac_override` only**. Explicitly denied are `sys_admin`,
    `sys_module`, `sys_rawio`, `sys_ptrace`, `sys_boot`, `sys_time`, `mac_admin` and `mac_override`.
  - **Network:** There are no raw or packet sockets. Allowed are only:
    - `inet`/`inet6` `stream` and `dgram` (TCP; UDP for DNS),
    - `unix` (s6 IPC),
    - `netlink raw` (interface listing).
  - **Write-locked** (`deny … wl`): `/app`, `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/init`,
    `/etc`, `/package`, `/command`, and `/var/{cache,lib,log,spool,opt,mail,local}`.
  - **Also denied:**
    - reads of `/etc/shadow`, `/etc/gshadow`, `/root`, `/home` and `/etc/ssh`,
    - writes to `/proc/sys`, `/sys` and `/proc/sysrq-trigger`,
    - mount, umount, pivot_root, remount and ptrace.
  - **Reads are granted per top-level folder**, not by a blanket `file,` rule. A read nothing grants
    is refused and logged.
    - The image's own folders (`/bin`, `/sbin`, `/lib`, `/usr`, `/package`, `/command`, `/etc`,
      `/var`, `/app`) are readable as a whole, and `/init` is readable and executable.
    - The s6 start and stop sequence therefore cannot be refused. A per-file list once denied s6
      re-reading `/init` and crash-looped the add-on.
  - **Shared folders:** Under `/share`, only the add-on's own `ecoflow-panel` folder can be read or
    written; other add-ons' files there are refused. The Home Assistant folders the add-on does not
    map carry an audited deny: `/config`, `/ssl`, `/backup`, `/media`, `/addons`, `/addon_configs`
    and `/homeassistant`.
  - **No execution from writable folders:** Nothing can be executed or exec-mapped from `/data`,
    `/share`, `/tmp` or `/var/tmp`. A process's memory file (`/proc/<pid>/mem`) cannot be written.
    Each of these denies is audited, so an attempt is logged.
  - **The one exception:** `/run` is both writable and executable. At boot s6 copies its own service
    scripts into `/run/service`, `/run/s6` and `/run/s6-rc*` and runs them from there. A file
    written there can therefore be run until the next restart (`/run` is a tmpfs).
  - **Write masks:** No write mask combines `a` with `w`, because the HAOS parser rejects it and the
    profile then fails to load.
  - **Options file:** A read of `/data/options.json` is never denied.

  These invariants are pinned by `server/test/apparmorProfile.test.ts`, which runs in CI. The mutation harness `scripts/mutate-v1187-15.mjs` pins them too, and the CI anchor check resolves its anchors. The procedure and its evidence are in [`docs/reference/12-configuration-deployment-security.md`, “AppArmor profile”](docs/reference/12-configuration-deployment-security.md#apparmor-profile-ecoflow_panelapparmortxt).
- **Least-privilege Home Assistant access.** The add-on has `hassio_role: homeassistant` (not
  `manager`), and its only Supervisor call is a read-only add-on listing. It uses
  `homeassistant_api` for:
  - notifications and announcements,
  - entity state,
  - Home Assistant's time zone and home location (read after a start),
  - the statistics export,
  - the Energy settings check: two websocket reads, `energy/get_prefs` and
    `config/entity_registry/get_entries`, and the client sends no other command,
  - on request, setting up the Piper (Wyoming) integration.
- **Storage:** The add-on stores files in two places.
  - `/data` is private to the add-on, and holds the SSH host key and the write token.
  - `/share` is written only for the optional database snapshot and the backup hook's journal. Both
    are in `/share/ecoflow-panel`, the only folder under `/share` the AppArmor profile grants.

### Secrets and personal data

- EcoFlow keys, the MQTT broker password, the TUI password and the debug token
  are add-on options of type `password`. They are never logged or echoed; the
  panel reports only whether a credential is present. The heartbeat URL is treated
  as a credential and is never logged.
- Phone pushes shorten device serial numbers to their last six characters.
- CI runs `scripts/check-no-secrets.py` on every push to `main` and every pull request into it.
  - **What fails the scan:**
    - `192.168.x` addresses outside the example subnets `192.168.0.x` and `192.168.1.x` (the other
      private ranges are not checked),
    - email addresses outside the documentation, placeholder, GitHub and Home Assistant domains,
    - phone numbers outside the fictional 555-01xx range,
    - VoIP credential shapes,
    - any token shaped like an EcoFlow serial number that is not a placeholder.
  - **Rule shapes and exemptions:** Every rule is shape-based and lists no real value. Three runtime
    files still hold a serial, and each is pinned to an exact count. A new serial, or a fix that
    forgets its exemption, therefore fails the build.
- A maintainer-side pre-push check compares outgoing commits against the real serial numbers and
  personal values. These are kept outside the repository, so that the detector does not publish what
  it guards.
- `check-no-secrets.py` reads text files only and cannot see inside an image. The README screenshots
  are therefore rendered from a synthetic fleet (`scripts/screenshots/`), never from an
  installation.
  - **Checks before writing an image:** The capture tool checks the page's text and an OCR read of
    the pixels (text recognition). Any of these findings stops it:
    - The page's text holds a serial that is not one of the fixture's placeholders.
    - Either read holds a device name ending in a hyphen and four digits. EcoFlow names a device
      after the last four digits of its serial until it is renamed, and no serial-shape rule matches
      that.
    - Either read found nothing.
  - **Rules applied to each text:** The serial rule is not applied to the OCR read, which can read a
    0 as an O. `check-no-secrets.py --stdin` applies the scan's rules to the page text, and the
    private value rules where configured.

### Supply chain

- **GitHub Actions are pinned to full commit SHAs**, each with its version in a comment. This holds
  for every `uses:` line in every workflow (the last three floating tags were pinned in v1.187.16).
- **The runtime base image is digest-pinned** (`ghcr.io/home-assistant/{arch}-base`). The pin is
  identical in `build.yaml`, `.github/workflows/ci.yml` and `.github/workflows/images.yml`, and a
  base update is a deliberate edit to all three.
- **Dependabot** (`.github/dependabot.yml`) proposes weekly updates for the
  server and web npm trees (grouped production/development), GitHub Actions, and
  the Dockerfile's build stages. Major versions are not proposed; they are
  migrated by hand.
- **Dependency-advisory gate.** `scripts/check-npm-audit.mjs` runs on every push to `main` and every
  pull request into it. It fails on a **high or critical advisory in the production dependency
  tree** of `server/` or `web/` and reports everything else.
  - **Waivers:** A waiver in `scripts/npm-audit-allowlist.json` needs a reason and an expiry date.
    An expired waiver fails the build, and a waiver whose advisory is gone is reported as stale. The
    allowlist holds no waiver.
  - **If the audit cannot run:** The gate fails closed when `npm audit` cannot run. It also tests
    its own policy before auditing.
- **CodeQL** (`.github/workflows/codeql.yml`) analyses the workflows, the JavaScript/TypeScript and
  the Python scripts with the `security-extended` queries. It runs on every push to `main`, every
  pull request into it and weekly.
  - **Results** go to the Security tab. `.github/scripts/check-sarif.mjs` fails the build on any
    error-level result or any rule with security severity 7.0 or higher.
  - **Accepted findings** are listed in `.github/codeql-baseline.json` by rule **and** exact path,
    so the same rule in another file still fails.
- **CI** runs on every push to `main` and every pull request into it. `main` is branch-protected,
  and every one of these checks is a required status check (fifteen in all, since 2026-10-11):
  - the three type-checks,
  - the test suite (and the README-claim check),
  - the mutation-anchor check,
  - the secrets scan and the advisory gate,
  - the add-on config validator,
  - the release-PR version check (pull requests, `release-pr.yml`),
  - the Docker smoke build and the documentation build,
  - CodeQL.
- **CI's documentation build** installs pandoc from the upstream release `.deb` at a pinned version,
  and checks it against a pinned SHA-256 before installing it. The fallback is apt. The release job
  installs pandoc with apt.

### Release integrity

- **Release pull request:** A release is a pull request titled `Release vX.Y.Z`. Home Assistant
  offers any version that differs from the installed one, a lower one included. `release-pr.yml`
  (`scripts/check-release-pr.py`) compares `config.yaml`'s version before and after GitHub's test
  merge. It fails on:
  - a version change under another title,
  - a `Release vX` title (or the commit subject of a one-commit pull request) that changes no
    version or names another one,
  - a downgrade, a reused tag or a version below the highest tag,
  - a version that is not `X.Y.Z`,
  - a missing CHANGELOG section.
- **Tag and images:** `tag-release.yml` runs on every push to `main` (no paths filter, no subject
  gate). When the declared version is new and above every `vX.Y.Z` tag, it creates the tag and
  dispatches `images.yml`.
  - **What `images.yml` does:** It runs the test suite and type-check at the tag, and builds each
    architecture on a native runner from the digest-pinned base. It then pushes
    `ghcr.io/tesseractaz/{arch}-ecoflow-panel` as `:X.Y.Z` and `:latest`.
  - **Red runs:** A reused number and a version it cannot tag are red runs. While `main` declares an
    older release than the newest one (a revert), every push is red.
  - **What gets installed:** Home Assistant installs the version named in `config.yaml`.
- **Runners:** Every job runs on a pinned runner image, never `ubuntu-latest`, so the image changes
  only in a reviewed commit. The image is `ubuntu-26.04`, and `ubuntu-26.04-arm` for the aarch64
  image build and for CodeQL.
- **Retry:** The image-build Buildx setup step gets one retry after a pause, so a transient registry
  failure does not leave a version without a release.
- **GitHub Release:** It takes its notes from the CHANGELOG and fails if the section is missing.
  - It attaches the documentation only when that build succeeded and left a non-empty file, because
    Releases are immutable once created.
  - Only the **highest** version is marked Latest (strict `vX.Y.Z` tags, compared as numbers), so
    re-running an older release cannot demote a newer one.
- **No signature:** Images are not signed and carry no provenance attestation. The integrity anchor
  is the version tag built by this repository's workflow.

## Scope

In scope:

- the add-on server (`server/`) and the web UI (`web/`),
- the MQTT/EcoFlow ingest and the broadcast/TTS pipeline,
- the SSH TUI and browser console,
- the night-charge write path,
- the AppArmor profile,
- the configuration, build and release surface.

Out of scope:

- vulnerabilities in Home Assistant itself or the EcoFlow cloud/IoT platform,
- vulnerabilities in third-party dependencies: report those upstream (they are tracked here through
  Dependabot and the advisory gate),
- issues that require already-privileged access to the host or to another add-on on it.
