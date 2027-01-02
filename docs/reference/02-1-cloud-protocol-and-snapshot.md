## 2. EcoFlow Cloud Integration & Home Assistant Wiring

This cluster documents how the ecoflow-panel add-on gets telemetry out of EcoFlow's
cloud (there is **no LAN protocol** — see below), how it shapes that raw telemetry
into typed per-product `Projection`s, how it distinguishes a *cloud wedge* from a
*real outage*, how it decides which DPU cores are actually wired into the home
(SHP2 membership), how it publishes everything to Home Assistant via MQTT
auto-discovery + the Energy Dashboard, and how the (deliberately tiny) write path +
audit log work.

Source files covered: `server/src/ecoflow/{rest,sign,mqtt,mqttTranslate,project,commands}.ts`,
`server/src/snapshot.ts`, `server/src/deviceLink.ts`, `server/src/shp2Membership.ts`,
`server/src/mqttDiscovery.ts`, `server/src/haService.ts`, `server/src/writeLog.ts`,
and the endpoint handlers in `server/src/index.ts`.

> **A note on scope vs. the cluster brief.** `deviceLink.ts` is *not* an EVSE↔SHP2
> circuit mapper — it is the **cloud-wedge-vs-real-outage classifier**. EVSE has no
> dedicated device-link module; a home's EVSE is handled entirely by the
> forecast/load engines in `analytics.ts` (`EV_MAX_LOAD_W`, 11.52 kW = 48 A × 240 V when
> unset, and `EV_CHARGER_COUNT`), and by the generic projector. Split-phase / paired
> circuits are an **SHP2** concept, decoded in `project.ts` (`Shp2PairedCircuit`).
> This document describes what the code actually does.

---

### Table of contents (top-level sections)

- The EcoFlow IoT-Open cloud protocol (no LAN)
- REST layer and request signing
- MQTT telemetry: message shapes, cmdIds, and the `param`-not-`params` fix
- MQTT→REST translation (`mqttTranslate.ts`)
- The `SnapshotStore`: `rawBySn`, `mqttByCmd`, freshness, grace-holds
- Projections: DPU, SHP2, Generic
- SHP2 backup pool, grid presence, and coherence gating
- SHP2 membership: home cores vs. spares
- Cloud-wedge vs. real-outage classification (`deviceLink.ts`)
- Home Assistant service layer (`haService.ts`)
- HA MQTT auto-discovery entity set + Energy Dashboard
- The write-command framework + audit log + rate limits
- HTTP API surface: `/api/ha-state`, `/api/snapshot`, `/api/panel-info`, and friends
- Config knobs (env / config.yaml) reference
- Edge cases & honest-null summary
- 2.14 Request-signing clock correction (`clockOffset.ts`)
- 2.15 Telemetry-blind self-alert (`telemetryBlind.ts`)
- 2.16 Cloud-session self-heal (`sessionSelfHeal.ts`)

---

### The EcoFlow IoT-Open cloud protocol (no LAN)

#### What it does + why

EcoFlow's Delta Pro Ultra (DPU) cores and the Smart Home Panel 2 (SHP2) are
**cloud-only** devices on the public IoT-Open API. There is no documented
LAN-IP protocol for DPU/SHP2 telemetry: the only local path is reverse-engineered
BLE, which is unsuitable as an alarm source. Consequently *every* live number this
add-on shows originates from EcoFlow's cloud, reached two ways:

1. **REST polling** — `GET /iot-open/sign/device/list` + `GET
   /iot-open/sign/device/quota/all` per online device, on a fixed interval.
2. **Cloud MQTT** — a subscribe-only stream of per-device `quota`/`status` topics
   off EcoFlow's broker (URL + credentials handed out by a REST call).

Both feed one in-memory `SnapshotStore`. REST is the authoritative full snapshot;
MQTT is the low-latency delta stream of the Cores. The SHP2's own messages are never
translated (see the translation section), so every panel figure moves with the REST poll,
once a minute; while the Cores are offline in the cloud that poll is the only source of
new readings.

Because the cloud is the sole source, a **wedged cloud session looks identical to a
dead device** from the API's `online` flag alone. An optional *external* LAN reachability
signal (HA ping sensors, `ECOFLOW_DEVICE_REACHABILITY`, empty as shipped) tells the two
apart in the text of the offline alert, so that a power-cycle is not the reflex; no alarm
depends on it — see
[Cloud-wedge vs. real-outage](#cloud-wedge-vs-real-outage-classification-devicelinkts).

#### Inputs / outputs at the protocol boundary

| Direction | Transport | Path / topic | Payload |
|---|---|---|---|
| Read device roster | REST GET | `/iot-open/sign/device/list` | `[{ sn, productName, deviceName, online }]` |
| Read full snapshot | REST GET | `/iot-open/sign/device/quota/all?sn=…` | flat `Record<string, unknown>` (REST schema) |
| Read specific keys | REST POST | `/iot-open/sign/device/quota` `{ sn, params:{ quotas } }` | subset map (read by the `probe-specific` command-line tool alone; the poll has no fallback to it) |
| Get MQTT creds | REST GET | `/iot-open/sign/certification` | `{ certificateAccount, certificatePassword, url, port, protocol }` |
| Telemetry stream | MQTT SUB | `/open/{username}/{sn}/quota` | `{ cmdId, cmdFunc, param:{…} }` (deltas) |
| Online/offline | MQTT SUB | `/open/{username}/{sn}/status` | `{ params:{ status } }` or `{ status }` |
| **Write** command | REST PUT | `/iot-open/sign/device/quota` `{ sn, …body }` | `{ cmdCode/cmdSet, cmdId, params }` |

Response envelope (`EcoFlowResponse<T>`): `{ code, message, data, eagleEyeTraceId?, tid? }`.
`code === "0"` is success; anything else throws
`EcoFlow API error <code>: <message> (trace <id>)`.

---

### REST layer and request signing

#### `ecoflow/rest.ts`

Thin client (`ecoflow` object) with `listDevices`, `getQuotaAll`, `getQuotaSpecific`,
`getQuotaData` (v1.82.0: `POST /iot-open/sign/device/quota/data`, the SHP2 historical-energy
endpoint, read-only despite the verb), `getMqttCertification`, and `sendCommand`. Reads
(GET/POST) are bounded by `ECOFLOW_REST_TIMEOUT_MS` = 30 s for headers and body (v1.179.0),
so one hung read cannot hold the poll past `SHP2_READBACK_STALE_MS`. Writes (PUT) keep
undici's defaults, because a slow write may still have landed and a re-send can escalate
falsely. A read that answers code `"0"` with a null `data` throws (v1.171.1); a write may
legitimately do so (v1.171.2). Every response's `Date` header feeds the clock-offset
learner (§2.14). Every call funnels through `call()`, which:

- signs via `signRequest()`,
- for GET, appends a sorted query string (`buildQuery`) that **byte-matches the
  signed string**,
- for non-GET, sends `params` as a JSON body with
  `Content-Type: application/json;charset=UTF-8`,
- parses the JSON envelope and throws on non-`"0"` `code`.

`sendCommand` is the single write primitive: `PUT /iot-open/sign/device/quota` with
`{ sn, ...body }`. The same POST/PUT endpoint serves **both reads and writes** —
reads carry `params.quotas`, writes carry `cmdSet`/`cmdId`/`operateType`.

Base host default: `ECOFLOW_API_HOST` → `https://api-a.ecoflow.com`.

#### `ecoflow/sign.ts` — HMAC-SHA256 request signing

The IoT-Open signing scheme:

```
1. Flatten params: nested objects → dot keys (a.b), arrays → bracket (a[0]).
2. Sort the flattened business keys ASCII-ascending.
3. paramStr = "k1=v1&k2=v2&…"  (sorted business keys only)
4. suffix   = "accessKey=<AK>&nonce=<6-digit>&timestamp=<ms>"   (NOT sorted in)
5. toSign   = paramStr ? `${paramStr}&${suffix}` : suffix
6. sign     = HMAC_SHA256(secretKey, toSign) → lowercase hex
```

Headers returned: `{ accessKey, nonce, timestamp, sign }`. `nonce` is
`randomInt(100000, 999999)`; `timestamp` is the injected `nowMs` in ms. `rest.ts` passes
`signingNowMs()`, the local clock corrected by the offset learned from server `Date` headers
(§2.14); `Date.now()` is only the fallback when no clock is passed.

**Security detail:** the flatten accumulator is a `Map`, not a plain object, to avoid
prototype-pollution / remote-property-injection (CodeQL `js/remote-property-injection`)
from param-derived keys such as SNs or quota names. A hostile `"__proto__"` key now
signs faithfully instead of being silently dropped (which the old plain-object
accumulator did, guaranteeing a signature mismatch). `ECOFLOW_DEBUG_SIGN=1` logs the
`toSign` string (JSON-stringified to prevent log-injection).

Credentials come from `config.accessKey`/`config.secretKey`, backed by
**lazy getters** over `ECOFLOW_ACCESS_KEY` / `ECOFLOW_SECRET_KEY` that throw on first
*access* (not import), so tests/scripts that never call the API don't need them.

---

### MQTT telemetry: message shapes, cmdIds, and the `param`-not-`params` fix

#### `ecoflow/mqtt.ts`

Startup (`startMqtt`):

1. Fetch certification (with retry) → broker URL + username/password.
2. Build a **stable** `clientId`:
   `ecoflow-panel-<sha1(accessKey)[:12]>`. Stability matters because **EcoFlow caps
   unique client IDs at ~10/day per account** — a random ID per restart would exhaust
   the quota.
3. Connect with `mqtt.connect(url, { protocolVersion: 5, clean: true,
   reconnectPeriod: 5000, keepalive: 30, rejectUnauthorized: true, resubscribe: true })`.

**Cert fetch retry** (`getMqttCertificationWithRetry`): up to 5 attempts with waits of `2s, 4s, 8s, 16s` between them (the schedule's final `30s` entry is never reached, because the fifth failure throws);
only retried when `isTransientNetworkError()` matches (`EAI_AGAIN`, `ENOTFOUND`,
`ECONNREFUSED`, `ETIMEDOUT`, `timeout`, `connect timeout`, `fetch failed`). This is
the same classifier the process guard uses as its survive/fatal gate, so it was
deliberately narrowed — the bare `network` token was dropped because it matched
"neural network training failed"-style strings.

#### Subscription model

EcoFlow's ACL **rejects wildcard subscribes** (`+/quota`), so the client subscribes **per-SN**:
`[/open/{username}/{sn}/quota, /open/{username}/{sn}/status]` at QoS 0.

- **What it subscribes to:** It subscribes to every SN currently in the store on `connect`,
  and subscribes newly appearing devices whenever the store emits `change` (while
  connected). A `subscribed` `Set` coalesces bursts and rolls back on subscribe error.
- **After a reconnect:** The set is never cleared on close, so after the client's own
  reconnect this loop no-ops for every known SN. Re-subscription then rests on mqtt.js
  re-issuing the subscriptions itself, which the client pins with `resubscribe: true`
  (v1.145.0) rather than inheriting the library default.
- **After a session rebuild:** A session rebuild starts a new client with an empty set, and
  the loop subscribes every SN again.

The `/get_reply` request-reply topic is **not** authorized by this API, so **active
polling of silent devices is impossible over MQTT** — Delta 3 Plus, River 3 Plus,
PowerInsight, EVSE, and Smart Generators are app-only and simply never appear on the
MQTT bus (they show as `API-online/no-MQTT` in the fleet-status log dump).

#### The message shape and the `param`-not-`params` fix

The **real** EcoFlow MQTT quota message (discovered via trace, 2026-05) is:

```json
{ "cmdId": <number>, "cmdFunc": <number>, "param": { … } }
```

Note the **singular `param`**, which differs from REST and from some older/other
firmwares that use plural `params` or wrap under `data`. The parser accepts *all*
shapes in priority order:

```
param  ??  params  ??  data.param  ??  data.params
```

The `param` payload uses a **different field schema** from REST `/quota/all`
(e.g. `bpInfo[].bpSoc` vs. `hs_yj751_bms_slave_addr.{N}.soc`), so MQTT data is stored
in a **parallel cache** (`mqttByCmd` / `mqttFlatBySn`) and only merged into the
REST-schema raw cache when a translator exists (DPU only — see next section).

`status` messages set device online/offline via `store.setDeviceOnline(sn, status === 1)`.

#### DPU cmdId map (as reverse-engineered)

| cmdId | Meaning |
|---|---|
| 1 | appshow snapshot (top-level summary) |
| 2 | backend snapshot (PCS / MPPT / AC-out detail) |
| 4 | `bpInfo[]` per-pack incremental (`bp*` schema) |
| 21 | single field `powGetPvH` (alias for `inHvMpptPwr`) |
| 28 | per-pack BMS detail (identified by `packSn` lookup) |

**Trace env knobs:** `ECOFLOW_TRACE_SN` (log one SN's topics+payloads),
`ECOFLOW_TRACE_FILE` (appends that SN's full messages to a file; it does nothing unless `ECOFLOW_TRACE_SN` is also set), `ECOFLOW_TRACE_TOPICS=1`
(print each unique topic shape once).

**Log-storm coalescing:** reconnect/close/error lines are coalesced
(`makeLogCoalescer`) so a DNS brownout that drives a tight reconnect loop (one logged
incident produced 514 duplicate lines / 66 min) does not spam the log; the first of
each distinct line is kept, and `connect` flushes the suppressed tail for a clean
recovery transition. Errors coalesce at **warn** level so a `level>=40` scan surfaces
them; reconnect/close stay at info.

---

### MQTT→REST translation (`ecoflow/mqttTranslate.ts`)

`translateDpuMqtt(cmdId, param, currentRaw)` maps a DPU MQTT `param` onto REST-schema
keys so it can merge into the same `rawBySn` map the projectors read:

- **cmdId 1** → prefix every key with `hs_yj751_pd_appshow_addr.`
- **cmdId 2** → prefix with `hs_yj751_pd_backend_addr.`
- **cmdId 21** → `{ 'hs_yj751_pd_appshow_addr.inHvMpptPwr': powGetPvH }`
- **cmdId 28** → look up which slot (`1..5`) has a matching
  `hs_yj751_bms_slave_addr.{i}.packSn === param.packSn`, then prefix into that slot.
- **cmdId 4** → per `bpInfo[]` element keyed by `bpNo`, emit
  `hs_yj751_bms_slave_addr.{bpNo}.{soc,temp,remainTime,errCode,inputWatts,outputWatts}`.

**Sign convention for `bpPwr` (validated live, v0.15.12):** NEGATIVE `bpPwr` =
discharging (out), positive = charging (in). Translated to REST's two-field shape:

```
bpPwr <= 0 : outputWatts = |bpPwr| (abs, so −0 → 0), inputWatts = 0
bpPwr  > 0 : inputWatts  =  bpPwr,                    outputWatts = 0
```

The original mapping was inverted (inferred from a charging-only trace); the fix stops
`fleet_battery_net_watts` from flapping sign against cmdId-28/REST writes and
violating power conservation by ~4 kW.

**Only DPUs are translated.** In `mqtt.ts`, `translateDpuMqtt` is called only when
`isDpuProduct(productName)` holds (`topology.ts`: the name, in lower case, includes
`delta pro ultra`); for everything else (crucially the SHP2)
`translatedRest` is `null`. This has a safety consequence — see the freshness clock
below.

---

### The `SnapshotStore` (`snapshot.ts`)

`SnapshotStore extends EventEmitter` is the single in-memory hub. Key state:

| Field | Purpose |
|---|---|
| `snap: FleetSnapshot` | `{ generatedAt, devices: Record<sn, DeviceSnapshot>, alerts?, alertsComplete? }` — mutated in place (stable ref). The client copy (`snapshotForClient`) adds `grid`, `off_grid`, `housePanel`, `maintenance` (v1.197.0) and `criticals` (v1.230.0: the critical alarms that stand, each with its acknowledgement) |
| `rawBySn` | REST-schema raw quota per SN (mutated in place on merge) |
| `mqttByCmd` | per-SN `Map<cmdId, param>` (for `/api/debug/raw`) |
| `poolDiagBySn`, `poolOutBySn`, `poolOutLastBySn`, `poolDiagSigBySn`, `poolOutCardBySn` (v1.208.0) | per panel: what `poolDiagFromRaw` read from its newest REST body; the pool-out tracker's state; its verdicts on that body; the last value logged for each field of the change log; the alert id and the panel name a standing alarm was raised under. Side maps beside `rawBySn`, never on the projection |
| `mqttFlatBySn` | flat union of all MQTT fields seen per SN |
| `lastSourceBySn` | `'rest' \| 'mqtt'` |
| `lastMqttAtBySn`, `mqttMsgCountBySn` | per-SN MQTT liveness |
| `lastDeviceListAttemptAt` / `…SuccessAt` | distinguishes "cloud session stale" from "device genuinely offline" |
| `frameSeq` | monotonic counter bumped on every `change` emit; lets the WS layer serialize the body of the 50–150 KB snapshot frame **once** per emit and reuse it across clients |

#### `DeviceSnapshot` shape

```ts
{ sn, deviceName, nameFallback?, productName, online, lastUpdated, lastError?, lastErrorAt?,
  lastQuotaAtMs?, lastTelemetryAtMs?, contentChangedAtMs?, contentStaleSinceMs?, contentNewAtMs?,
  poolRead?, bodyOlder?, olderBodyPct?, shownBodySinceMs?, gridWordAtMs?, spokeAtMs?, stream?,
  onlineChangedAtMs?, onlineChangedVia?, lastGridReading?, gridVetoClearedAtMs?,
  housePanel?, housePanelMissing?, lastRoster?,
  projection?, raw? /* only if SNAPSHOT_INCLUDE_RAW=1 */, grid?, off_grid?,
  readbackFresh?, backupTimers? /* panels, on the client copy only (panelForClient) */ }
```

`lastUpdated` = ms epoch of the last evidence of life. That is a REST quota or a translated
MQTT delta, and also, deliberately (v1.142.0), a bare `/status` online/offline flip, so a 6 s
flip cannot raise a self-clearing stale alert. Control readbacks must not key on it; they read
`lastQuotaAtMs` (see *Three clocks* below). The `Telemetry stale`
alarm keys on this (`STALE_MS = 3 min` in `alerts.ts`), so several guards protect it:

- **A failed REST poll does NOT bump `lastUpdated`** (v0.97.0). `setDeviceError` records
  `lastErrorAt` separately. Otherwise a recurring REST error (device still listed
  online, projection frozen) would reset the clock every ~60 s and defeat the stale
  safety-net forever.
- **An untranslatable MQTT message does NOT bump `lastUpdated`** (v1.3.0). Because the
  SHP2 is never translated, its healthy ~30 msg/min stream would otherwise perpetually
  reset the freshness clock — masking a frozen SHP2 projection if the REST poll began
  failing. Untranslatable messages still update `lastMqttAt`/`source` and emit a
  `change` (so the WS/UI see the new liveness), but the stale clock is untouched.

#### Data ingest paths

- `setDeviceList(devices)` — updates roster + `online`, resolves display name.
  - **Order of names:** An alias comes first: the `DEVICE_ALIASES` option merged over `device-aliases.json` beside the
    database, merged over the image's own file. A layer that cannot be read is skipped, and the option's or the data
    file's raises a repair issue. Without an alias, `resolveDeviceName` applies: cloud name unless it's blank or equals
    the SN → productName → SN.
  - **Same fallback names:** Two devices left on the same fallback name are told apart by their panel slot, else the
    serial's last four characters (`disambiguateFallbackNames`), and a fallback-named Core carries `nameFallback`, so
    `coreNumber()` numbers it by its slot.
  - **Sanitizing and logging:** The name is sanitized (`sanitizeDisplayName`, 48 chars, strips ESC/control bytes), and
    online↔offline transitions are logged.
- `setDeviceQuota(sn, raw, source)` — REST full replace; re-projects via
  `projectByProduct`, applies grace-holds + onset trackers, bumps `lastUpdated`.
- `mergeDeviceQuota(sn, partial, source)` — merges a delta **in place**
  (`Object.assign` — avoids re-allocating the large pack/cell arrays on every ~1 Hz
  MQTT delta); re-projects. Documented **immutability contract**: no consumer may
  retain the raw map across merges.
- `setMqttMessage(sn, cmdId, param, translatedRest?)` — stores raw MQTT; if a
  translation exists, routes through `mergeDeviceQuota` (which handles emit); else
  emits without touching `lastUpdated`.

#### Poll loop (`startPollLoop`)

`refreshAll()` = `markDeviceListAttempt()` → `listDevices()` → `setDeviceList()` → `getQuotaAll()` for each **online**
device (in parallel; per-device errors captured via `setDeviceError`).

- **Poll log lines**
  - Routine poll success is reported as a PERIODIC DISTRIBUTION (p50/p95/max per POLL_SUMMARY_EVERY polls, v1.148.0),
    and only while `LOG_LEVEL` is `debug` or `trace` (the default is `info`).
  - It was a line per poll and became 32.5% of all log bytes on the reference plant; demoting it would buy nothing
    there, because `LOG_LEVEL=debug` is standing and the ring captures stdout at every level.
  - Only **recovery** (failure→ok) and **slow** (`>= SLOW_POLL_MS = 5000`) polls stay at INFO; a failed poll logs at **warn**.
- **Fleet-status line:** Every 10 min a **fleet-status** line reports each device by name as `ON/<count>msg/<age>s`,
  `OFF` or `API-online/no-MQTT`. The full line goes out at INFO on a state change, on the first dump and as an hourly
  anchor (`STATUS_ANCHOR_MS`). Otherwise a compact DEBUG line lists only the MQTT-reporting devices plus a count of the
  rest (v1.187.10; see *Log forensics* below).

**v1.187.10 — failures as a delta, causes per episode.**

- **Warnings:** The poll's failure set is logged as a change against the previous poll
  (`pollFailureLines`): **warn** names only the devices newly failing outside the standing
  product-class 1006 set, with their error class (`quotaErrorCode`: `1020`, `HTTP 502`, `timeout`,
  …) and the alarm-path panel marked (it is never treated as standing, whatever its code).
- **Info lines:** Devices newly failing with 1006 (the standing accessory set, at every boot),
  devices that answered again (`recovered`), devices no longer asked (listed offline — not a
  recovery) and the daily heartbeat are **info**.
- **Cause of each failure**
  - Each device's cause is logged once per failure **episode and code**, with a recovery line when
    its quota fetch succeeds again; only 1006 says "serves from device/list presence only", and an
    alarm-path panel's cause is logged at warn.
  - (It was once per process and serial, with the 1006 wording for every code: a one-poll 1020 rate
    limit read as permanent, and a device failing again later left no cause in the journal.)

##### Attempted vs failed — the three-state rule (v1.138.0)

`refreshAll()` returns `{ attemptedSns, failedSns }`, **not** a bare failure list.
`attemptedSns` is the `online === 1` filtered set — the devices this poll actually
asked. `failedSns` is always a subset of it.

The distinction is load-bearing. Absence from `failedSns` has three causes and only
one of them is success:

| Cause | Meaning |
|---|---|
| the fetch resolved | a real recovery |
| the device was `online: 0`, so never fetched | **unevaluable** |
| it fell out of `/device/list` entirely | **unevaluable** |

Two detectors previously read absence as success. One survives as a pure exported
function taking `attemptedSns` explicitly: `pollHealthVerdict` (S1). It separates an
alarm-path SHP2 that was asked and failed (`shp2-fetch-failed`) from one never asked because
the list showed it offline (`shp2-not-polled`), so a cloud-offline panel no longer counts as
a healthy poll for the telemetry-blind detector. Its full verdict set, and its harness
`scripts/mutate-poll-health-attribution.mjs`, are under *The evidence doctrine* below. The
other detector was deleted:

**`longFailureRecoveries(...)` was REMOVED in v1.139.0.** It announced the moment a
1006-blocked accessory started answering — the "EcoFlow enablement doorbell".

- **Its false premise:** The premise was false: **API error 1006 is a product-class
  limit, not a grantable account permission** (settled 2026-09-08; EcoFlow is not
  expected to extend API coverage to these device classes). The condition it watched for
  cannot occur, so every firing it could produce was necessarily false — and it did fire,
  pushing "EcoFlow data restored" to the operator's phone 302 ms after the device went
  OFFLINE.
- **Why it stays deleted:** A detector that can only fire falsely is worse than none on a
  life-safety system: it teaches the operator to discount the push. A source pin in
  `pollHealthAttribution.test.ts` keeps it deleted.

##### The web membership mirror is CHECKED, not promised (v1.146.0)

`web/src/shp2Membership.ts` is a hand-maintained literal copy of the server
module — a deliberate choice, because the React UI and the Lit HACS cards have
different module graphs. Its header has demanded lock-step since v0.9.75.

**That demand failed three times.** When found it was three server revisions
behind: a single `find` where the server had unioned across every panel since
v1.129.0, so with a second SHP2 present every DPU wired to it fell out of the
connected set and was dropped from `EnergyFlow`'s fleet totals and `ThermalPanel`.

A comment is not a mechanism. Both files export pure functions and the web
module's only import is `import type`, which is erased at runtime — so
`server/test/webServerMembershipParity.test.ts` imports **both real
implementations** and runs them side by side over shared fixtures. Drift now
fails the build. The suite also pins the VALUE, not just the agreement: a parity
test alone would pass if both sides were broken identically.

**When editing either file, edit both.** The parity test will tell you if you did
not.

##### A ratio needs the same population on both sides (v1.146.0)

Two fleet roll-ups filtered numerator and denominator **independently**, so a
pack reporting its design capacity but not its current one landed in the
denominator alone and the UI rendered degradation that did not exist:

- `ThermalPanel.tsx` — `if (fullCapMah != null) fullMah += …` beside
  `if (designCapMah != null) designMah += …`
- `DegradationCard.tsx` — `sumDefined` over the unfiltered pack list, twice

Both are pair-gated now. The server's per-pack degradation already gated this way;
only the roll-ups did not.

##### Log forensics — the ring IS the incident window (v1.145.0)

The add-on log ring reached roughly **53 hours** when it was measured (v1.145.0), before
the cuts in the table below. Bytes spent restating unchanged
state are hours of history not available during an incident, and that is not
hypothetical: an SHP2 question in this project could not be settled because the
window had already rolled past it.

| line | was | now |
|---|---|---|
| `fleet-status` 10-min dump | 314 lines / 53 h carrying **one distinct body** | INFO on state **change** + one hourly anchor (full line); **v1.187.10** an unchanged tick emits a **compact** line — only the devices on MQTT (counter and age) plus a count for the OFF / API-online/no-MQTT entries. v1.145.0 only demoted the unchanged line to DEBUG, which saves nothing at the standing `LOG_LEVEL=debug`: those lines were 44.7 % of the reviewed journal's bytes |
| `recorder: N samples over M min` | a line a minute, debug-*gated*, info-*emitted*; on a real debug channel since v1.143.0 | one debug line for every 30 one-minute windows: the mean per minute, the peak burst and the minutes with activity (v1.150.0) |
| `solar-model: fitted on N/M` | 109 lines, 54 exact consecutive repeats | emitted on change |
| `poll: N device fetch failure(s) persisting` | hourly | daily — it reports a permanent, settled limit |
| `weather: periodic GHI persistence (264 hours)` | every 45-min tick, byte-identical, whether or not anything was written (54 lines / 40.8 h, 35 on ticks that wrote nothing) | **v1.187.10** removed: the recorder logs every real write; the tick logs "nothing new to store" at most every 6 h, and "no forecast available" / "available again" on the transitions (`createGhiTickLogger`) |
| `device-list: … first sight` | the raw cloud name (a device listed under its serial printed it twice; a leading space was kept) | **v1.187.10** the resolved, sanitized name the store keeps |
| `audioRenderer: terminator pre-warm` | two byte-identical summaries (one per language) | **v1.187.10** names its language (`(es)`, `(en)`) |
| Fastify `FSTDEP023` deprecation | one non-JSON warning per boot (`disableRequestLogging` top-level option, removed in fastify@6) | **v1.187.10** request logging is turned off through `logController: new LogController({ disableRequestLogging: true })` (`panelFastifyOptions`, logHooks.ts) |

`statusDumpLevel`'s signature deliberately **excludes** the per-device message
counters and the device-list age. Those move every tick, so including them would
make every dump a "change" and silently restore the every-tick behaviour while
still looking correct. There is a mutant for exactly that.

> **Parsing the log:** 216 of ~4,900 lines are non-JSON (s6/bashio container
> banners and Node's `ExperimentalWarning` for `node:sqlite`). Guard every
> aggregation with `startswith('{')`. The warnings are deliberately **not**
> suppressed — `--no-warnings=ExperimentalWarning` would hide every future
> experimental-API warning to save under 1% of lines.

**A device that disappears from `/device/list`** now leaves one breadcrumb naming
it, once per disappearance. It is deliberately *only* a breadcrumb: marking an
absent device offline would invert a cloud-side list glitch into a device alarm,
which is the wrong direction here. Its `online` value stays frozen, and the log
says so. A smart panel absent from `PANEL_ABSENT_LISTS` (3) lists in a row does leave the
account's census: with another panel still listed, a pinned house panel then reads
`missing` and supervised writes wait (*Two panels* below).

##### Absence on the render surface (v1.145.0)

The same doctrine as the evidence gates above, one layer out — a screen that
paints an unknown **green** is making a claim the data does not support, on the
layer a human actually reads.

- `gen.ts` — every fault term is `x != null && <test>`, so a pack that reported
  **nothing** scored false on all of them and rendered `NORMAL`. It now renders
  `NO DATA` in grey.
- `pv.ts` — `(code ?? 0) === 0` collapsed *no error* and *no reading* into one
  green `OK`. Absence now gets the grey the benign-idle case already used.
- `bus.ts` — `deviceQuality` was computed and never rendered, leaving BUS the only
  Plant screen with no staleness indication, while its liveness tick reads
  `snap.generatedAt`, which advances whether or not the SHP2 answered.
- `EnergyFlow.tsx` — `(soc ?? 0)` averaged a silent DPU in as a 0% pack: four
  Cores at 80% with one silent read as 64%, a number no pack holds.
- `ThermalPanel.tsx` — a `—` tile painted `text-ok`.
- `AlertsPanel.tsx` — "every pack is tracking its siblings" computed from online
  DPUs only, so it overclaimed whenever one was dark.

##### Cloud shadows and the sticky clocks (v1.142.0 / v1.143.0)

A fourth reading of the same family, and the one no fetch-keyed gate can see:
**the call succeeds and the CONTENT is replayed.**

| state | closed by | keyed on |
|---|---|---|
| asked and **failed** | v1.86.0 | the fetch |
| **never asked** | v1.138.0 | the fetch |
| asked, answered 200 OK, **stale body** | v1.142.0 | the **content** |

`shp2ContentWitness` fingerprints the twelve per-circuit watts plus the whole-panel scalars.

- **What counts as stale:** The vector is the point: `grid_power_home` alone legitimately holds 0 W for 12.5+ hours on a
  sunny day, while over 1,558 sampled minutes the full twelve-channel vector never held identical for even one minute.
  Staleness requires **both** a repeat count and an elapsed duration; an unmeasurable poll resets rather than
  accumulating.
- **Release of the latch:** Release has hysteresis (v1.154.0): once latched, the panel must show
  `SHP2_SHADOW_CLEAR_DISTINCT` (2) distinct new witnesses before it reads live again (`advanceShadowLatch`), so one
  refreshed body that the cloud then replays stays one latch with its original onset; the frozen body reappearing starts
  the count over. A body with nothing to compare (no circuit watts) releases the latch at once.
- **What the recorder writes**
  - The recorder does not wait for the release (v1.188.1): `contentNewAtMs` stamps the arrival of a body not seen since
    the content froze (`advanceBodySeen`) nor served before (v1.225.0), and the freshness gate writes that body as a
    reading (`latchedBodyNew`), while the alarm path still reads the latch.
  - The memory of bodies seen starts from the witness the process before it saved (v1.220.3), so the body of before a
    restart, replayed, is not stamped as new.
- **Who sees a shadowed panel:** `computeHomeGridWatts` and `computeShp2GridConnected` then treat a shadowed panel
  exactly as v0.88.0 already treats an offline one. `sensor.power_shp2_payload_frozen` (unique_id
  `ecoflow_shp2_content_frozen_s`) publishes the held duration.

A cloud can also go back and forth between old bodies. The latch compares each body with the one
before it, so two bodies of an hour ago served in turn never set it, and each was shown as it came:
its reserve, its grid word and its watts beside the pool percent of a newer one. Since v1.225.0 the
store tells which upload of the panel's an answer is, and nothing of an older one is shown.

Every answer carries the panel's own mark of that upload (`shp2UploadMark`): a count that goes up by one
with each (`pd303_mc.uploadMark.index`), and the panel's clock then in unix seconds
(`pd303_mc.uploadMark.time`). A body's key is the mark and a digest of all it says (`shp2BodyKey`), for
the cloud puts an answer together from more than one message, and part of it can move under one mark.
`advanceBodies` keeps the bodies of the last 64 answers (`SHP2_BODIES_KEPT`) and says of each what it is:

| an answer is | when | and is |
|---|---|---|
| **new** | it is none of the others | shown, a reading of now |
| the newest **again** | no other has come since it first did, five minutes ago at the most | shown, as old as its first arrival |
| **older** | another has come since, or its count and its clock both say that the panel sent it before the newest one | not shown |
| **late** | it came more than five minutes (`SHP2_LATE_MS`) after the panel sent it, for the first time or again, and nothing newer is known | shown, as old as it is, and no reading of now |

An older or a late one need not have been served before.

- **Uploads no poll has seen:** The panel uploads every two seconds or so and is asked once a minute, so
  the upload the cloud was left with when the panel fell silent is mostly one that no poll has seen.
- **On the reference plant:** In 170 days of the reference plant's records the panel was silent for more
  than twelve minutes 18 times. Each time the first answer after it was ONE old state, a copy of the last
  polled one or an upload from before the return (29 % where the next said 26), and it stood for up to 13
  minutes.
- **The newest one repeated:** The newest one served over and over WITHOUT a break has set the replay
  latch before it is five minutes old. It stays with that latch and is not counted as late: the SoC
  ladder goes on by its percent until that is ten minutes old, as before.

How late an answer is, is measured between two clocks that need not agree.

- **Distance between the clocks:** It can only come after it was sent, so the one that came with the least
  delay tells best how far they are apart (`clockMs`, handed on from body to body, with a second each for
  clocks that drift).
- **After a clock is set**
  - Either clock can also be SET, and everything after that looks as late as the step was long.
  - So an answer is not late where the clocks were apart before and agree now; and of a panel that goes on
    the fifth in a row is believed (`panelGoesOn`): each of the five was sent after the one before it and
    yet before that one came, and the last is no less late than the first.
  - One that was on time is among them where it was as late as the last but for less than a minute: after a
    step of almost five minutes some answers are over the bound and some under it.
- **A panel that starts anew:** Of one that is not late, and older by its count and its clock alone, it is
  asked only that it was not sent before the last. That is a panel that starts anew after a blackout with
  its clock behind, on a host whose clock is behind too.
- **Old answers from the store:** Old ones out of the cloud's store come in no such order, and what an
  outage leaves behind each time it lets go was sent after the time before.
- **Restarted or standing clocks:** The count begins anew when the panel does, which is why neither it nor
  the clock alone says "before". Under a mark whose clock stands still an answer is as late as the last new
  one is old.

An answer without a mark cannot be told from another: it is taken as it comes, an older one served again
too (in v1.221.0 to v1.223.0 one of the last hour was known by its figures), and the log says so once
for each panel in a process. It says so as well where the time in the mark stands still
(`markStandsStill`): an older answer is known then only while the count in its mark tells it from the newest.

`gridWordAtMs` (v1.226.0) is when the panel sent the grid word on show, on the host's clock.

- **Word and mark**
  - The word is in the message with the mark (`pd303_mc`), the pool and the watts are in others. An answer in which only
    those move is a new one, and its grid word is as old as the mark.
  - `gridWordAfter` is asked of each newest marked answer: its word, its mark and the time of the first answer that came
    with it. The memory of answers alone loses that time where the same figures come once more under one mark.
- **Answers without mark or word:** An answer without a mark, or an older one that is on show, has that time only where
  it says the same of the grid as the newest marked one, and none otherwise. One that leaves the word out leaves the
  time as it is (v1.228.0): the last word stands on in `lastGridReading`.
- **After a restart** a "no grid" is as old as the newest message on file, where that one says it, and
  otherwise as the first one of its outage (`grid-reading.json`).
- **How often the message comes:** The message does not come with every answer: in the night of 2026-12-28, with the
  grid there and a new answer every minute, it came for some minutes and then stood still for 19, 19 and 37 minutes. For
  more than half of the time the word was over five minutes old.
- **Readers and known limits:** Two readers: `okUndisputed` and `goneNow` ([chapter 5](05-runway-and-soc-alarms.md)). A
  host clock set forward by 220 to 300 s makes the word pass its five minutes between two polls until the distance of
  the clocks is known again, a second an answer. A cloud behind by a constant time of more than five minutes is taken
  for a clock that was set, from the fifth answer on (`panelGoesOn`).

From the first older or late body to the next new one:

- `shownBodySinceMs` is the first arrival of the body on show, for a late one the time it was sent, and
  `shp2ReadbackFresh` refuses it once that is more than five minutes ago. Its grid import then no longer counts as the grid being
  there, a control readback waits, and the night charge plan is told that age
  (`nightPlanPanelVerdict`), as are the panel card and the dashboard's header.
- What an older body says of a setting is never the confirmation of a write. One of the evening,
  served for some minutes after the night charge had ended, was taken for the word that the panel's
  own charge ceiling was back, and the ceiling stayed at 80 %; a restore of the reserve that had been
  lost read as done in the same way.
- Nor is what an answer of now says, where the panel sent it before the write (`settingsReadAtMs`, `readBeforeWrite`).
  - **A refused switch-off:** With the grid lost just after the night's switch-on, the answer of before it still showed
    the slots off, the reserve low and the charge ceiling at 100: a switch-off the cloud had refused counted as
    verified, and the slots charged past the close.
  - **How long times are compared:** The two times are compared for ten minutes after the write: an answer of before it
    may come five minutes after it was sent (`SHP2_LATE_MS`) and is a reading of now for five more. One that is served a
    second time within five minutes of its first arrival is a reading for five minutes after that: where nothing newer
    has come, it confirms the write once the ten are over.
  - **The charge ceiling:** The ceiling is not taken as back by an answer of the first three minutes after the night
    lowered it either (`FORCE_CHARGE_CEILING_UNDER_WAY_MS`): the order may still be under way. The first of the two
    orders that put the ceiling back goes out six minutes after the lowering at the earliest
    (`FORCE_CHARGE_CEILING_VERIFY_AFTER_MS`): the write path refuses a second one for five, and a refused one is one of
    the two.
  - **Switch-off after an ON order**
    - Nor is the switch-off verified by an answer of the first six minutes after an order to switch the slots on
      (`FORCE_CHARGE_ON_UNDER_WAY_MS`). Such an order is the ON and its re-issues until the switch-on is verified, and a
      line night's re-ON whenever it is sent.
    - A slot that takes the order reads ON a minute or two after it. A switch-off the cloud had refused in between
      counted as verified on an answer that did not show the slots on yet.
- The grid word of an older body is no reading of the grid, and that of a late one is as old as it is
  (`lastGridReading`). Neither of the two, nor the newest one served again, is new content for the recorder.
- The settings-drift watchdog (configuration chapter, 12b) reads the settings of the body on show
  (`getSettingsRaw`), and none while that is itself an older one.
- After `SHP2_SHADOW_MIN_MS` (4 min), as long as makes one body served over and over a replay, the panel
  counts as replayed (`contentStaleSinceMs`, from the first of them), and the log says so. One that counted as replayed when it began stays so until a
  new body comes.
- The clock of a slot's error code runs on while each of the older bodies carries a code for that slot,
  and stands still from the first that carries none to the next new body (`trackShp2SrcErrOnsets`). The
  newest stays on show and says nothing of now, so the code of one single body does not become a fault
  that stood for three minutes. An alarm that has stood them stays, and the next body with the code
  counts on.
- An older body is no evidence that an alert has ended (`deviceEvidencePositive`,
  [chapter 8.2](08-2-alert-monitor.md)).
- The telemetry-blind clock (`panelContentSinceMs`) goes by the replay once the panel counts as
  replayed. Before that each older body is an answered poll, so one failed quota among them is one
  failed poll.

An older body is shown in two cases, and `bodyOlder` is then set, as it is over a late one. Where the
grace hold (below) takes its pool figures as the likelier ones, it is shown as it came. After a restart
of the add-on there is nothing else to show. The older body is shown then, and gives way to one less
old, but its pool reads unknown until the panel's next new body: what it says of the pool is known to
be out of date.

A body is judged by its own figures, before the grace hold puts another percent in the place of its
own (`takePanelBody`). With the percent ON SHOW in the witness one body was two: the frozen one
counted as new once the hold over it had run out, and released the latch. The pool-out tracker reads
the same witness.

**Three clocks, three meanings — do not collapse them:**

| field | advanced by | used for |
|---|---|---|
| `lastUpdated` | any evidence of life, incl. a bare `/status` flip | the 3-min *Telemetry stale* alarm |
| `lastQuotaAtMs` | a real quota write only | **control readbacks** |
| `lastErrorAt` | a poll failure only | so an error cannot reset the staleness clock |

`setDeviceOnline` deliberately bumps `lastUpdated` (a 6 s flip must not raise a
self-clearing stale alert) and deliberately does **not** bump `lastQuotaAtMs` (it
never touches the projection). That is the third path into the defect v0.97.0 and
v1.3.0 each fixed elsewhere.

Beside them, three clocks record **content** rather than arrival.

- **When content lands:** `lastTelemetryAtMs` moves when telemetry content lands (`setDeviceQuota` or
  `mergeDeviceQuota`, REST or translated MQTT, and nothing else); the dashboard's header age reads it, and so does
  the recorder's freshness gate (architecture chapter, 4.3).
- **When content changes**
  - A REST 200 replaying a cached body still moves it, so two more clocks sit under it. `contentChangedAtMs` moves
    when a Core's content witness changed. The grid resolver's Core-import gate, `dpuContentFresh` and the
    recorder's gate for a Core read it.
  - For the SHP2, `contentNewAtMs` marks a body not seen since the content froze (`advanceBodySeen`), nor served
    before. That lets the recorder write the first new body under a shadow latch that the alarm path still holds.
    `setDeviceList` carries all three across its rebuild of each device.

Two more clocks serve the SoC ladders (v1.221.0; [chapter 5](05-runway-and-soc-alarms.md), *SHP2-blind failover*).

- **Pool percent and its stamp**
  - `poolRead {pct, atMs}`, on a panel, is the pool percent the projection showed at its last REST body that was not a
    repeat and whose own pool figure the store took, stamped with the arrival of that body.
  - The store may first show a body's own percent on a repeat of it: it held its last-good figure over the body when it
    arrived, and the hold ran out ten minutes later.
  - The stamp is then still the body's arrival, which is kept apart (`poolBodies`: the bodies of a panel's last hour of
    answers, each with its first arrival, `advanceBodies`).
  - An old body served again after another one, or two old ones served in turn, have therefore not arrived anew, and a
    late one is stamped with the time it was sent.
- **What ends the blind alarm:** A standing "Reserve alarm blind" ends on this clock too (v1.223.0,
  `standingReserveBlindSince`), and so do the words "All clear" and the onset on file.
- **Before v1.225.0:** Until v1.225.0 a body was told by what it says. A panel with few loads has a handful of values to
  send, and its own readings were old ones by that, hour after hour: a pool that was read every minute counted as
  unread, and rules of their own had to tell such a panel from a cloud that repeats itself.
- **Host clock set back:** With the HOST clock set back while the alarm stands, its onset goes back by the same step, so
  its age and its level stay, and a reading is told by the panel's own marks (`standingPoolRead`): one that was not
  there at the last evaluation, not one that merely lies ahead of the clock.
- **An older body on show:** `bodyOlder` is set while the body on show is one that a newer one has followed, or a late
  one: what it says of the grid is what the panel saw then (chapter 5, `oldWord`).
- **The MQTT stream**
  - `stream {lastAtMs, soc?, odd?}` is the device's own MQTT stream as this process has heard it (`coreStream.ts`). It
    holds the newest message of the present unbroken run. A silence of more than `SHP2_READBACK_STALE_MS`, or a message
    stamped before the one before it, begins a new run and carries nothing over.
  - For a Core it also holds the unit percent a message of this run last carried and something bore out (`soc`). Beside
    that stands the one its newest percent message carried, where nothing has borne it out yet (`odd`).
  - A message that translates to nothing is still the stream being heard (`noteStream`).
- **REST bodies beside the stream**
  - A REST body bears out an `odd` percent it agrees with within a point. One that shows the percent last taken instead,
    and is not the body of before served again, marks the odd one `denied` (`streamAfterBody`, `dpuBodyIsNew`).
  - The Core's last body is remembered on its own, because the stream's messages move the projection between two polls
    and an old body moves it back. It neither begins a run nor keeps one alive.
- **In memory and on file:** All of these are in memory, and `setDeviceList` carries them; the memory of bodies
  `poolRead` goes by is on file since v1.225.0 (*The onset across a restart* below).
- **Power of each pack:** Each pack of a Core also carries the power its stream itself last sent, at any age,
  `streamInputW` (v1.187.0) and `streamOutputW` (v1.221.0), each with its time: the resolver's test for a measured drain
  reads the pair (chapter 5, *Signals combined*).

> ★ `setDeviceList` rebuilds every device object from an explicit literal on each
> 60 s poll and silently drops any field not named there. Every sticky clock must
> be listed in it. `lastErrorAt` was lost that way from v0.97.0 until v1.143.0 —
> masked, because the next `setDeviceQuota` re-derives most of them microseconds
> later, but **not** when the quota fetch then fails, which is exactly when a
> frozen projection matters. There is a mutant per field.

##### Push dwells are a per-family table (v1.143.0)

`pushDebounceMsFor` holds the exceptions. A family that repairs itself within a
known window should not page inside it — the alert still appears on screen
immediately; only the push waits. `msg-rate-floor-` waits 20 minutes, which is
`sessionSelfHeal`'s own starvation trigger, on the measurement that 42 of 50
pushes in one 52.5 h window were that family with a 9-minute median duration.
v0.38.0 set the precedent for the load-anomaly family at 72% of pushes.

The prefix must stay **exact**: leaking a 20-minute hold-down onto a neighbouring
family would delay a real page, a worse defect than the one it fixes. Pinned by a
boundary test and a mutant.

##### The evidence doctrine (v1.140.0)

Four detectors read absence from a filtered collection as evidence of success.
They are now gated on the same rule the alert falling edge already states as
`fallingEdgeFrozenByEvidence`: **a thing that was never observed is unevaluable,
not recovered.**

| Gate | Was | Now |
|---|---|---|
| `alarmPathShp2Sns()` | roster filtered on `projection.kind === 'shp2'` — a projection only exists after a SUCCESSFUL fetch, so a restart while the panel was dark left it `[]` for the whole window | resolved by IDENTITY via `shp2Panels` (`productName`), which `setDeviceList` keeps for offline devices |
| `shp2ReadbackFresh()` | the actuator compared a FROZEN projection to its target by strict equality | a control readback requires `online === true` and a sample newer than `SHP2_READBACK_STALE_MS`; while the cloud goes back to old bodies, a body on show no older than that (v1.225.0) |
| `orphanedNotifiedIds()` | any persisted id absent from (current ∪ tracked) was resolve-pushed at boot | ids whose source device is absent/stale are **held**; the hold has a deadline and expiry **drops**, never resolves. An id replaced by a worse alert while the add-on was down is not resolved until that alert ends (v1.220.1) |
| `retireAbsentPacks()` | deleted a confirmed record after 48 h of absence, however that absence arose | retirement requires the pack's LAST SEEN chassis to be online and reporting; a `DEFECTIVE_PACK_ABSOLUTE_RETIRE_MS` backstop bounds the hold |

Two properties are load-bearing and easy to lose:

- **Holds need deadlines.** Several devices are permanently unevaluable — an
  RMA'd Core (`setDeviceList` never deletes, so it sits at `online:false` for the
  process lifetime), a bench spare whose offline state is by design, and the 1006
  accessories which report `online:true` with `lastUpdated:0`. Without a deadline
  their notifications would linger forever.
- **A never-pushed record is dropped before the evidence test.** A `sent:false`
  record cannot produce a false all-clear, and holding those would stop the sweep
  collecting for exactly the noisiest families it exists to clean up.

`sensor.power_poll_health` (unique_id `ecoflow_poll_health`) publishes the poll verdict (`ok`, or
`shp2-fetch-failed` / `shp2-not-polled` / `shp2-content-frozen`; since v1.231.0 `poll-failed` where the
whole poll of the cloud failed, which up to then left the verdict of the poll before).

- **Order of the verdicts**
  - The three `shp2-…` verdicts are ordered by how hard the evidence is: a failed fetch is the plainest fact, a
    never-asked device the next, and a frozen payload the weakest inference. So the verdict always
    names the strongest evidence available.
  - `shp2-content-frozen` (v1.148.0) is reported only when the panel answered `200 OK` and counts as
    replayed (`contentStaleSinceMs`). That is the shadow latch above or, since v1.225.0, no new body
    for 4 min while the cloud answers with older ones.
- **Why the sensor exists:** the SHP2 half of this had to be argued from code
  reading: the value was computed every 60 s and stored nowhere, so no amount of history could show
  whether it had ever manifested.
- **A poll that throws early** (the device list itself fails, so no quota is asked for) records
  `poll-failed`. Until v1.231.0 it recorded no verdict, and the sensor kept its last one, `ok`
  included. From a start to the end of the first poll it reads `ok`. Such an outage is the
  telemetry-blind alert's to report.

Proven by `scripts/mutate-absence-evidence.mjs` (18/18 killed), including four
mutants that leave every pure function correct while reverting a live call site.

> If EcoFlow ever does extend coverage, the honest signal needs no detector: the device
> stops erroring and `lastUpdated` advances. Check `/api/debug/raw`. Note also that an
> accessory contributes **no** alarms, energy totals or HA entities even when its data
> flows — there are zero server-side consumers of a `generic` projection (see
> §Projections), and for PowerInsight and the EVSE an all-null projection would actively
> regress the UI by replacing `SmallDeviceCard`'s honest "app-only device" badge.

Proven by `scripts/mutate-poll-health-attribution.mjs` (8/8 killed), including mutants
that leave `pollHealthVerdict` correct while making the real `tick()` inert, and one that
reinstates the deleted doorbell's machinery.

---

### Projections (`ecoflow/project.ts`)

`projectByProduct(productName, quota)` dispatches on the product name:

- `…includes('delta pro ultra')` → `projectDpu` (`kind: 'dpu'`)
- `…includes('smart home panel')` → `projectShp2` (`kind: 'shp2'`)
- otherwise → `projectGeneric` (`kind: 'generic'`; D3+, R3+, EVSE, WAVE, generators)

Two helpers guard field reads: `num(q,k)` (finite-number-or-null) and `str(q,k)`.

#### DPU projection (`projectDpu`)

Reads the `hs_yj751_*` register families. Up to **5 packs** (`hs_yj751_bms_slave_addr.{1..5}.*`),
each a `DpuPack` (32S1P; per-cell mV sum to `packVoltageMv`; Wh ≈ mAh × 0.1024).
Notable per-pack fields: `soc/soh/actSoh`, `inputWatts/outputWatts`, `temp/cycles`,
`packSn`, capacities (`designCap/fullCap/remainCap/accuChgCap/accuDsgCap`), thermal
arrays (`cellTemp[7]`, `mosTemp[4]`, `ptcTemp[4]`), voltage arrays (`cellVol[32]`),
`balanceState`, `ocv` (65535 sentinel → null).

Top-level: `soc`, `packCount` (`bpNum`), PV high/low (watts/volts/amps/errcodes),
`acInWatts` = `inAc5p8Pwr + inAcC20Pwr`, `acOutWatts`, `totalInWatts`/`totalOutWatts`
(`wattsInSum`/`wattsOutSum`), split-phase legs (`outAcL{11,12,14,21,22}Pwr`),
`sysErrCode`, EMS limits, `chgMaxSoc`/`dsgMinSoc`.

All of it is the Core's own telemetry. A Core the cloud lists offline is not asked for its quota:
unless messages of its own still arrive, its last projection stays as it was, and after a restart
it has none. What the panel reads at its slot (below) is then the only current reading of that battery.

**`deriveWholeUnitBatAmp`** (v0.33.0): the raw `batAmp` register under-reads by ~4–7×,
so whole-unit DC current is derived from per-pack power:
`batAmp = (Σ inputWatts − Σ outputWatts) / batVol` (charging positive), falling back to
the raw register only when pack power or `batVol` is unavailable. This is the series the
internal-resistance model reads.

#### SHP2 projection (`projectShp2`)

The SHP2 is the home's grid interconnect and owner of the backup pool.

**Circuits (1..12):** each `Shp2Circuit` reads live watts from `loadInfo.hall1Watt[i-1]`,
name/`setAmp` from `loadIncreInfo.hall1IncreInfo.ch{i}Info.*`, split-phase link from
`pd303_mc.loadIncreInfo.hall1IncreInfo.ch{i}Info.splitphase.{linkCh,linkMark}`, and
priority/enable from `pd303_mc.LoadStrategyCfg.hall1ChInfo[i-1]`.

**Paired circuits (`Shp2PairedCircuit`):** double-pole 240 V loads are grouped —
primary = smaller channel (carries name + breaker rating), watts = sum of both legs.
> SHP2 native `loadPriority` is **ASCENDING = most-protected** (highest number sheds
> FIRST; e.g. Pool Pump = 25, a subpanel = 1). This is the **opposite polarity** of
> `loadShedRegistry.ts`'s internal convention (priority 1 = shed-first). They are
> different systems — do not unify them.

**Energy sources / slots (1..3):** each `Shp2EnergySource` reads `pd303_mc.backupIncreInfo.Energy{i}Info.*`:
`devInfo.modelInfo.sn`, `batteryPercentage`, `isConnect`, `isAcOpen`, `devInfo.fullCap`, `devInfo.ratePower`,
`emsBatTemp`, `hwConnect`, `errorCodeNum` (`disconnectReported` is set only when `isConnect` is reported as 0, so a body
that leaves the key out can be told from a disconnected slot, v1.219.0), plus each slot's `ch{i}ForceCharge` (the flat
key, else the `pd303_mc.`-prefixed one; v1.80.0) as `forceCharge`.

- **The force-charge field:** That is the EcoFlow app's "Charge Now" switch, which the Charge Now responder and the
  house-panel pin guard read.
- **Power fields of a slot:** The same subtree's power fields project as `pvWatts` (`pvChargeWatts`), `pvHighWatts`
  (`pvHeightChargeWatts`), `pvLowWatts` (`pvLowChargeWatts`), `inputWatts` (`lcdInputWatts`) and `outputWatts`
  (`outputPower`, the magnitude of the slot's `backupInfo.chWatt` while the Core supplies the panel), each null when
  omitted. They are REST-only (`pd303_mc.*`, the ~60 s poll) and recorded per slot as `src<n>_pv_w` (the PV figure the
  energy bridge integrates: the two MPPT fields when either is reported, else `pvChargeWatts`), `src<n>_pv_hv_w`,
  `src<n>_pv_lv_w` and `src<n>_in_w`.
- **Who reads the solar fields:** The bridge books energy from the PV fields only for a slot whose field has passed its
  check against the inferred lower bound ([chapter 7, path
  (c)](07-1-energy-accounting.md#22-the-two-accumulation-paths)); the Fleet PV and Battery Net power sensors also read a
  field that is present in daylight and not checked yet (v1.190.1). The night plan (v1.204.0), the forecast cards
  (v1.218.0) and the runway (v1.220.0) read `src<n>_pv_w` under checks of their own (`panelPvBasis.ts`).
- **Temperature and slot order:** `emsBatTemp` feeds the temperature alarm of a battery whose own cell temperatures are
  not current (`panelSlotTemp.ts`, v1.219.0). `sourceWatts[k]` (`backupInfo.chWatt`) pairs with `Energy{k+1}Info`,
  checked live against `outputPower`.

**The pool reader (v1.208.0).** `ecoflow/poolDiag.ts` `poolDiagFromRaw(raw)` reads, from one REST body and for the pool-out tracker, the recorder and the change log ([chapter 8](08-1-alerts.md#22-alerts-emitted-id--condition--severity)): the raw pool trio with its coherence verdict and the `pd303_mc` copy of the capacity.

- **Fields per slot and channel:** Per slot `isConnect`, `hwConnect`, `isAcOpen`, `isEnable`, `isPowerOutput`, `isGridCharge`, `isMpptCharge`, `emsChgFlag`, `chargeLimit`, `multPackNum`, `errorCodeNum`, `devInfo.fullCap`, `devInfo.ratePower`, `devInfo.type`, `outputPower`, `lcdInputWatts`, the slot's `backupInfo.chWatt` and `ch<n>EnableSet`. Per channel `ctrlSta`, `backupIsReady`, `forceChargeSta`, `wakeUpChargeSta` and the two backup relay counts when sent.
- **Fields of the panel:** And for the panel the three error lists (backup, master, hall), `masterRlyErrFlg`, `ntcOverTempErr`, `powerSta`, the two stop reasons, `sysCurRunningState`, `gridSta`, the four relay states and the four master relay counts. A missing key is null.
- **Error lists:** An error-list entry is accepted as base64, a byte array, hex or a number, and printed as spaced hex bytes with its index; its element form is not established, and one that cannot be decoded is reported as unrecognised. At most 64 non-empty entries of a list are kept (the panel sends lists of 20), and all of them are counted.

It is recorded per panel through the existing cadence, retention and freshness gate (nothing during a stale shadow): `backup_full_wh` (the capacity as served), `backup_full_raw_wh` and `backup_pct_raw` (before any hold).

- **Other recorded columns:** Per slot `src<n>_full_wh`, `src<n>_flags`, `src<n>_err` and `src<n>_ctrl` (the control state's enum index, −1 outside the enum). `err_backup_n`, `err_master_n`, `err_hall_n` (non-empty entries), `panel_flags`. And from the tracker `pool_counted_slots` (on a capacity it could judge) and `pool_out_mask` (bit n − 1 for each slot the standing alarm names, 128 when a slot out is not identified, 0 with no alarm).
- **How flags are packed:** A flag mask is `bits + 65536 × sent`: bit i of `bits` is the flag's value and bit i of `sent` says the panel sent it, so a missing flag is never recorded as off. Slot bits, from bit 0: `isConnect`, `hwConnect`, `isAcOpen`, `isEnable`, `isPowerOutput`, `ch<n>EnableSet`, `backupIsReady`, `isGridCharge`, `isMpptCharge`, `emsChgFlag`, `forceChargeSta` on, `wakeUpChargeSta`. Panel bits: `masterRlyErrFlg`, `ntcOverTempErr`.

Each change of a discrete field is logged once at INFO (`pool-diag: slot 1 isPowerOutput 1 → 0`), old value to new, the slot by number and never a serial; an error code and a non-empty error list are said in the body they first appear in.

- **What counts as a change:** The comparison is with the last signature saved in `pool-out.json`, so a restart neither invents a change nor loses one, and it reads only bodies that are new content.
- **Relay counters and states:** The relay counters and relay states are carried instead: their change since the last line is said in one line whenever another field changes and at each tracker event (the master relays had switched 966, 967, 5,207 and 5,207 times by 2026-11-17).
- **Many changes at once:** More than 12 changes in one body are written as one line that lists them all (a body missing a block of keys changes up to 63 fields at once).
- **Capture files and debug route**
  - At the first fault observation, the raise and the end, the body's allowlisted keys are written to `pool-events/` beside the database (20 files, at most 64 KiB each). They are the panel's backup and master blocks, the three error lists, the pool trio and slot watts, and the top-level scalars.
  - Never written is a key ending `.sn`, nor `chName`, `area`, `localTime` or `timeZone`. Nor is a string value shaped like an identifier, alone or as an element of a list (an error-list entry in hex digits is kept).
  - Above 20 files the oldest first-fault captures are removed first, and the file just written never. `GET /api/debug/pool-out` returns the tracker per panel (by role, not serial) and the capture files by index.

Panel-level
v1.80.0 fields: `forceChargeCeilingSoc` (`foceChargeHight`, sic), `stormWatchEnabled`
(`stormIsEnable`), `epsMode` (`epsModeInfo`). The `sn` here is the Core↔SHP2 connector
mapping — **positional to slot but the SN is read from the slot's own `devInfo`, not
inferred from position**; spares never appear.

**Strategy (`projectShp2Strategy`):** load-shed enable/config, `midPriorityChDischargeLow`,
`backupMode`/`overloadMode`/`smartBackupMode`, `backupReserveSoc` (**flat
`backupReserveSoc` key only** — the same field the floor alarm defends with; do not
re-point it at a `pd303_mc.*` variant without changing the alarm), `backupReserveEnable`,
`solarBackupReserveSoc`, and a decoded `timeTask` charge schedule.

**`decodeTimeScale`:** the `timeScale.sta` bitmap is an array of base64 bytes, MSB-first,
18 bytes × 8 bits = 144 slots → 10-minute resolution, decoded into contiguous active
`{startMinute, endMinute}` windows.

#### Backup pool + grid presence

`backupBatPercent / backupFullCapWh / backupRemainWh` come from
`backupIncreInfo.{backupBatPer, backupFullCap, backupDischargeRmainBatCap}` — the SHP2's
**own aggregate** fields (NOT summed from per-slot data). This is why a cloud-offline DPU
does not over/under-count the pool, and why a stale slot is **not** subtracted (that
would falsely lower reserve % and false-escalate the floor alarm).

`backupFullCap` is the sum of the sources' `fullCap` — the packs' **nameplate** (6,144 Wh per
pack; 92,160 Wh at 15 packs) — and does not track pack health. At a 2026-10-11 reading on the reference plant
`backupDischargeRmainBatCap` equalled each source's `batteryPercentage` applied to its `fullCap`,
exactly: both figures are nameplate-scaled Wh. The packs' own measured full-charge capacity is
the per-pack `fullCapMah` (94.4 % of nameplate across the home packs on that date;
`docs/PERFORMANCE.md` §4).

The percent itself is a fraction of that measured capacity (each source's `batteryPercentage`
follows its packs' `remainCapMah / fullCapMah`), so the nameplate energies read high by the packs'
capacity ratio.

- **Where the ratio applies:** Since v1.187.19 the runway and the forecast SoC trajectories multiply
  both energies by the measured ratio (`poolEnergyBasis.ts`, §5.1.3a), and since v1.202.0 so does
  the night-charge planner (`plannerPoolKwh`). For a Core that is not reporting, the ratio is the
  last one it reported, for 30 days, then the lowest known for any Core.
- **Figures left unchanged:** The published Backup Capacity / Backup Remaining sensors, the percent
  and the floor alarm keep the panel's own figures unchanged.

The trio is gated for coherence before publish:

**`coherentBackupPool(pct, fullCapWh, remainWh)`** (v0.54.4): requires the full trio +
`fullCapWh > 0`; checks `|pct − remain/full×100| ≤ BACKUP_POOL_COHERENCE_SLACK_PCT (=5)`.
Incoherent (or incomplete) → **all-null (unknown)**; every consumer (SoC alarm, reserve
alert, runway, MQTT, recorder, TUI) treats null as "no data" and self-heals. This
suppressed the 2026-06-21 `50→2%` false SoC-alarm cascade off a transient `0.0%` member.

**Grid presence** (`pd303_mc.masterIncreInfo.gridSta`):

| `gridSta` | Meaning | `gridConnected` (alarm-facing) |
|---|---|---|
| 0 | grid volt. not detected (islanded) | `false` |
| 1 | Grid OK | `true` |
| 2 | grid energized but over-volt/over-freq → SHP2 islands onto EPS | `false` |
| null | field absent / older firmware | `null` (never fabricate) |
| any other | undocumented status — not "Grid OK" | `false` |

`gridConnected` is **VALUE-1-ONLY**: true iff `gridSta === 1`. Unlike `gridWatt`
(`wattInfo.gridWatt`, which reads 0 in the gaps between the SHP2's ~8 kW charge bursts),
`gridSta` is the master controller's live line-sensing flag — present even when not
momentarily drawing. It feeds `gridState.computeShp2GridConnected` as an additive
backstop (true) — only from a fresh readback since v1.179.0 — and since v1.178.0 its last
value vetoes a declared grid (false); see §5, *4. Grid backstop resolver — `gridState.ts`*, 4.2 Signals combined.

#### Grace-hold + slew guard (`backupPoolWithGraceHold`)

Applied in `snapshot.ts::applyBackupPoolGraceHold` after every ingest, mutating the
projection in place so **every** consumer sees one consistent value.

- **Live coherent** → publish live, refresh the hold anchor.
- **Live incoherent, hold within window** → publish HELD (anchor `atMs` NOT advanced,
  so the window keeps closing — a sustained outage can't hold forever).
- **Live incoherent, hold absent/expired** → publish null (gauge → unknown).

`BACKUP_POOL_GRACE_HOLD_MS` default **180000 (3 min)** — longer than a reconnect blip
(which happens ~10–15×/day), shorter than a real outage, and **must stay below the SoC
alarm's `SLEW_BASELINE_MAX_AGE_MS` (10 min)**.

A second guard rejects a **coherent-but-implausible** single-tick SoC slew from a fresh
held baseline (`BACKUP_POOL_SLEW_MAX_AGE_MS = 10 min`):
`BACKUP_POOL_MAX_SLEW_PCT` (env `BATTERY_SOC_MAX_DROP_PCT`, default **25**) on the
~92 kWh pool is physically impossible in one poll. **Asymmetric gating:** a DROP is
rejected only from a HEALTHY baseline (`>= 30%`) — never mask a low near the danger zone;
a RISE is rejected **regardless** of baseline health (holding the lower value can only
over-alarm, never mask a low). The rise-gate specifically stops a stale-HIGH replay from
becoming the "healthy" baseline that then arms the drop-guard to mask every subsequent
real low.

Two cases the age of the held figure does not tell apart, since v1.225.0:

- **An older body served again.** A body that the panel sent before the newest one (`advanceBodies`) does not replace
  what is held: the figure shown stays the newest.
  - **When the held figure expires:** Nor does it replace one that has run out: after three minutes of bodies without
    pool figures the pool reads unknown, the figure is kept out of sight (`BackupPoolHold.expired`), and what comes next
    is judged beside it as before.
  - **Percent of the older body:** The older body's own percent is kept apart (`DeviceSnapshot.olderBodyPct`) for the
    SoC ladder's pass over the criticals still owed. Where it agrees with the held figure to within the 25 points it
    keeps the ten minutes running, as it did when it still replaced the figure; without that, one false answer after an
    hour of old copies was believed at once.
  - **A newer body refused**
    - Where nothing but such a copy keeps the guard on, a newer body it refuses may be a true fall, and old copies in
      between would keep that out for good.
    - So its percent is remembered (`BackupPoolHold.refused`), and for one that says the same again, to within three
      points and half a point for each minute since, the ten minutes count from the copy before the first of them.
    - A RISE goes by that only where three bodies agree on it: a false 57 % said twice is no truer than once. One
      refused within ten minutes of a reading of the panel's own is false for certain, and leaves nothing behind.
  - **When it replaces the figure**
    - An older body does replace the held figure in two cases: that figure is of one body or two that no third has borne
      out in ten minutes and the older one says less, or it is itself of an older body taken by this rule, and the next
      one is less old.
    - A false 57 % as the panel's last word would otherwise stay over the true 22 for as long as the cloud served it.
- **A fall that came while the pool was not read.** A panel often comes back from an outage with a
  copy of its last body. That copy made the held figure new again, so a pool that had fallen from 80
  to 9 % in eight hours was shown at 80 for ten more minutes.
  - **When a fall is believed**
    - A far fall is now believed as soon as it is borne out (`poolFallBorneOut`). `POOL_FALL_BODIES`
      (3) different bodies in a row must give it over `POOL_FALL_STOOD_MS` (90 s) or more.
    - Each must be within five points of the one before, and the first three within
      `POOL_FALL_SPREAD_PCT` (3) of the first (`advancePoolRun`). False answers on their way back to
      the true percent, 52, 48 and 44, agree each with the one before.
    - The pool had last been read more than ten minutes before the first of them. And the capacity is
      that of the last reading within 5 %.
  - **A single answer between:** One single answer between that reading and these three does not
    count as a reading, for ten minutes at the most: the first after an outage is often a false one.
    Such a fall carries `poolRead.borneOut`, which the SoC ladder's own guard reads ([chapter
    5](05-runway-and-soc-alarms.md), *Coherence guard vs. transient zero*).

What the guard is there for is refused as before.

- **What is refused:** One case is one false body of a panel registering again (on record 44, 17,
  57 and 35 % in four bodies, and a coherent 0 %). The others are a fall in a pool read within the
  last ten minutes, and a percent of another capacity (with a Core out of the pool it is the mean
  of the others).
- **Rises and repeated bodies:** A far rise is not believed early whatever says it. Repeats of one
  body are one body, and one with no pool figures neither joins a run nor ends it.
- **Tests:** `test/poolReturnsLow.test.ts` plays the returns, with a restart and without one, and
  `test/oldBodyScenes.test.ts` the orders in which true, false and old bodies can come.

A restart of the add-on changes nothing of this. What is held and the run are on file with the bodies
(*The onset across a restart* below), and the next body is judged as it would have been.

- **Until the first good body:** The figures themselves are not shown again (`expired`): the pool
  reads unknown until a body gives one that the store takes.
- **Before v1.225.0** nothing was held after a restart and the first answer was
  believed whatever it said. A copy of 54 % from hours before kept the panel's own 28 % off the
  screen for ten minutes, though 29 had been read a minute before the restart, and a false zero as
  the first answer was announced.
- **Test:** `test/oldBodyRestarts.test.ts` plays every one of those orders again with a restart
  before its answers: no other percent is shown and nothing else is said than without it.

What is left.

- **The first body after a gap**
  - The FIRST body after more than ten minutes without one is believed whatever it says, as in every release; a false
    zero there is shown and said, and since v1.225.0 it stays until the panel's next own body where the cloud then
    serves only the last true one.
  - (That stream is the same as the one of a pool that did run empty.) While the cloud serves an older body whose
    percent is above a rung, a critical owed at that rung waits, unless the grid is known to be gone: until the panel's
    next own body, or until it has given no answer for five minutes.
- **Repeated false zeros**
  - Two false zeros with nothing but older bodies between them, more than ten minutes apart, are believed, for two such
    bodies cannot be told from a pool that did run empty, and so is one that the cloud serves again after as long; it
    stays until the panel's next own answer, and for ten minutes at the least.
  - Three in a row right after an outage from which one true body had just come are believed as well.
- **A false higher answer:** A false answer that says up to 25 points MORE than the pool holds is shown at once, as in
  every release, and where the cloud then goes back to the last true one, that one takes its place after ten minutes.
- **An own body not confirmed:** One own body that nothing has borne out in ten minutes gives way to an older one that
  says less: the percent is then too low until ten minutes after the panel's next own bodies began, a critical is
  announced that is not true, and a force charge whose start is reckoned from it begins early.
- **Bodies without pool figures:** After three minutes of bodies without pool figures the pool reads unknown, and an
  older body with a percent does not stand in for it: a rung that had not been announced by then is announced with the
  panel's next own body, as where the polls fail.
- **On record:** None of these is on record.

`snapshot.ts` also tracks `backupPoolUnknownSince`, the onset of a published-null pool, for the reserve-blind
compensating alert.

- **Onsets of error codes**
  - It tracks `dpuErrOnset`, the per-DPU `sysErrCode` onset, re-baselined on a clear. A change of code keeps that onset
    since v1.220.2, and a body without the code neither clears nor runs it since v1.225.0. It debounces the "Inverter
    error code" CRITICAL through 20–160 s reconnect blips.
  - `shp2SrcErrOnsets` is the per-slot `errorCodeNum` onset; this one and the per-DPU one both have `unreadSinceMs`
    while the code is not read. `mpptErrOnsets` (v1.174.0) is the per-Core HV/LV MPPT string-error onset, whose clock
    runs only while the code is non-zero AND the string is producing.
- **The pool-unknown onset on file**
  - Since v1.187.4 the pool-unknown onset is persisted (`pool-unknown.json`, `POOL_UNKNOWN_PATH`), so a restart inside a
    blind window carries the onset instead of restarting the reserve-blind clock, when the add-on was down for an hour
    at most (`POOL_UNKNOWN_CARRY_MAX_GAP_MS`).
  - Since v1.195.0 an episode of up to a year is believed (a panel dark for weeks keeps its onset). A file found in a
    directory this process cannot write (`poolUnknownDirWritable`, a read-only `/data`) is not carried and never written
    back.
  - Its panels stay pending (`poolUnknownCarryPending`) with no carried onset (`poolUnknownCarried`), so a dark panel is
    blind since its first listing in this process.
- **Release by the alert set:** The alert set lets one go as for a carried onset (`alerts.darkPanelBlindRaised`: once it
  reports or its own alarm stands; since v1.197.1 the pinned house panel's too, which before had no alarm while dark and
  went only once it reported).
- **A dark panel's first projection:** Since v1.197.1 a panel's first projection that reads the pool unknown keeps the
  onset its dark alarm read (the earlier of the carried onset and its first listing, on the store's clock), instead of
  starting the clock at that projection.
- **Panels never projected**
  - Since v1.197.1 (review) a panel listed in this process and never projected is saved too, blind since that listing
    (`darkListedOnsets`; a carried entry it holds is kept instead, being earlier), and its first projection rewrites the
    file, so a pool that reads retires it there and then.
  - Before, a panel dark since a cold boot had nothing on file, and a second restart while it stayed dark started its
    clock again. Not while the file is untrusted.

#### The onset across a restart (v1.224.0)

"Reserve alarm blind" counts how long the pool has not been read, and the file does the same. The onset
of every outage is on it from the poll that shows it:

- a pool that reads unknown: since it did, or since the outage before it, where the panel came back
  without a pool figure;
- a panel listed offline, dropped by the device list, or listed online without a body for
  `POOL_NO_BODY_DARK_MS` (3 min): since its last new upload, whatever that said (`panelSilentSinceMs`,
  `darkListedOnsets`). One old answer in an outage does not begin the clock anew (v1.225.0).

It leaves the file with a reading of the pool (`poolReadAgain`: a body whose own pool figure the store took,
`DeviceSnapshot.poolRead`, that first came after the onset and was not late) and with nothing else.

- **Bodies that leave it there**
  - A body without a pool figure and the body of before the outage served again leave it there. So does a single new
    body while the panel counts as replayed, where the alarm has stood in this process (`poolBlindStood`): it does not
    end that alarm either.
  - Where none has stood it is a reading like any other (v1.225.0); left on file, the onset raised a critical after a
    restart over a pool read minutes before.
- **Host clock set back:** With the host clock set back an onset can lie ahead of it: any reading ends that one, and a
  restart takes it for one of now.
- **After a restart** the carried onset holds the alarm until the pool is read, whether or not the
  panel answers (`alerts.carriedBlindSince`), and it holds the alert set unsettled until that alarm stands.

Before, a panel the cloud listed offline kept its last percent, so its outage was on no file: restarted
57 minutes into it, off-grid, the critical push came 58 minutes late, and one already pushed left the
list and came back as a warning. `test/blindOnsetAcrossRestart.test.ts` runs each outage with the
restart and without it and compares the alarm minute by minute.

Since v1.225.0 `shadow-witness.json` carries, beside each panel's last witness, the bodies of its last hour (the mark
of each with a digest, its first arrival, its number and, where it is known, when the panel sent it) and the last
reading of its pool (`bodiesToFile`, `bodiesFromFile`).

- **Grid word and reserve:** Since v1.226.0 also what the newest marked one said of the grid, with the time of its
  mark (`gridWordFromFile`), and since v1.231.0 the backup reserve of the newest one, with the time at which the
  panel sent it (`reserveWord`).
- **Why sending times are kept:** With the arrival alone an answer that had come some minutes late and was served
  again after a restart was one "sent" when it came, and confirmed a write of the minutes between
  (`settingsReadAtMs`); and the next one after it counted as sent that much later than it was.
- **Bodies from before a restart:** A body of before the restart, served again, is known by it, an upload of before
  the newest of them by its mark, and neither is a reading of this process. Before, only the very last body was
  known, and an older copy took the outage off the file and ended the alarm.
- **Grace hold and run:** It carries as well what the grace hold judges the next body by: the figures held, with all
  that belongs to them (`poolHold`, `holdFromFile`), and the run of bodies that agree (`poolRun`, `runFromFile`). The
  bodies are numbered anew when they are read, and the numbers in the hold with them (`placeOnFile`); of a longer
  file the last `SHP2_BODIES_KEPT` are taken, and the newest wherever it stands.
- **Writing and reading the file**
  - A time ahead of this host's clock counts as now, and a damaged entry is left out.
  - The file is written at every answer that says something of the pool or the circuits, a repeated one too, and
    whole or not at all, for a power cut is when it counts.
  - One without these entries, as an older version leaves it, is read as before: the first answer after that start is
    a new one.

Two limits. A panel that no device list names after the restart is not in the device map: nothing is raised for it, and its entry lapses after an hour. And
where an outage changes its form (listed online without bodies, then offline), the carried onset is that
of the whole outage, so the alarm can stand sooner than in a process that did not restart.

---

### SHP2 membership: home cores vs. spares (`shp2Membership.ts`)

An account can hold more Cores than the panel's three source slots: a Core kept off the panel,
a bench spare for example, reports telemetry but cannot deliver energy to the home bus. Which
Cores are wired comes from the SHP2's own connected-source roster. Every fleet aggregation must
exclude spares. (The reference plant's own roster is recorded in
[the reference plant's notes](../history/reference-plant-notes.md).)

- **`shp2ConnectedDpuSns(devices)`** → `Set<sn>` of connected sources = the SHP2's
  `sources[]` filtered on `isConnected && sn`. Empty when no SHP2 is present.
- **`isShp2Connected(sn, connected)`** → **fallback semantics**: when `connected` is
  empty (no SHP2 observed / DPU-only setup) returns **true for every SN** (so a
  no-SHP2 user's tiles aren't zeroed), except for a unit `BENCH_SPARE_SNS` names, where that is
  set, unless the last-known roster lists it (v1.191.0). Otherwise membership is exact.
- **`SPARE_DPU_SNS`** = the static allowlist of bench-spare serials written in the source.
  `BENCH_SPARE_SNS`, when set, replaces it at every site that reads it (`none` empties it); the
  literal itself is never edited.
  - **Limits of the list:** It is a **floor, not the answer**: a DPU it does not name is never
    treated as a spare. A literal goes stale when a plant is rewired, naming a wired Core or
    missing a bench unit.
  - **Roster check and offline alert:** So `isBenchSpareSn(sn, lastKnownRoster?)` (v1.121.0)
    treats an SN as a spare only when the literal names it AND the durable last-known SHP2
    roster (`setLastKnownHomeRoster`, persisted by index.ts) does not list it. It can only
    remove spare status, never add it. A spare's offline state is the *expected* steady state →
    its connectivity alert is non-annunciating.
- **`isExpectedOfflineSpare(sn, …, lastKnownRoster?)`** = `!connected.has(sn) && isBenchSpareSn(sn, lastKnownRoster)`.
  A live connected source is always re-armed, and while the SHP2 is dark (`connected` empty)
  the persisted last-known roster decides, not the literal alone. The `!has` re-arms a spare the instant it's wired into an SHP2 and reports as a
  connected source.
- **`isSourceDpuStale(source, devices)`** (observability only): a connected slot whose
  underlying DPU is itself cloud-offline. Surfaced as `dpuStale` on the source (set by
  `snapshotForClient`); does **not** change backup-pool capacity or the floor alarm.
- **`isSourceDpuFrozen(source, devices, nowMs)`** (v1.188.1): a connected slot whose Core is
  listed online with a projection but whose content has not changed within
  `SHP2_READBACK_STALE_MS` (`dpuContentFresh`, the clock the grid resolver's Core-import gate
  reads). Surfaced as `dpuFrozen` by `panelForClient`, which also puts `readbackFresh` on each
  panel.
- **`homeCoreCoverage(devices)`** → `{ connected, reporting, complete }`.
  - **Roster** = SHP2 connected sources (the union across panels), else the
    persisted last-known home roster (v1.121.0), else every DPU not in the bench-spare floor
    (`benchSpareFloor()`: `BENCH_SPARE_SNS` when set, else the `SPARE_DPU_SNS` literal). Roster
    SNs absent from the device map count as not reporting, the conservative direction.
  - **What complete means:** `complete` = all roster cores reporting. Core principle: *we can
    PROVE discharge from a partial sum; we can never DISPROVE it.* An empty roster means no
    home cores exist at all → `complete` is vacuously true.
  - **With a clock** (`homeCoreCoverage(devices, roster, nowMs)`, v1.188.1), a
    Core counts as reporting only on a fresh meter (`dpuContentFresh`): one listed online whose
    readings stopped changing holds its last pack figures, which cannot disprove a drain. The
    grid resolver's at-floor guard passes the clock; the console's quality flag does not.
- **`connectedSourceListings(devices, nowMs)`** (v1.188.1): each connected home Core once, at
  one panel listing: an online panel whose reading is fresh, else an online one, then the
  house panel, then the lower serial. A Core listed connected by two panels (one panel's
  source list stale) is read there by the energy bridge and the backup timers' bound alike.
- **`BridgeVerdicts`** (v1.188.1, `energyBridge.slotVerdicts`): the Cores the two power sensors
  count at their own reading (`own`) and each dark slot's PV where those sensors read the panel's
  PV field, checked or not checked yet (`measuredPvW`). `poolNetUpperBound` / `backupTimerGate` and
  `panelForClient` take them, so the timers and the card count each Core as Fleet PV and
  Battery Net do; `panelForClient` puts them on each connected slot as `ownReading` and
  `pvMeasuredW`.
- **`isHomePoolDpu(sn, connectedOrDevices, lastKnownRoster?)`** — v1.92.0; is this DPU wired into the backup pool right now (the SHP2 roster; while that is empty, the last-known roster where one is passed, v1.117.0; the bench-spare floor only when neither is known).
- **`homeFleetMeanSoc(devices)`** — reserve-alarm SHP2-blind fallback: mean SoC of home
  cores still reporting (spares + offline cores excluded). Used when the panel's
  `backupBatPercent` is null (a panel listed offline keeps its last figure; what the ladder
  reads beside that one: [chapter 5](05-runway-and-soc-alarms.md)), so the audible reserve ladder keeps firing on
  the right side of a real depletion. Null when no home core reports: with every Core offline in
  the cloud the ladder has the panel's percent alone, and the `reserve-alarm-blind` alert says when
  that is not read.
- **`coreFeedIsAdvisory(devices)`** (v1.230.0) — whether a Core's own connection to the cloud is a
  convenience. With a panel on the plant it is: the panel reads each slot's charge, power,
  temperature and error code itself, so that Core's offline, stale and data-gap alerts are
  advisories, on the card, neither pushed nor spoken. They stay warnings for a Core whose slot the
  panel reads as not connected, and on a plant without a panel
  ([chapter 8](08-1-alerts.md#22-alerts-emitted-id--condition--severity)).
- **`aggregateFleetFlow(devices)`** — the shared power-flow aggregate consumed by both
  `/api/ha-state` and MQTT `buildState` (previously two byte-identical loops).
  - **What it sums:** Sums `pvTotalWatts/totalInWatts/totalOutWatts/acInWatts` and per-pack net (`Σ
    outputWatts − inputWatts`) over **online, SHP2-connected** DPUs; `panelLoad` = Σ SHP2 circuit
    watts. Returns raw un-rounded sums (each caller rounds at emission).
  - **Battery-net sums**
    - There are two battery-net sums (v1.186.2). `fleetBatteryNet` is built from the polled pack
      fields and is the raw evidence the at-floor discharge guard (`gridState`
      `poolDischargingObserved`) reads. `fleetBatteryNetDisplay` prefers each pack's fresh MQTT
      `liveFlow`.
    - The Battery Net sensor and `/api/ha-state` `fleet_battery_net_watts` read it with each home
      Core counted once by what it delivers (`Recorder.bridgedFleetFlow`, [chapter 7, path
      (c)](07-1-energy-accounting.md#22-the-two-accumulation-paths)): a frozen projection listed
      online is taken out, a Core the cloud lists offline whose own data still arrives is added,
      and every dark home slot is metered at the panel.
    - The ±50 W charge/discharge timer gate (`backupTimerGate`, while every home Core reports)
      reads it alone.
  - **Panel load and partial data:** `panelLoad` sums every panel's circuits (v1.185.0). Guarded
    with `?? []` on `sources`/`packs`/`circuits` so a partial projection can't throw.

#### Two panels (v1.185.0)

A second SHP2 is supported. Its model:

- **The house panel is pinned, and the pin never moves by itself.** `resolveHousePanel(census, pin,
  singleStable)` (pure) → `pinned | missing | ambiguous | none`.
  - **The census:** `census` is the panels ON THE ACCOUNT (`SnapshotStore.accountPanels`: the
    identity census less any panel absent from `PANEL_ABSENT_LISTS` = 3 consecutive device lists —
    the device map never forgets a device).
  - **Pinned or missing:** A pin whose panel is on the account is `pinned`; off the account it is
    `missing` (no automatic re-pin: one partial list after a restart used to hand the role, and the
    pending revert, to the other panel for good).
  - **Without a pin or panel:** No pin and one panel standing alone for `FIRST_PIN_LISTS` = 2
    lists: pin it; two or more: `ambiguous`. No panel on the account (an empty census): `none`, the
    pin kept; since v1.197.1 its panel stays the house panel when it is the only panel in the
    device map (`mapped`, a one-panel plant whose panel three lists left out), so a dark one is
    never demoted to a secondary panel.
  - **What is stored and stamped:** `SnapshotStore` persists the pin and every panel's last
    connected-source roster (`house-panel.json` beside the DB in production; `HOUSE_PANEL_PATH`
    overrides; in memory elsewhere) and stamps `DeviceSnapshot.housePanel` on the house panel,
    `housePanelMissing` (the pinned serial) on every panel while it is missing, and `lastRoster` on
    each panel (carried, restored on first sight). The flags travel with the device into the
    analytics worker and the web.
- **`findShp2(devices)`** returns the flagged panel, or **undefined while that panel has no
  projection or the pin is missing** (never the other panel); with nothing flagged, the lowest
  serial (unchanged). `houseSnOf` names the house serial (flagged, else the missing pin, else the
  fallback); `secondaryPanels` lists every other panel by identity, projected or not;
  `panelRoster(panel)` is its live connected sources, else `lastRoster`. Every
  former inline `find(kind === 'shp2')` (analytics, MQTT discovery, recorder, calendar,
  publish readiness, feature snapshot, the TUI, web) now resolves through it or its web mirror
  `findHousePanel`. **`secondaryShp2s`** lists every other projected panel by serial.
- **Writes.** `multiPanelWriteBlock` refuses supervised apply writes while the pin is missing (any
  panel count) or two panels stand with none flagged; every write targets `findShp2`.
  - **Setting or moving the pin**
    - `POST /api/house-panel {sn}` (write-auth) pins a panel on the account. It refuses to MOVE an
      existing pin while the arbitrage reserve is raised, or a night-charge force-charge is in
      flight or rides a reserve that already stood (v1.200.1).
    - It also refuses while a reserve apply is unconfirmed, the force-charge ceiling is not yet
      restored, or an earlier leg's force-charge off is not confirmed (v1.189.0). It refuses as
      well while a night-charge write is in flight, a Charge Now write awaits readback, or a house
      slot is force-charging.
  - **Alert and prompt:** The `shp2-multi-panel` alert and the dashboard's `HousePanelPin` prompt
    stand while ambiguous or missing.
- **Grid verdict per pool.** `livePoolGridBackstop(devices, sn)` = the resolver over
  `panelScopedDevices` (that panel and its roster's Cores): its own gridSta, main-line flow,
  Cores' ac_in, veto, floor and discharge. Every pool alarm (house and secondary: on-screen via
  `computeAlerts(…, poolGrid)`, the SoC ladders, the runway alarms) reads its own pool's verdict
  on a multi-panel plant; with one panel it returns `liveGridBackstop`, unchanged. The plant
  verdict (`liveGridBackstop`) backstops only when every pool is backstopped.
- **Alarms per panel.** `alerts.secondaryPanelAlerts` gives each secondary panel the house panel's
  reserve pair, source and circuit faults, reserve-blind and SoC band, with ids suffixed `-<serial>`
  (`familyOf` stops at the serial, so every family rule applies).
  - **Names in the texts:** The panel's name leads the titles of the reserve pair, reserve-blind and
    the SoC band, and the detail of the source and circuit faults; no arbitrage posture (night
    charge never writes it).
  - **Other producers and ladders:** The pool-out alarm (v1.208.0) and the battery temperature alarm
    from a slot reading (v1.219.0) are raised for every panel by their own producers.
    `resolveHandoffOwner` hands `backup-soc-<pct>-<serial>` to that panel's own pair.
    `socLadders.ts` runs a SoC ladder per secondary panel (`battery-soc-alarm-<serial>.json`,
    `socAlarmMessage(t, poolName)`), and index.ts a runway alarm per panel
    (`runway-alarm-<serial>.json`, `RunwayWording { poolName, basis: 'drain' }`).
- **The secondary runway** (`panelRunway.ts`) is the pool's energy against its measured drain: the net pack flow of
  the panel's connected Cores (`panelPoolNetWatts`, null unless EVERY one reports), sampled each 2-min runway tick
  (before, and independent of, the analytics worker's report), averaged over 30 min once the window spans 10 min; a
  null reading clears the window.
  - **When it is unavailable:** The figure is unavailable on a stale panel reading and while any of those Cores is
    offline in the cloud (this pool's SoC ladder and reserve alerts stand without them). An unavailable figure is not
    fed to the alarm, which holds its state instead of re-arming.
  - **Limits of the figure:** There is no depletion under 50 W or beyond 24 h. A pool at or under its reserve reads
    at the floor whatever the drain.
- **Fallback SoC.** `housePoolFallbackSoc` = `homeFleetMeanSoc` with one panel; with more, only
  the house panel's own Cores (`panelMeanSoc` over `panelRoster`, so a house panel dark since a
  restart still reads its own) — null when no roster is known, never the union. Secondary ladders
  (every secondary panel, projected or not) fall back to their own Cores, and a secondary panel
  with no projection raises `reserve-alarm-blind-<serial>` from when it was first listed. Since
  v1.197.1 the pinned house panel with no projection raises the house's own `reserve-alarm-blind`
  the same way (`findShp2` still resolves it to nothing).
- **Plant totals.** `aggregateFleetFlow.panelLoad` sums every panel's circuits (the flows were
  already the union roster); the web flow model does the same and freezes the load if any panel
  is frozen. `publishReadiness.flow` waits until every panel in the census has a projection.
- **Muting.** `multiPanelRosterUnsound`: bench-spare / off-panel demotion is disarmed only while
  some panel in a multi-panel census lacks a projection or lists no connected source.
- **Saved grid readings.** A persisted not-OK reading is pruned only after its panel is absent from
  `PANEL_ABSENT_LISTS` consecutive panel-naming lists (one partial list is not evidence).

---

### Cloud-wedge vs. real-outage classification (`deviceLink.ts`)

#### What it does + why

The cloud's per-device `online` flag can't distinguish two very different failure modes:

- **CLOUD WEDGE** — device alive on the LAN, but its EcoFlow cloud session / MQTT pipe
  wedged (a core can sit cloud-offline >25 h with a perfectly fine LAN). Telemetry
  resumes on its own; a reflexive power-cycle just papers over the cloud-side stall.
- **REAL OUTAGE** — device genuinely gone (no power, tripped breaker, dead WiFi). *This*
  is the case a power-cycle / breaker / WiFi check actually addresses.

The reachability signal comes from **Home Assistant**, not raw ICMP (the add-on adds no
container capabilities). The operator configures one HA `ping` `binary_sensor`
(device_class connectivity) per device IP and maps SN→entity via
`ECOFLOW_DEVICE_REACHABILITY` (JSON). This feature is **purely additive diagnostics** —
it never changes whether an alarm fires, its severity, id, or spare-gating; when unset it
is fully dormant.

#### The pure classifier

```
classifyDeviceLink(cloudOnline, reachable):
  cloudOnline=true                       → 'online'        (reachability irrelevant)
  false, reachable='up'                  → 'cloud_wedge'
  false, reachable='down'                → 'real_outage'
  false, reachable='unknown'             → 'unknown'
```

- `deviceReachabilityEntities()` parses `ECOFLOW_DEVICE_REACHABILITY`; tolerant
  (malformed/empty/non-object → `{}`); only accepts well-formed entity IDs matching
  `^[a-z0-9_]+\.[a-z0-9_]+$` (defense-in-depth vs. injection).
- `interpretReachabilityState(state)` maps HA states → `up`/`down`/`unknown`
  (`on/home/connected/true/…` → up; `off/not_home/…` → down;
  `unavailable/unknown/none/''` → unknown).
- **Staleness guard:** `getDeviceReachability` decays a reading older than
  `REACHABILITY_MAX_AGE_MS` (default **150000 ≈ 5× the 30 s poll**) to `unknown` — a
  frozen HA read must never replay a stale `up`/`down` that could misclassify.
- `countCloudWedges(devices, reachableOf?)` — the value behind the
  `ecoflow_cloud_wedge_count` diagnostic sensor; 0 when unconfigured.

The broader root-cause context: "WiFi loss" is usually **not** radio — it's cloud session/MQTT wedge + DNS `EAI_AGAIN`
from router power-cycling; the fix is LAN ping per DPU, not reflexive reboots. The add-on has two remediation levers,
and neither is a reboot.

- **The operator's write:** One is the operator-triggered
  [`refreshShp2CloudPresence`](02-2-home-assistant-wiring.md#refreshshp2cloudpresence--the-documented-no-op-write)
  write, the last reserve read sent again.
- **Automatic session rebuild**
  - The other is an automatic rebuild of the add-on's own MQTT session, which runs on a sustained message-rate collapse
    of several devices, or of the smart panel alone (v1.121.0) (§2.16), and at once when the telemetry-blind alert goes
    active (§2.15, v1.166.0), in both cases only while the 24-hour budget they share allows it.
  - While that alarm stands and the cloud still answers, up to three further rebuilds are tried in 24 h (v1.230.1).

---

