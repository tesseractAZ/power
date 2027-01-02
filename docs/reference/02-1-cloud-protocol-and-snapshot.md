## 2. EcoFlow Cloud Integration & Home Assistant Wiring

This chapter describes how the ecoflow-panel add-on works with EcoFlow's cloud and with Home
Assistant. There is **no LAN protocol** (see below). The chapter covers:

- how the add-on gets telemetry out of EcoFlow's cloud;
- how it shapes that raw telemetry into typed per-product `Projection`s;
- how it tells a *cloud wedge* (a hung cloud session) from a *real outage*;
- how it decides which DPU cores are actually wired into the home (SHP2 membership);
- how it publishes everything to Home Assistant via MQTT auto-discovery + the Energy Dashboard;
- how the (deliberately tiny) write path + audit log work.

Source files covered: `server/src/ecoflow/{rest,sign,mqtt,mqttTranslate,project,commands}.ts`,
`server/src/snapshot.ts`, `server/src/deviceLink.ts`, `server/src/shp2Membership.ts`,
`server/src/mqttDiscovery.ts`, `server/src/haService.ts`, `server/src/writeLog.ts`,
and the endpoint handlers in `server/src/index.ts`.

> **A note on scope.** `deviceLink.ts` does *not* map EVSE circuits to the SHP2 (EVSE↔SHP2). It is
> the **cloud-wedge-vs-real-outage classifier**. EVSE, a car charger, has no device-link module of
> its own. A home's EVSE is handled entirely by the forecast/load engines in `analytics.ts` and by
> the generic projector. The engines use `EV_MAX_LOAD_W` (11.52 kW = 48 A × 240 V when unset) and
> `EV_CHARGER_COUNT`. Split-phase / paired circuits are an **SHP2** concept, decoded in `project.ts`
> (`Shp2PairedCircuit`). This document describes what the code actually does.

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

EcoFlow's Delta Pro Ultra (DPU) cores and the Smart Home Panel 2 (SHP2) are **cloud-only** devices
on the public IoT-Open API. There is no documented LAN-IP protocol for DPU/SHP2 telemetry. The only
local path is reverse-engineered BLE, which is unsuitable as an alarm source. So *every* live number
this add-on shows comes from EcoFlow's cloud. The add-on reaches it in two ways:

1. **REST polling:** On a fixed interval the add-on calls `GET /iot-open/sign/device/list`, then
   `GET /iot-open/sign/device/quota/all` for each online device.
2. **Cloud MQTT:** The add-on subscribes to a stream of per-device `quota`/`status` topics on
   EcoFlow's broker, and only listens. A REST call hands out the broker's URL + credentials.

Both feed one in-memory `SnapshotStore`. REST is the authoritative full snapshot. MQTT is the
low-latency delta stream of the Cores.

The SHP2's own messages are never translated (see the translation section). So every panel figure
moves with the REST poll, once a minute. While the Cores are offline in the cloud, that poll is the
only source of new readings.

The cloud is the sole source. So, from the API's `online` flag alone, a **wedged cloud session looks
identical to a dead device**. An optional *external* LAN reachability signal can tell the two apart:
HA ping sensors, named in `ECOFLOW_DEVICE_REACHABILITY` (empty as shipped).

The signal only changes the text of the offline alert, so that a power-cycle is not the reflex. No
alarm depends on it. See
[Cloud-wedge vs. real-outage](#cloud-wedge-vs-real-outage-classification-devicelinkts).

#### Inputs / outputs at the protocol boundary

| Direction | Transport | Path / topic | Payload |
|---|---|---|---|
| Read device roster | REST GET | `/iot-open/sign/device/list` | `[{ sn, productName, deviceName, online }]` |
| Read full snapshot | REST GET | `/iot-open/sign/device/quota/all?sn=…` | flat `Record<string, unknown>` (REST schema) |
| Read specific keys | REST POST | `/iot-open/sign/device/quota` `{ sn, params:{ quotas } }` | subset map. Only the `probe-specific` command-line tool reads it. The poll has no fallback to it |
| Get MQTT creds | REST GET | `/iot-open/sign/certification` | `{ certificateAccount, certificatePassword, url, port, protocol }` |
| Telemetry stream | MQTT SUB | `/open/{username}/{sn}/quota` | `{ cmdId, cmdFunc, param:{…} }` (deltas) |
| Online/offline | MQTT SUB | `/open/{username}/{sn}/status` | `{ params:{ status } }` or `{ status }` |
| **Write** command | REST PUT | `/iot-open/sign/device/quota` `{ sn, …body }` | `{ cmdCode/cmdSet, cmdId, params }` |

Every response has the same envelope (`EcoFlowResponse<T>`):
`{ code, message, data, eagleEyeTraceId?, tid? }`. `code === "0"` is success. Anything else throws
`EcoFlow API error <code>: <message> (trace <id>)`.

---

### REST layer and request signing

#### `ecoflow/rest.ts`

The file is a thin client, the `ecoflow` object. Its functions are `listDevices`, `getQuotaAll`,
`getQuotaSpecific`, `getQuotaData`, `getMqttCertification` and `sendCommand`. `getQuotaData`
(v1.82.0) calls `POST /iot-open/sign/device/quota/data`, the SHP2 historical-energy endpoint. It is
read-only despite the verb.

- **Time limit for reads:** Reads (GET/POST) are bounded by `ECOFLOW_REST_TIMEOUT_MS` = 30 s for
  headers and body (v1.179.0). So one hung read cannot hold the poll past `SHP2_READBACK_STALE_MS`,
  the age after which a panel reading is no longer trusted.
- **No such limit for writes:** Writes (PUT) keep undici's defaults. A slow write may still have
  landed, and a re-send can escalate falsely.
- **Success without data:** A read that answers code `"0"` with a null `data` throws (v1.171.1). A
  write may legitimately answer that way (v1.171.2).
- **Clock:** Every response's `Date` header feeds the clock-offset learner (§2.14).

Every call funnels through `call()`, which:

- signs via `signRequest()`,
- for GET, appends a sorted query string (`buildQuery`) that **byte-matches the
  signed string**,
- for non-GET, sends `params` as a JSON body with
  `Content-Type: application/json;charset=UTF-8`,
- parses the JSON envelope and throws on non-`"0"` `code`.

`sendCommand` is the single write primitive: `PUT /iot-open/sign/device/quota` with
`{ sn, ...body }`. The same path serves **both reads and writes**, POST for reads and PUT for
writes. Reads carry `params.quotas`, writes carry `cmdSet`/`cmdId`/`operateType`.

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

The headers returned are `{ accessKey, nonce, timestamp, sign }`. `nonce` is
`randomInt(100000, 999999)`. `timestamp` is the injected `nowMs` in ms.

`rest.ts` passes `signingNowMs()`: the local clock, corrected by the offset learned from server
`Date` headers (§2.14). `Date.now()` is only the fallback when no clock is passed.

**Security detail:** The flatten accumulator is a `Map`, not a plain object. This avoids
prototype-pollution / remote-property-injection (CodeQL `js/remote-property-injection`) from keys
that come from params, such as SNs or quota names. A hostile `"__proto__"` key now signs faithfully.
The old plain-object accumulator silently dropped it, which guaranteed a signature mismatch.

`ECOFLOW_DEBUG_SIGN=1` logs the `toSign` string, JSON-stringified to prevent log-injection.

Credentials come from `config.accessKey`/`config.secretKey`. Behind them are **lazy getters** over
`ECOFLOW_ACCESS_KEY` / `ECOFLOW_SECRET_KEY`. They throw on first *access*, not on import, so tests
and scripts that never call the API don't need the keys.

---

### MQTT telemetry: message shapes, cmdIds, and the `param`-not-`params` fix

#### `ecoflow/mqtt.ts`

Startup (`startMqtt`):

1. Fetch certification (with retry) → broker URL + username/password.
2. Build a **stable** `clientId`: `ecoflow-panel-<sha1(accessKey)[:12]>`. Stability matters because
   **EcoFlow caps unique client IDs at ~10/day per account**. A random ID per restart would exhaust
   the quota.
3. Connect with `mqtt.connect(url, { protocolVersion: 5, clean: true,
   reconnectPeriod: 5000, keepalive: 30, rejectUnauthorized: true, resubscribe: true })`.

**Retry of the certification fetch** (`getMqttCertificationWithRetry`): The add-on makes up to 5 attempts, with waits of `2s, 4s, 8s, 16s` between them. The schedule's final `30s` entry is never reached, because the fifth failure throws.

It retries only when `isTransientNetworkError()` matches: `EAI_AGAIN`, `ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT`, `timeout`, `connect timeout`, `fetch failed`. The process guard uses the same classifier to decide whether the process survives an error. So the list was deliberately narrowed. The bare `network` token was dropped because it matched strings like "neural network training failed".

#### Subscription model

EcoFlow's ACL **rejects wildcard subscribes** (`+/quota`). So the client subscribes **per-SN**, at
QoS 0: `[/open/{username}/{sn}/quota, /open/{username}/{sn}/status]`.

- **What it subscribes to:** On `connect` it subscribes to every SN currently in the store. While
  connected, it subscribes newly appearing devices whenever the store emits `change`. A `subscribed`
  `Set` coalesces bursts, and an SN is taken out of it again on a subscribe error.
- **After a reconnect:** The set is never cleared on close. So after the client's own reconnect this
  loop does nothing for every known SN. Re-subscription then rests on mqtt.js, which re-issues the
  subscriptions itself. The client pins that with `resubscribe: true` (v1.145.0) rather than
  inheriting the library default.
- **After a session rebuild:** A session rebuild starts a new client with an empty set, and
  the loop subscribes every SN again.

This API does **not** authorize the `/get_reply` request-reply topic, so **active polling of silent
devices is impossible over MQTT**. Delta 3 Plus, River 3 Plus, PowerInsight, EVSE, and Smart
Generators are app-only and simply never appear on the MQTT bus. The fleet-status line in the log
shows them as `API-online/no-MQTT`.

#### The message shape and the `param`-not-`params` fix

The **real** EcoFlow MQTT quota message (discovered via trace, 2026-05) is:

```json
{ "cmdId": <number>, "cmdFunc": <number>, "param": { … } }
```

The **`param` is singular**. REST, and some older/other firmwares, use plural `params` or wrap it
under `data`. The parser accepts *all* shapes in this order of priority:

```
param  ??  params  ??  data.param  ??  data.params
```

The `param` payload uses a **different field schema** from REST `/quota/all`, for example
`bpInfo[].bpSoc` vs. `hs_yj751_bms_slave_addr.{N}.soc`. So MQTT data is stored in a
**parallel cache** (`mqttByCmd` / `mqttFlatBySn`). It is merged into the REST-schema raw cache only
when a translator exists. Only the DPU has one (see next section).

`status` messages set device online/offline via `store.setDeviceOnline(sn, status === 1)`.

#### DPU cmdId map (as reverse-engineered)

| cmdId | Meaning |
|---|---|
| 1 | appshow snapshot (top-level summary) |
| 2 | backend snapshot (PCS / MPPT / AC-out detail) |
| 4 | `bpInfo[]` per-pack incremental (`bp*` schema) |
| 21 | single field `powGetPvH` (alias for `inHvMpptPwr`) |
| 28 | per-pack BMS detail (identified by `packSn` lookup) |

**Trace env knobs:**

- `ECOFLOW_TRACE_SN` logs one SN's topics+payloads.
- `ECOFLOW_TRACE_FILE` appends that SN's full messages to a file. It does nothing unless `ECOFLOW_TRACE_SN` is also set.
- `ECOFLOW_TRACE_TOPICS=1` prints each unique topic shape once.

**Log-storm coalescing:** Reconnect, close and error lines are coalesced (`makeLogCoalescer`), so
that a DNS brownout with a tight reconnect loop does not spam the log. One logged incident produced
514 duplicate lines / 66 min. The first of each distinct line is kept, and `connect` flushes the
suppressed tail, so the recovery reads cleanly. Errors coalesce at **warn** level so a `level>=40`
scan surfaces them. Reconnect and close stay at info.

---

### MQTT→REST translation (`ecoflow/mqttTranslate.ts`)

`translateDpuMqtt(cmdId, param, currentRaw)` maps a DPU MQTT `param` onto REST-schema
keys so it can merge into the same `rawBySn` map the projectors read:

- **cmdId 1** → prefix every key with `hs_yj751_pd_appshow_addr.`
- **cmdId 2** → prefix with `hs_yj751_pd_backend_addr.`
- **cmdId 21** → `{ 'hs_yj751_pd_appshow_addr.inHvMpptPwr': powGetPvH }`
- **cmdId 28** → look up the slot (`1..5`) whose
  `hs_yj751_bms_slave_addr.{i}.packSn === param.packSn`, then prefix into that slot.
- **cmdId 4** → for each `bpInfo[]` element, keyed by `bpNo`, emit
  `hs_yj751_bms_slave_addr.{bpNo}.{soc,temp,remainTime,errCode,inputWatts,outputWatts}`.

**Sign convention for `bpPwr` (validated live, v0.15.12):** NEGATIVE `bpPwr` = discharging (out),
positive = charging (in). It is translated to REST's two-field shape:

```
bpPwr <= 0 : outputWatts = |bpPwr| (abs, so −0 → 0), inputWatts = 0
bpPwr  > 0 : inputWatts  =  bpPwr,                    outputWatts = 0
```

The original mapping was inverted, because it was inferred from a charging-only trace. Then
`fleet_battery_net_watts` flapped sign against the cmdId-28/REST writes and violated power
conservation by ~4 kW. The fix stops both.

**Only DPUs are translated.** `mqtt.ts` calls `translateDpuMqtt` only when
`isDpuProduct(productName)` holds (`topology.ts`: the name, in lower case, includes
`delta pro ultra`). For everything else `translatedRest` is `null`. Crucially, that includes the
SHP2. This has a safety consequence: see the freshness clock below.

---

### The `SnapshotStore` (`snapshot.ts`)

`SnapshotStore extends EventEmitter` is the single in-memory hub. Key state:

| Field | Purpose |
|---|---|
| `snap: FleetSnapshot` | `{ generatedAt, devices: Record<sn, DeviceSnapshot>, alerts?, alertsComplete? }`, mutated in place (stable ref). The client copy (`snapshotForClient`) adds `grid`, `off_grid`, `housePanel`, `maintenance` (v1.197.0) and `criticals` (v1.230.0). `criticals` holds the critical alarms that stand, each with its acknowledgement |
| `rawBySn` | REST-schema raw quota per SN (mutated in place on merge) |
| `mqttByCmd` | per-SN `Map<cmdId, param>` (for `/api/debug/raw`) |
| `poolDiagBySn`, `poolOutBySn`, `poolOutLastBySn`, `poolDiagSigBySn`, `poolOutCardBySn` (v1.208.0) | Side maps beside `rawBySn`, never on the projection. In the order of their names they hold, per panel: what `poolDiagFromRaw` read from its newest REST body, the pool-out tracker's state, and its verdicts on that body. Then the last value logged for each field of the change log, and the alert id and the panel name a standing alarm was raised under |
| `mqttFlatBySn` | flat union of all MQTT fields seen per SN |
| `lastSourceBySn` | `'rest' \| 'mqtt'` |
| `lastMqttAtBySn`, `mqttMsgCountBySn` | per-SN MQTT liveness |
| `lastDeviceListAttemptAt` / `…SuccessAt` | tells "cloud session stale" from "device genuinely offline" |
| `frameSeq` | monotonic counter, bumped on every `change` emit. With it the WS layer serializes the 50–150 KB body of the snapshot frame **once** per emit and reuses it across clients |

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

`lastUpdated` is the time (ms epoch) of the last evidence of life. That is a REST quota or a
translated MQTT delta. Deliberately (v1.142.0) it is also a bare `/status` online/offline flip, so a
6 s flip cannot raise a self-clearing stale alert.

Control readbacks, which confirm a write, must not key on `lastUpdated`. They read `lastQuotaAtMs`
(see *Three clocks* below). The `Telemetry stale` alarm does key on `lastUpdated`
(`STALE_MS = 3 min` in `alerts.ts`), so several guards protect it:

- **A failed REST poll does NOT bump `lastUpdated`** (v0.97.0). `setDeviceError` records
  `lastErrorAt` separately. Otherwise a recurring REST error would reset the clock every ~60 s and
  defeat the stale safety-net forever. The device would still be listed online, with its projection
  frozen.
- **An untranslatable MQTT message does NOT bump `lastUpdated`** (v1.3.0). The SHP2 is never
  translated, and its healthy stream brings ~30 msg/min. That stream would otherwise reset the
  freshness clock perpetually, and mask a frozen SHP2 projection if the REST poll began failing.
  Untranslatable messages still update `lastMqttAt`/`source` and emit a `change`, so the WS/UI see
  the new liveness. The stale clock is untouched.

#### Data ingest paths

- `setDeviceList(devices)` updates the roster + `online` and resolves the display name.
  - **Order of names:** An alias comes first. The `DEVICE_ALIASES` option is merged over
    `device-aliases.json` beside the database, and that over the image's own file. A layer that
    cannot be read is skipped. If it is the option or the data file, that raises a repair issue.
    Without an alias, `resolveDeviceName` takes the cloud name, unless it is blank or equals the SN.
    Then comes productName, then the SN.
  - **Same fallback names:** Two devices can be left on the same fallback name. They are told apart
    by their panel slot, else by the serial's last four characters (`disambiguateFallbackNames`). A
    fallback-named Core carries `nameFallback`, so `coreNumber()` numbers it by its slot.
  - **Sanitizing and logging:** `sanitizeDisplayName` limits the name to 48 chars and strips
    ESC/control bytes. Online↔offline transitions are logged.
- `setDeviceQuota(sn, raw, source)` replaces the whole raw map with a REST answer. It re-projects
  via `projectByProduct`, applies the grace-holds + onset trackers, and bumps `lastUpdated`.
- `mergeDeviceQuota(sn, partial, source)` merges a delta **in place** and re-projects. It uses
  `Object.assign`, which avoids re-allocating the large pack/cell arrays on every ~1 Hz MQTT delta.
  Its documented **immutability contract**: no consumer may retain the raw map across merges.
- `setMqttMessage(sn, cmdId, param, translatedRest?)` stores the raw MQTT message. If a translation
  exists, it goes through `mergeDeviceQuota`, which handles the emit. Otherwise the function emits
  without touching `lastUpdated`.

#### Poll loop (`startPollLoop`)

`refreshAll()` = `markDeviceListAttempt()` → `listDevices()` → `setDeviceList()` → `getQuotaAll()`
for each **online** device. The devices are asked in parallel, and `setDeviceError` captures each
device's error.

- **Poll log lines**
  - Routine poll success is reported as a PERIODIC DISTRIBUTION: p50/p95/max per POLL_SUMMARY_EVERY
    polls (v1.148.0). It is logged only while `LOG_LEVEL` is `debug` or `trace` (the default is
    `info`).
  - Before that it was a line per poll, and became 32.5% of all log bytes on the reference plant.
    Demoting the line would buy nothing there: `LOG_LEVEL=debug` is the standing setting, and the
    log ring captures stdout at every level.
  - Only **recovery** (failure→ok) and **slow** (`>= SLOW_POLL_MS = 5000`) polls stay at INFO. A
    failed poll logs at **warn**.
- **Fleet-status line:** Every 10 min a **fleet-status** line reports each device by name as
  `ON/<count>msg/<age>s`, `OFF` or `API-online/no-MQTT`. The full line goes out at INFO on a state
  change, on the first dump and as an hourly anchor (`STATUS_ANCHOR_MS`). Otherwise a compact DEBUG
  line lists only the MQTT-reporting devices, plus a count of the rest (v1.187.10; see *Log
  forensics* below).

**v1.187.10: failures are logged as changes, and causes once per episode.**

- **Warnings:** `pollFailureLines` logs the poll's set of failures as a change against the previous
  poll. **Warn** names only the devices newly failing outside the standing product-class 1006 set
  (see below). Each comes with its error class (`quotaErrorCode`: `1020`, `HTTP 502`, `timeout`, …).
  The panel on the alarm path is marked, and is never treated as standing, whatever its code.
- **Info lines:** Four things are logged at **info**:
  - devices newly failing with 1006 (the standing accessory set, at every boot);
  - devices that answered again (`recovered`);
  - devices no longer asked because they are listed offline, which is not a recovery;
  - the daily heartbeat.
- **Cause of each failure**
  - Each device's cause is logged once per failure **episode and code**. A recovery line follows
    when its quota fetch succeeds again. Only 1006 says "serves from device/list presence only". An
    alarm-path panel's cause is logged at warn.
  - Before v1.187.10 the cause was logged once per process and serial, with the 1006 wording for
    every code. So a one-poll 1020 rate limit read as permanent, and a device failing again later
    left no cause in the journal.

##### Attempted vs failed — the three-state rule (v1.138.0)

`refreshAll()` returns `{ attemptedSns, failedSns }`, **not** a bare failure list. `attemptedSns` is
the set filtered by `online === 1`: the devices this poll actually asked. `failedSns` is always a
subset of it.

The distinction matters. A device can be absent from `failedSns` for three causes, and only one of
them is success:

| Cause | Meaning |
|---|---|
| the fetch resolved | a real recovery |
| the device was `online: 0`, so never fetched | **unevaluable** |
| it fell out of `/device/list` entirely | **unevaluable** |

Two detectors previously read absence as success. One of them still exists, as a pure exported
function that takes `attemptedSns` explicitly: `pollHealthVerdict` (S1). It separates two cases of
an alarm-path SHP2:

- the panel was asked and failed (`shp2-fetch-failed`);
- it was never asked, because the list showed it offline (`shp2-not-polled`).

So a cloud-offline panel no longer counts as a healthy poll for the telemetry-blind detector. The
full verdict set and the harness `scripts/mutate-poll-health-attribution.mjs` are under *The
evidence doctrine* below. The other detector was deleted:

**`longFailureRecoveries(...)` was REMOVED in v1.139.0.** It announced the moment a 1006-blocked
accessory started answering, the "EcoFlow enablement doorbell".

- **Its false premise:** **API error 1006 is a product-class limit, not a grantable account
  permission** (settled 2026-09-08). EcoFlow is not expected to extend API coverage to these device
  classes. So the condition it watched for cannot occur, and every firing it could produce was
  necessarily false. It did fire: it pushed "EcoFlow data restored" to the operator's phone 302 ms
  after the device went OFFLINE.
- **Why it stays deleted:** On a life-safety system, a detector that can only fire falsely is worse
  than none. It teaches the operator to discount the push. A source pin in
  `pollHealthAttribution.test.ts` keeps it deleted.

##### The web membership mirror is CHECKED, not promised (v1.146.0)

`web/src/shp2Membership.ts` is a hand-maintained literal copy of the server module. That is a
deliberate choice, because the React UI and the Lit HACS cards have different module graphs. Since
v0.9.75 its header has demanded that both files change in lock-step.

**That demand failed three times.** When this was found, the copy was three server revisions behind.
It still used a single `find`, while the server had unioned across every panel since v1.129.0. So
with a second SHP2 present, every DPU wired to it fell out of the connected set. It was dropped from
`EnergyFlow`'s fleet totals and from `ThermalPanel`.

A comment is not a mechanism, so a test now compares the two. Both files export pure functions, and
the web module's only import is `import type`, which is erased at runtime. So
`server/test/webServerMembershipParity.test.ts` imports **both real implementations** and runs them
side by side over shared fixtures. Drift now fails the build.

The suite also pins the VALUE, not just the agreement. A parity test alone would pass if both sides
were broken identically.

**When editing either file, edit both.** The parity test will tell you if you did
not.

##### A ratio needs the same population on both sides (v1.146.0)

Two fleet roll-ups filtered numerator and denominator **independently**. A pack that reported its
design capacity but not its current one landed in the denominator alone. So the UI rendered
degradation that did not exist:

- `ThermalPanel.tsx` — `if (fullCapMah != null) fullMah += …` beside
  `if (designCapMah != null) designMah += …`
- `DegradationCard.tsx` — `sumDefined` over the unfiltered pack list, twice

Both now count a pack only if it reports both values. The server's per-pack degradation already did
so. Only the roll-ups did not.

##### Log forensics — the ring IS the incident window (v1.145.0)

The add-on log ring reached roughly **53 hours** when it was measured (v1.145.0), before the cuts in
the table below. Every byte that restates an unchanged state shortens the history available during
an incident. That is not hypothetical: an SHP2 question in this project could not be settled,
because the window had already rolled past it.

| line | was | now |
|---|---|---|
| `fleet-status` 10-min dump | 314 lines / 53 h carrying **one distinct body** | INFO on state **change** + one hourly anchor (full line). Since **v1.187.10** an unchanged tick emits a **compact** line. It has only the devices on MQTT (counter and age), plus a count for the OFF / API-online/no-MQTT entries. v1.145.0 only demoted the unchanged line to DEBUG. That saves nothing at the standing `LOG_LEVEL=debug`: those lines were 44.7 % of the reviewed journal's bytes |
| `recorder: N samples over M min` | a line a minute, *gated* as debug but *emitted* at info. On a real debug channel since v1.143.0 | one debug line for every 30 one-minute windows: the mean per minute, the peak burst and the minutes with activity (v1.150.0) |
| `solar-model: fitted on N/M` | 109 lines, 54 exact consecutive repeats | emitted on change |
| `poll: N device fetch failure(s) persisting` | hourly | daily — it reports a permanent, settled limit |
| `weather: periodic GHI persistence (264 hours)` | on every 45-min tick, byte-identical, whether or not anything was written: 54 lines / 40.8 h, 35 of them on ticks that wrote nothing | **v1.187.10** removed it. The recorder logs every real write. The tick logs "nothing new to store" at most every 6 h. It logs "no forecast available" / "available again" on the transitions (`createGhiTickLogger`) |
| `device-list: … first sight` | the raw cloud name. A device listed under its serial printed it twice, and a leading space was kept | **v1.187.10** the resolved, sanitized name the store keeps |
| `audioRenderer: terminator pre-warm` | two byte-identical summaries (one per language) | **v1.187.10** names its language (`(es)`, `(en)`) |
| Fastify `FSTDEP023` deprecation | one non-JSON warning per boot (`disableRequestLogging` top-level option, removed in fastify@6) | **v1.187.10** request logging is turned off through `logController: new LogController({ disableRequestLogging: true })` (`panelFastifyOptions`, logHooks.ts) |

The signature that `statusDumpLevel` compares deliberately **excludes** the per-device message
counters and the device-list age. Those move every tick. If they were included, every dump would be
a "change", and the every-tick behaviour would silently return while still looking correct. There is
a mutant (a deliberately broken copy of the code that a test must catch) for exactly that.

> **Parsing the log:** 216 of ~4,900 lines are non-JSON: s6/bashio container banners and Node's
> `ExperimentalWarning` for `node:sqlite`. Guard every aggregation with `startswith('{')`. The
> warnings are deliberately **not** suppressed. `--no-warnings=ExperimentalWarning` would hide every
> future experimental-API warning to save under 1% of lines.

**A device that disappears from `/device/list`** leaves one log line naming it, once per
disappearance. It is deliberately *only* a log line. Marking an absent device offline would turn a
cloud-side list glitch into a device alarm, which is the wrong direction here. The device's `online`
value stays frozen, and the log says so.

A smart panel absent from `PANEL_ABSENT_LISTS` (3) lists in a row does leave the account's census.
If another panel is still listed, a pinned house panel then reads `missing` and supervised writes
wait (*Two panels* below).

##### Absence on the render surface (v1.145.0)

The same doctrine as the evidence gates above applies one layer out. A screen that paints an unknown
value **green** makes a claim the data does not support, on the layer a human actually reads. These
places did so, or overclaimed in a similar way:

- `gen.ts`: Every fault term is `x != null && <test>`. So a pack that reported **nothing** scored
  false on all of them and rendered `NORMAL`. It now renders `NO DATA` in grey.
- `pv.ts`: `(code ?? 0) === 0` collapsed *no error* and *no reading* into one green `OK`. Absence
  now gets the grey that the benign-idle case already used.
- `bus.ts`: `deviceQuality` was computed and never rendered. That left BUS the only Plant screen
  with no staleness indication. Its liveness tick reads `snap.generatedAt`, which advances whether
  or not the SHP2 answered.
- `EnergyFlow.tsx`: `(soc ?? 0)` averaged a silent DPU in as a 0% pack. Of five Cores, four at 80%
  and one silent read as 64%, a number no pack holds.
- `ThermalPanel.tsx`: A `—` tile was painted `text-ok`.
- `AlertsPanel.tsx`: "every pack is tracking its siblings" was computed from online DPUs only. So it
  overclaimed whenever one was dark.

##### Cloud shadows and the sticky clocks (v1.142.0 / v1.143.0)

There is a fourth reading of the same family, and no gate keyed on the fetch can see it: **the call
succeeds and the CONTENT is replayed.** A body is the content of one such answer. A replayed body is
called a cloud shadow.

| state | closed by | keyed on |
|---|---|---|
| asked and **failed** | v1.86.0 | the fetch |
| **never asked** | v1.138.0 | the fetch |
| asked, answered 200 OK, **stale body** | v1.142.0 | the **content** |

`shp2ContentWitness` makes a fingerprint of each body, the witness: the twelve per-circuit watts
plus the whole-panel scalars.

- **What counts as stale:** The full vector is needed, because `grid_power_home` alone legitimately
  holds 0 W for 12.5+ hours on a sunny day. Over 1,558 sampled minutes the full twelve-channel
  vector never held identical for even one minute. Staleness requires **both** a repeat count and an
  elapsed duration. An unmeasurable poll resets the count rather than adding to it.
- **Release of the latch:** A stale panel is latched: it stays marked as replayed until a release
  condition is met (v1.154.0). It must show `SHP2_SHADOW_CLEAR_DISTINCT` (2) distinct new witnesses
  before it reads live again (`advanceShadowLatch`).
  - One refreshed body that the cloud then replays therefore stays one latch, with its original
    onset.
  - If the frozen body reappears, the count starts over.
  - A body with nothing to compare (no circuit watts) releases the latch at once.
- **What the recorder writes**
  - The recorder does not wait for the release (v1.188.1). `contentNewAtMs` stamps the arrival of a
    body that was not seen since the content froze (`advanceBodySeen`), nor served before
    (v1.225.0). The freshness gate writes that body as a reading (`latchedBodyNew`), while the alarm
    path still reads the latch.
  - The memory of bodies seen starts from the witness that the previous process saved (v1.220.3). So
    if the body from before a restart is replayed, it is not stamped as new.
- **Who sees a shadowed panel:** `computeHomeGridWatts` and `computeShp2GridConnected` treat a
  shadowed panel exactly as they have treated an offline one since v0.88.0.
  `sensor.power_shp2_payload_frozen` (unique_id `ecoflow_shp2_content_frozen_s`) publishes the held
  duration.

A cloud can also go back and forth between old bodies. The latch compares each body only with the
one before it, so two hour-old bodies served in turn never set it. Each was shown as it came: its
reserve, its grid word (what it says of the grid) and its watts stood beside the pool percent of a
newer one.

Since v1.225.0 the store tells which of the panel's uploads an answer is. Nothing of an older one is
shown.

Every answer carries the panel's own mark of that upload (`shp2UploadMark`). It has two parts:

- a count that goes up by one with each upload (`pd303_mc.uploadMark.index`);
- the panel's clock at that moment, in unix seconds (`pd303_mc.uploadMark.time`).

A body's key is the mark and a digest of all the body says (`shp2BodyKey`). The digest is needed
because the cloud puts an answer together from more than one message, and part of it can move under
one mark. `advanceBodies` keeps the bodies of the last 64 answers (`SHP2_BODIES_KEPT`). It says of
each answer what it is:

| an answer is | when | and is |
|---|---|---|
| **new** | it is none of the others | shown, a reading of now |
| the newest **again** | no other has come since it first did, and that was five minutes ago at the most | shown, as old as its first arrival |
| **older** | another has come since, or its count and its clock both say that the panel sent it before the newest one | not shown |
| **late** | it came more than five minutes (`SHP2_LATE_MS`) after the panel sent it, for the first time or again, and nothing newer is known | shown, as old as it is, and no reading of now |

An older or a late answer need not have been served before.

- **Uploads no poll has seen:** The panel uploads every two seconds or so and is asked once a
  minute. So when the panel falls silent, the upload the cloud is left with is mostly one that no
  poll has seen.
- **On the reference plant:** In 170 days of records the panel was silent for more than twelve
  minutes 18 times. Each time the first answer after the silence was ONE old state: a copy of the
  last polled one, or an upload from before the return. In one case it said 29 % where the next
  answer said 26. The old state stood for up to 13 minutes.
- **The newest one repeated:** If the newest body is served over and over WITHOUT a break, it has
  set the replay latch before it is five minutes old. It stays with that latch and is not counted as
  late. The SoC ladder, the stepped low-battery alarm, goes on by its percent until that is ten
  minutes old, as before.

How late an answer is, is measured between two clocks that need not agree: the host's and the
panel's.

- **Distance between the clocks:** An answer can only come after it was sent. So the one that came
  with the least delay tells best how far apart the clocks are. `clockMs` holds that distance and is
  handed on from body to body. Each body adds up to a second, for clocks that drift.
- **After a clock is set**
  - Either clock can also be SET. Everything after that looks as late as the step was long.
  - An answer is not late if the clocks were apart before and agree now.
  - An answer is not late either if it is the fifth in a row of a panel that goes on
    (`panelGoesOn`). Each of the five must have been sent after the one before it, and yet before
    that one came. The last must be no less late than the first.
  - An answer that was on time counts among the five if it was less than a minute less late than the
    last one. After a step of almost five minutes, some answers are over the bound and some under
    it.
- **A panel that starts anew:** An answer in that row can be not late, and older by its count and
  its clock alone. Of it `panelGoesOn` asks only that it was not sent before the answer that came
  just before it. That is a panel that starts anew after a blackout with its clock behind, on a host
  whose clock is behind too.
- **Old answers from the store:** Old answers out of the cloud's store do not come in such an order.
  An outage may let go for a moment several times. What it leaves behind each time was sent after
  the time before.
- **Restarted or standing clocks:** The count begins anew when the panel does. That is why neither
  the count nor the clock alone says "before". If the clock in the mark stands still, an answer is
  as late as the last new one is old.

An answer without a mark cannot be told from another. It is taken as it comes, and so is an older
one served again. In v1.221.0 to v1.223.0 an older one of the last hour was known by its figures.
The log says once for each panel in a process that an older answer cannot be told from a new one.

The log also says so, in words of its own, if the time in the mark stands still (`markStandsStill`).
Then an older answer is known only while the count in its mark tells it from the newest.

`gridWordAtMs` (v1.226.0) is the time at which the panel sent the grid word on show, on the host's
clock.

- **Word and mark**
  - The grid word is in the message with the mark (`pd303_mc`). The pool and the watts are in
    others. An answer in which only those move is a new one, but its grid word is as old as the
    mark.
  - `gridWordAfter` is asked of each newest marked answer. It keeps the answer's word, its mark and
    the time of the first answer that came with that mark. The memory of answers alone loses that
    time if the same figures come once more under one mark.
- **Answers without mark or word:** This concerns an answer without a mark, and an older one that is
  on show. Either has that time only if it says the same of the grid as the newest marked one.
  Otherwise it has none. An answer that leaves the word out leaves the time as it is (v1.228.0),
  because the last word stands on in `lastGridReading`.
- **After a restart:** A "no grid" is as old as the newest message on file, if that one says it.
  Otherwise it is as old as the first one of its outage (`grid-reading.json`).
- **How often the message comes:** The message does not come with every answer. In the night of
  2026-12-28 the grid was there and a new answer came every minute. The message came for some
  minutes and then stood still for 19, 19 and 37 minutes. For more than half of the time the word
  was over five minutes old.
- **Readers:** `gridWordAtMs` has two readers, `okUndisputed` and `goneNow`
  ([chapter 5](05-runway-and-soc-alarms.md)).
- **Known limits**
  - A host clock set forward by 220 to 300 s makes the word pass its five minutes between two polls.
    That lasts until the distance of the clocks is known again. The known distance moves by a second
    with each answer.
  - A cloud can be behind by a constant time of more than five minutes. `panelGoesOn` takes such a
    delay for a clock that was set, from the fifth answer on.

From the first older or late body to the next new one, these rules hold:

- **Age of what is shown:** `shownBodySinceMs` is the first arrival of the body on show. For a late
  one it is the time it was sent. `shp2ReadbackFresh` refuses the body once that is more than five
  minutes ago. Then its grid import no longer counts as the grid being there, and a control readback
  waits. The night charge plan (`nightPlanPanelVerdict`), the panel card and the dashboard's header
  are told that age.
- **Older bodies confirm no write:** What an older body says of a setting is never the confirmation
  of a write. Before this rule, a body of the evening was served for some minutes after the night
  charge had ended. It was taken for the word that the panel's own charge ceiling was back, and the
  ceiling stayed at 80 %. In the same way a restore of the reserve that had been lost read as done.
- **Nor do answers from before the write:** An answer can be a reading of now and still have been
  sent by the panel before the write. It does not confirm that write either (`settingsReadAtMs`,
  `readBeforeWrite`).
  - **A refused switch-off:** In one case the grid was lost just after the night's switch-on. The
    answer from before it still showed the slots off, the reserve low and the charge ceiling at 100.
    So a switch-off the cloud had refused counted as verified, and the slots charged past the close.
  - **How long times are compared:** The two times are compared for ten minutes after the write. An
    answer from before it may come five minutes after it was sent (`SHP2_LATE_MS`) and is a reading
    of now for five more.
  - **An answer served twice:** An answer served a second time within five minutes of its first
    arrival is a reading for five minutes after that. If nothing newer has come, it confirms the
    write once the ten minutes are over.
  - **The charge ceiling:** An answer of the first three minutes after the night lowered the ceiling
    does not count as the ceiling being back (`FORCE_CHARGE_CEILING_UNDER_WAY_MS`). The order may
    still be under way.
  - **Orders to put the ceiling back:** The first of the two orders goes out six minutes after the
    lowering at the earliest (`FORCE_CHARGE_CEILING_VERIFY_AFTER_MS`). The write path refuses a
    second order for five minutes, and a refused one counts as one of the two. After these two it is
    sent again every quarter of an hour, for up to a day, while the panel still shows the night's
    own limit (v1.228.0).
  - **Switch-off after an ON order**
    - An answer of the first six minutes after an order to switch the slots on does not verify the
      switch-off either (`FORCE_CHARGE_ON_UNDER_WAY_MS`). Such an order is the ON, and its re-issues
      until the switch-on is verified. On a line night (the outage line, reserve plus cushion, is
      above 49 %) it is also the re-ON, whenever it is sent.
    - A slot that takes the order reads ON a minute or two after it. Before this rule, the cloud
      could refuse a switch-off in between. It counted as verified on an answer that did not show
      the slots on yet.
- **Grid word:** The grid word of an older body is no reading of the grid. That of a late body is as
  old as the body (`lastGridReading`).
- **New content:** An older body, a late one and the newest one served again are not new content for
  the recorder.
- **Settings drift:** The settings-drift watchdog (configuration chapter, 12b) reads the settings of
  the body on show (`getSettingsRaw`). It reads none while that body is itself an older one.
- **Counting as replayed:** After `SHP2_SHADOW_MIN_MS` (4 min) the panel counts as replayed, and the log says so. That is as long as it takes for one body served over and over to be a replay. `contentStaleSinceMs` counts from the first of the older or late bodies. A panel that already counted as replayed when this began stays so until a new body comes.
- **Clock of a slot's error code** (`trackShp2SrcErrOnsets`)
  - The clock runs on while each of the older bodies carries a code for that slot. It stands still
    from the first that carries none to the next new body.
  - The newest body stays on show and says nothing of now. So the code of one single body does not
    become a fault that stood for three minutes.
  - An alarm whose code has stood the three minutes stays, and the next body with the code counts
    on.
- **Alerts:** An older body is no evidence that an alert has ended (`deviceEvidencePositive`,
  [chapter 8.2](08-2-alert-monitor.md)).
- **Telemetry-blind clock:** Once the panel counts as replayed, this clock (`panelContentSinceMs`)
  goes by the replay. Before that each older body is an answered poll, so one failed quota among
  them is one failed poll.

An older body is shown in two cases. `bodyOlder` is then set, as it is over a late one.

- **Likelier pool figures:** If the grace hold (below) takes the older body's pool figures as the
  likelier ones, the body is shown as it came.
- **After a restart of the add-on** there is nothing else to show, so the older body is shown. It
  gives way to one less old. Its pool reads unknown until the panel's next new body, because what it
  says of the pool is known to be out of date.

A body is judged by its own figures, before the grace hold puts another percent in the place of its
own (`takePanelBody`). The pool-out tracker reads the same witness.

Before v1.225.0 the witness held the percent ON SHOW, and one body became two. Once the hold over
the frozen body had run out, that body counted as new and released the latch.

**Three clocks, three meanings — do not collapse them:**

| field | advanced by | used for |
|---|---|---|
| `lastUpdated` | any evidence of life, incl. a bare `/status` flip | the 3-min *Telemetry stale* alarm |
| `lastQuotaAtMs` | a real quota write only | **control readbacks** |
| `lastErrorAt` | a poll failure only | so an error cannot reset the staleness clock |

`setDeviceOnline` deliberately bumps `lastUpdated`, because a 6 s flip must not raise a
self-clearing stale alert. It deliberately does **not** bump `lastQuotaAtMs`, because it never
touches the projection. A status flip that passes for fresh data is the third path into the defect
that v0.97.0 and v1.3.0 each fixed elsewhere.

Beside them, three clocks record **content** rather than arrival.

- **When content lands:** `lastTelemetryAtMs` moves when telemetry content lands, and at nothing
  else. That is `setDeviceQuota` or `mergeDeviceQuota`, from REST or translated MQTT. The
  dashboard's header age reads it, and so does the recorder's freshness gate (architecture chapter,
  4.3).
- **When content changes**
  - A REST 200 replaying a cached body still moves it, so two more clocks sit under it. The first is
    `contentChangedAtMs`, which moves when a Core's content witness changes. Its readers are the
    grid resolver's Core-import gate, `dpuContentFresh` and the recorder's gate for a Core.
  - The second is `contentNewAtMs`, for the SHP2. It marks a body that was not seen since the
    content froze (`advanceBodySeen`), nor served before. With it the recorder writes the first new
    body while the alarm path still holds the shadow latch.
  - `setDeviceList` carries all three clocks across its rebuild of each device.

Two more clocks serve the SoC ladders, the alarms that speak at falling pool percents (v1.221.0;
[chapter 5](05-runway-and-soc-alarms.md), *SHP2-blind failover*).

- **Pool percent and its stamp**
  - `poolRead {pct, atMs}`, on a panel, is a pool percent and the time that goes with it. The
    percent is the one the projection showed at the panel's last REST body that met two conditions:
    it was not a repeat, and the store took its own pool figure. `atMs` is the arrival of that body.
  - The store may first show a body's own percent on a repeat of that body. That happens when it
    held its last-good figure over the body at its arrival, and the hold ran out ten minutes later.
  - The stamp is then still the body's arrival, which is kept apart in `poolBodies`. That map holds
    the bodies of a panel's last hour of answers, each with its first arrival (`advanceBodies`).
  - So an old body served again after another one, or two old ones served in turn, have not arrived
    anew. A late one is stamped with the time it was sent.
- **What ends the blind alarm:** A standing "Reserve alarm blind" also ends on this clock (v1.223.0,
  `standingReserveBlindSince`). The words "All clear" and the onset on file go by it too.
- **Before v1.225.0:** A body was told by what it says. A panel with few loads has only a handful of
  values to send. By that rule its own readings were old ones, hour after hour. So a pool that was
  read every minute counted as unread. Extra rules had to tell such a panel from a cloud that
  repeats itself.
- **Host clock set back:** If the HOST clock is set back while the alarm stands, its onset goes back
  by the same step. So its age and its level stay. A reading is then told by the panel's own marks
  (`standingPoolRead`). It must be one that was not there at the last evaluation, not one that
  merely lies ahead of the clock.
- **An older body on show:** `bodyOlder` is set while the body on show is a late one, or one that a
  newer one has followed. What it says of the grid is what the panel saw then (chapter 5,
  `oldWord`).
- **The MQTT stream**
  - `stream {lastAtMs, soc?, odd?}` is the device's own MQTT stream as this process has heard it
    (`coreStream.ts`). It holds the newest message of the present unbroken run. A new run begins
    after a silence of more than `SHP2_READBACK_STALE_MS`, or with a message stamped before the one
    before it. Nothing is carried over into it.
  - For a Core the stream also holds `soc`: the unit percent that a message of this run last carried
    and that something bore out. Beside it stands `odd`: the percent of its newest percent message,
    if nothing has borne it out yet.
  - A message that translates to nothing still counts as the stream being heard (`noteStream`).
- **REST bodies beside the stream**
  - A REST body bears out an `odd` percent if the two agree within a point. A REST body can instead
    show the percent last taken. Unless it is the previous body served again, it then marks the odd
    one `denied` (`streamAfterBody`, `dpuBodyIsNew`).
  - The Core's last body is remembered on its own. The stream's messages move the projection between
    two polls, and an old body moves it back. A REST body neither begins a run nor keeps one alive.
- **In memory and on file:** All of these are in memory, and `setDeviceList` carries them. The
  memory of bodies that `poolRead` goes by is on file since v1.225.0 (*The onset across a restart*
  below).
- **Power of each pack:** Each pack of a Core also carries the power that its stream itself last
  sent, at any age: `streamInputW` (v1.187.0) and `streamOutputW` (v1.221.0). Each has its time. The
  resolver's test for a measured drain reads the pair (chapter 5, *Signals combined*).

> ★ `setDeviceList` rebuilds every device object from an explicit literal on each 60 s poll. It
> silently drops any field not named there, so every sticky clock must be listed in it.
> `lastErrorAt` was lost that way from v0.97.0 until v1.143.0. Such a loss is usually masked,
> because the next `setDeviceQuota` re-derives most of the fields microseconds later. It is **not**
> masked when the quota fetch then fails, which is exactly when a frozen projection matters. There
> is a mutant per field.

##### Push dwells are a per-family table (v1.143.0)

`pushDebounceMsFor` holds the exceptions to the usual wait before a push. A family of alerts that
repairs itself within a known window should not page inside it. The alert still appears on screen
immediately. Only the push waits.

`msg-rate-floor-` waits 20 minutes, which is `sessionSelfHeal`'s own starvation trigger. The reason
is a measurement over one 52.5 h window. There 42 of 50 pushes were that family, with a 9-minute
median duration. v0.38.0 set the precedent for the load-anomaly family, at 72% of pushes.

The prefix must stay **exact**. If a 20-minute wait leaked onto a neighbouring family, it would
delay a real page, a worse defect than the one it fixes. A boundary test and a mutant pin it.

##### The evidence doctrine (v1.140.0)

Four detectors took a missing entry in a filtered list as proof of success. They now follow the rule
that the falling edge of an alert already states as `fallingEdgeFrozenByEvidence`: **a thing that
was never observed cannot be judged, and it does not count as recovered.**

| Gate | Was | Now |
|---|---|---|
| `alarmPathShp2Sns()` | It was filtered on `projection.kind === 'shp2'`. A projection only exists after a SUCCESSFUL fetch, so after a restart with the panel dark it stayed `[]` for the whole window. | Panels are found by IDENTITY via `shp2Panels` (`productName`), which `setDeviceList` keeps for offline devices. |
| `shp2ReadbackFresh()` | The actuator compared a FROZEN projection with its target by strict equality. | A control readback requires `online === true` and a sample newer than `SHP2_READBACK_STALE_MS`. While the cloud goes back to old bodies, the body on show must be no older than that either (v1.225.0). |
| `orphanedNotifiedIds()` | Any persisted id that was neither current nor tracked was pushed as resolved at boot. | An id whose source device is absent or stale is **held**. The hold has a deadline, and at its end the id is **dropped**, never resolved. An id replaced by a worse alert while the add-on was down is not resolved until that alert ends (v1.220.1). |
| `retireAbsentPacks()` | It deleted a confirmed record after 48 h of absence, however that absence arose. | A record retires only while the chassis where the pack was LAST SEEN is online and reporting. `DEFECTIVE_PACK_ABSOLUTE_RETIRE_MS` is the backstop that bounds the hold. |

Two properties matter here and are easy to lose:

- **Holds need deadlines.** Several devices can never be judged, and without a deadline their
  notifications would stay forever:
  - an RMA'd Core: `setDeviceList` never deletes, so it stays at `online:false` for the life of the
    process;
  - a bench spare, which is offline by design;
  - the 1006 accessories, which report `online:true` with `lastUpdated:0`.
- **A record that was never pushed is dropped before the evidence test.** A `sent:false` record
  cannot produce a false all-clear. Holding such records would keep the sweep from clearing the
  noisiest families, which it exists to clean up.

`sensor.power_poll_health` (unique_id `ecoflow_poll_health`) publishes the verdict on the poll:
`ok`, `shp2-fetch-failed`, `shp2-not-polled`, `shp2-content-frozen` or `poll-failed`. `poll-failed`
(since v1.231.0) means that the whole poll of the cloud failed.

- **Order of the verdicts**
  - The three `shp2-…` verdicts are ordered by how hard the evidence is, and the sensor names the
    strongest. A failed fetch is the plainest fact. A device that was never asked comes next. A
    frozen payload is the weakest inference.
  - `shp2-content-frozen` (v1.148.0) is reported only when the panel answered `200 OK` and counts as
    replayed (`contentStaleSinceMs`). It counts as replayed under the shadow latch described above.
    Since v1.225.0 it also does when no new body has come for 4 min while the cloud answers with
    older ones.
- **Why the sensor exists:** Before it, the value was computed every 60 s and stored nowhere. No
  history could show whether the SHP2 fault had ever occurred; that had to be argued from the code.
- **A poll that throws early** records `poll-failed`. The device list itself fails, so no quota is
  asked for. The telemetry-blind alert reports such an outage.
  - **Before v1.231.0** it recorded no verdict, and the sensor kept its last one, even `ok`.
  - **At a start** the sensor reads `ok` until the end of the first poll.

`scripts/mutate-absence-evidence.mjs` proves this (18/18 killed). Four of its mutants leave every
pure function correct and revert only a live call site.

> **If EcoFlow ever extends its coverage**, no detector is needed: the device stops erroring and
> `lastUpdated` advances. Check `/api/debug/raw`.
> - **No effect on alarms:** An accessory adds **no** alarms, energy totals or HA entities, even
>   when its data flows. Nothing on the server reads a `generic` projection (see §Projections).
> - **PowerInsight and the EVSE:** An all-null projection would make the dashboard worse. It would
>   replace the honest "app-only device" badge of `SmallDeviceCard`.

`scripts/mutate-poll-health-attribution.mjs` proves this (8/8 killed). Some mutants leave
`pollHealthVerdict` correct but make the real `tick()` do nothing. One brings back the deleted
doorbell's machinery.

---

### Projections (`ecoflow/project.ts`)

`projectByProduct(productName, quota)` chooses the projection by the product name:

- `…includes('delta pro ultra')` → `projectDpu` (`kind: 'dpu'`)
- `…includes('smart home panel')` → `projectShp2` (`kind: 'shp2'`)
- otherwise → `projectGeneric` (`kind: 'generic'`; D3+, R3+, EVSE, WAVE, generators)

Two helpers guard the reading of fields: `num(q,k)` returns a finite number or null, and `str(q,k)`
a string or null.

#### DPU projection (`projectDpu`)

It reads the `hs_yj751_*` register families and holds up to **5 packs**
(`hs_yj751_bms_slave_addr.{1..5}.*`), each a `DpuPack`. A pack is 32S1P. Its cells' mV sum to
`packVoltageMv`; Wh ≈ mAh × 0.1024. Notable fields per pack:

- state: `soc/soh/actSoh`, `temp/cycles`, `packSn` and `balanceState`;
- power: `inputWatts/outputWatts`;
- capacities: `designCap/fullCap/remainCap/accuChgCap/accuDsgCap`;
- temperatures: `cellTemp[7]`, `mosTemp[4]`, `ptcTemp[4]`;
- voltages: `cellVol[32]`, and `ocv`, where the placeholder 65535 is read as null.

The fields of the whole unit are:

- `soc`, `packCount` (`bpNum`), `sysErrCode`, the EMS limits and `chgMaxSoc`/`dsgMinSoc`;
- PV high and low: watts, volts, amps and error codes;
- `acInWatts` = `inAc5p8Pwr + inAcC20Pwr`, and `acOutWatts`;
- `totalInWatts`/`totalOutWatts` (`wattsInSum`/`wattsOutSum`);
- the split-phase legs (`outAcL{11,12,14,21,22}Pwr`).

All of this is the Core's own telemetry. The add-on does not ask for the quota of a Core that the
cloud lists offline. Unless messages of its own still arrive, the last projection of that Core stays
as it was, and after a restart it has none. What the panel reads at its slot (below) is then the
only current reading of that battery.

**`deriveWholeUnitBatAmp`** (v0.33.0) derives the DC current of the whole unit from the power of its
packs, because the raw `batAmp` register reads ~4–7× too low. The formula is
`batAmp = (Σ inputWatts − Σ outputWatts) / batVol`, and charging is positive. The raw register is
used only when pack power or `batVol` is unavailable. The internal-resistance model reads this
series.

#### SHP2 projection (`projectShp2`)

The SHP2 connects the home to the grid and owns the backup pool.

**Circuits (1..12):** Each `Shp2Circuit` is read from four places:

- live watts from `loadInfo.hall1Watt[i-1]`;
- name and `setAmp` from `loadIncreInfo.hall1IncreInfo.ch{i}Info.*`;
- the split-phase link from
  `pd303_mc.loadIncreInfo.hall1IncreInfo.ch{i}Info.splitphase.{linkCh,linkMark}`;
- priority and enable from `pd303_mc.LoadStrategyCfg.hall1ChInfo[i-1]`.

**Paired circuits (`Shp2PairedCircuit`):** The two legs of a double-pole 240 V load are grouped. The
primary is the smaller channel, which carries the name and the breaker rating. The watts are the sum
of both legs.

**Shedding order:** The SHP2's native `loadPriority` is **ASCENDING = most-protected**: the highest
number sheds FIRST, for example Pool Pump = 25, a subpanel = 1. `loadShedRegistry.ts` uses the
**opposite order** internally (priority 1 = shed-first). They are different systems. Do not unify
them.

**Energy sources / slots (1..3):** Each `Shp2EnergySource` reads these fields of
`pd303_mc.backupIncreInfo.Energy{i}Info.*`: `devInfo.modelInfo.sn`, `batteryPercentage`,
`isConnect`, `isAcOpen`, `devInfo.fullCap`, `devInfo.ratePower`, `emsBatTemp`, `hwConnect` and
`errorCodeNum`. `disconnectReported` is set only when `isConnect` is reported as 0. A body that
leaves the key out can therefore be told from a disconnected slot (v1.219.0).

- **The force-charge field:** `forceCharge` is the slot's `ch{i}ForceCharge`: the flat key, else the
  one with the prefix `pd303_mc.` (v1.80.0). It is the EcoFlow app's "Charge Now" switch, which the
  Charge Now responder and the house-panel pin guard read.
- **Power fields of a slot:** The same subtree gives the slot's power. A field is null when omitted.
  - `pvWatts` is `pvChargeWatts`, `pvHighWatts` is `pvHeightChargeWatts`, and `pvLowWatts` is
    `pvLowChargeWatts`.
  - `inputWatts` is `lcdInputWatts`. `outputWatts` is `outputPower`, the magnitude of the slot's
    `backupInfo.chWatt` while the Core supplies the panel.
  - **Source:** These fields come only over REST (`pd303_mc.*`, the ~60 s poll).
  - **Recorded per slot:** The recorder keeps `src<n>_pv_w`, `src<n>_pv_hv_w`, `src<n>_pv_lv_w` and
    `src<n>_in_w`. `src<n>_pv_w` is the PV figure that the energy bridge integrates. It is the two
    MPPT fields when either is reported, else `pvChargeWatts`.
- **Who reads the solar fields:** Each reader has its own condition.
  - **The bridge** books energy from a slot's PV field only after the field has passed its check
    against the inferred lower bound. See
    [chapter 7, path (c)](07-1-energy-accounting.md#22-the-two-accumulation-paths).
  - **The Fleet PV and Battery Net power sensors** also read a field that is present in daylight and
    not checked yet (v1.190.1).
  - **The night plan (v1.204.0), the forecast cards (v1.218.0) and the runway (v1.220.0)** read
    `src<n>_pv_w` under checks of their own (`panelPvBasis.ts`).
- **Temperature and slot order:** `emsBatTemp` feeds the temperature alarm of a battery whose own
  cell temperatures are not current (`panelSlotTemp.ts`, v1.219.0). `sourceWatts[k]`
  (`backupInfo.chWatt`) belongs to `Energy{k+1}Info`. This was checked live against `outputPower`.

**The pool reader (v1.208.0).** `poolDiagFromRaw(raw)` in `ecoflow/poolDiag.ts` reads one REST body. It serves the pool-out tracker, the recorder and the change log ([chapter 8](08-1-alerts.md#22-alerts-emitted-id--condition--severity)). It reads the raw pool trio (percent, full capacity, remaining energy) with its coherence verdict, and the `pd303_mc` copy of the capacity. A missing key is null.

- **Fields per slot:** `isConnect`, `hwConnect`, `isAcOpen`, `isEnable`, `isPowerOutput`, `isGridCharge`, `isMpptCharge`, `emsChgFlag`, `chargeLimit`, `multPackNum`, `errorCodeNum`, `devInfo.fullCap`, `devInfo.ratePower`, `devInfo.type`, `outputPower`, `lcdInputWatts`, the slot's `backupInfo.chWatt` and `ch<n>EnableSet`.
- **Fields per channel:** `ctrlSta`, `backupIsReady`, `forceChargeSta`, `wakeUpChargeSta` and, when sent, the two backup relay counts.
- **Fields of the panel:** the three error lists (backup, master, hall), `masterRlyErrFlg`, `ntcOverTempErr`, `powerSta`, the two stop reasons, `sysCurRunningState`, `gridSta`, the four relay states and the four master relay counts.
- **Error lists:** The form in which the panel sends an entry is not established. The reader accepts base64, a byte array, hex or a number, and prints the entry as spaced hex bytes with its index. An entry that cannot be decoded is reported as unrecognised. At most 64 non-empty entries of a list are kept, but all of them are counted. The panel sends lists of 20.

The recorder stores these readings per panel, with its usual cadence, retention and freshness gate, and nothing during a stale shadow. The pool columns are `backup_full_wh` (the capacity as served), and `backup_full_raw_wh` and `backup_pct_raw` (before any hold).

- **Other recorded columns:**
  - **Per slot:** `src<n>_full_wh`, `src<n>_flags`, `src<n>_err` and `src<n>_ctrl`. The last is the control state's enum index, −1 outside the enum.
  - **Per panel:** `panel_flags`, and the number of non-empty entries of each error list: `err_backup_n`, `err_master_n` and `err_hall_n`.
  - **From the tracker:** `pool_counted_slots` is the number of slots that the capacity counts, where the tracker could judge it. In `pool_out_mask`, bit n − 1 stands for each slot that the standing alarm names, 128 for a slot out that is not identified, and 0 for no alarm.
- **How flags are packed:** A flag mask is `bits + 65536 × sent`. Bit i of `bits` is the value of the flag, and bit i of `sent` says that the panel sent it. A missing flag is therefore never recorded as off.
  - **Slot bits, from bit 0:** `isConnect`, `hwConnect`, `isAcOpen`, `isEnable`, `isPowerOutput`, `ch<n>EnableSet`, `backupIsReady`, `isGridCharge`, `isMpptCharge`, `emsChgFlag`, `forceChargeSta` on, `wakeUpChargeSta`.
  - **Panel bits:** `masterRlyErrFlg`, `ntcOverTempErr`.

**The change log** writes one INFO line for each change of a discrete field, from the old value to the new (`pool-diag: slot 1 isPowerOutput 1 → 0`). It names a slot by number, never by serial. An error code or a non-empty error list is logged with the body in which it first appears.

- **What counts as a change:** A body is compared with the last signature saved in `pool-out.json`, so a restart neither invents a change nor loses one. Only bodies with new content are compared.
- **Relay counters and states:** A change of these alone writes no line. Their change since the last line is said in one line whenever another field changes, and at each tracker event. By 2026-11-17 the master relays had switched 966, 967, 5,207 and 5,207 times.
- **Many changes at once:** More than 12 changes in one body go into one line that lists them all. A body that lacks a block of keys changes up to 63 fields at once.
- **Capture files and debug route**
  - **When and what:** At the first observation of a fault, at the raise and at the end, the allowlisted keys of the body are written to `pool-events/` beside the database. They are the panel's backup and master blocks, the three error lists, the pool trio and slot watts, and the top-level scalars.
  - **Never written:** a key ending in `.sn`, and `chName`, `area`, `localTime` and `timeZone`. A string shaped like an identifier is not written either, alone or in a list. An error-list entry in hex digits is kept.
  - **Limits:** At most 20 files are kept, of at most 64 KiB each. Above that, the oldest first-fault captures go first, and the file just written never.
  - **Debug route:** `GET /api/debug/pool-out` returns the tracker per panel (by role, not serial) and the capture files by index.

**Panel-level fields (v1.80.0):** `forceChargeCeilingSoc` (`foceChargeHight`, sic),
`stormWatchEnabled` (`stormIsEnable`) and `epsMode` (`epsModeInfo`).

**Which Core is in which slot:** The `sn` of a source maps the Core to its connector on the SHP2. It
is **read from the slot's own `devInfo`, and the SN is not inferred from the position**. Spares
never appear.

**Strategy (`projectShp2Strategy`)** holds the panel's settings:

- load-shed enable and configuration, and `midPriorityChDischargeLow`;
- the modes `backupMode`/`overloadMode`/`smartBackupMode`;
- the reserves `backupReserveSoc`, `backupReserveEnable` and `solarBackupReserveSoc`;
- the decoded charge schedule `timeTask`.

`backupReserveSoc` is read from the **flat `backupReserveSoc` key only**, the field that the floor
alarm defends with. Do not point it at a `pd303_mc.*` variant without changing the alarm.

**`decodeTimeScale`** decodes the bitmap `timeScale.sta`, an array of base64 bytes, MSB-first. 18
bytes × 8 bits give 144 slots of 10 minutes. The result is contiguous active
`{startMinute, endMinute}` windows.

#### Backup pool + grid presence

`backupBatPercent / backupFullCapWh / backupRemainWh` come from
`backupIncreInfo.{backupBatPer, backupFullCap, backupDischargeRmainBatCap}`. These are the SHP2's
**own aggregate** fields, NOT a sum of the slots. A DPU that is offline in the cloud therefore does
not change the pool figures. A stale slot is **not** subtracted either: that would falsely lower the
reserve % and escalate the floor alarm without cause.

`backupFullCap` is the sum of the sources' `fullCap`, which is the **nameplate** of their packs:
6,144 Wh per pack, 92,160 Wh at 15 packs. It does not follow the health of the packs.

- **Both figures are nameplate Wh:** At a reading of 2026-10-11 on the reference plant,
  `backupDischargeRmainBatCap` was exactly each source's `batteryPercentage` applied to its
  `fullCap`.
- **The measured capacity** of a pack when full is its `fullCapMah`. Across the home packs it was
  94.4 % of nameplate on that date (`docs/PERFORMANCE.md` §4).

The percent itself is a fraction of the measured capacity: each source's `batteryPercentage` follows
`remainCapMah / fullCapMah` of its packs. The nameplate energies therefore read high by the capacity
ratio of the packs, that is, measured capacity over nameplate.

- **Where the ratio applies:** The runway and the forecast SoC trajectories multiply both energies
  by the measured ratio since v1.187.19 (`poolEnergyBasis.ts`, §5.1.3a). The night-charge planner
  does so since v1.202.0 (`plannerPoolKwh`). For a Core that is not reporting, its last reported
  ratio counts for 30 days. After that, the lowest ratio known for any Core is used.
- **Figures left unchanged:** The Backup Capacity and Backup Remaining sensors, the percent and the
  floor alarm keep the panel's own figures.

The three figures must agree with each other before they are published:

**`coherentBackupPool(pct, fullCapWh, remainWh)`** (v0.54.4) requires the full trio and
`fullCapWh > 0`. It checks `|pct − remain/full×100| ≤ BACKUP_POOL_COHERENCE_SLACK_PCT (=5)`. If the
trio is incomplete or incoherent, **all three are null (unknown)**. Every consumer takes null as "no
data" and recovers by itself: the SoC alarm, the reserve alert, the runway, MQTT, the recorder and
the TUI. The check stops false alarms like those of 2026-06-21, when a transient `0.0%` member made
the SoC alarm cascade `50→2%`.

**Grid presence** (`pd303_mc.masterIncreInfo.gridSta`):

| `gridSta` | Meaning | `gridConnected` (alarm-facing) |
|---|---|---|
| 0 | grid voltage not detected (the house is islanded) | `false` |
| 1 | Grid OK | `true` |
| 2 | grid energized, but over-voltage or over-frequency: the SHP2 islands onto EPS | `false` |
| null | field absent / older firmware | `null` (never fabricate) |
| any other | undocumented status, not "Grid OK" | `false` |

`gridConnected` is **VALUE-1-ONLY**: it is true only if `gridSta === 1`.

- **Why `gridSta`:** It is the live line-sensing flag of the master controller, present even when
  nothing is drawn. `gridWatt` (`wattInfo.gridWatt`) reads 0 in the gaps between the ~8 kW charge
  bursts of the SHP2.
- **True** feeds `gridState.computeShp2GridConnected` as an additive sign of grid backup. Since
  v1.179.0 only a fresh readback counts.
- **False** as its last value vetoes a declared grid (since v1.178.0). See §5, *4. Grid backstop
  resolver — `gridState.ts`*, 4.2 Signals combined.

#### Grace-hold + slew guard (`backupPoolWithGraceHold`)

`snapshot.ts::applyBackupPoolGraceHold` applies these rules after every ingest. It changes the
projection in place, so **every** consumer sees one value. The *hold* is the last good pool figure,
kept for a short time.

- **The live trio is coherent:** The live figure is published, and the anchor of the hold is
  renewed.
- **The live trio is incoherent and the hold is within its window:** The HELD figure is published.
  The anchor `atMs` does NOT advance, so the window keeps closing, and a sustained outage cannot
  hold the figure forever.
- **The live trio is incoherent and the hold is absent or expired:** Null is published, and the
  gauge reads unknown.

`BACKUP_POOL_GRACE_HOLD_MS` is the window, by default **180000 (3 min)**. It is longer than a
reconnect blip (~10–15×/day) and shorter than a real outage. It **must stay below the SoC alarm's
`SLEW_BASELINE_MAX_AGE_MS` (10 min)**.

A second guard, the slew guard, rejects a SoC that is **coherent but jumps too far** in one tick. It
compares with a held figure that is still fresh (`BACKUP_POOL_SLEW_MAX_AGE_MS = 10 min`). The limit
is `BACKUP_POOL_MAX_SLEW_PCT` (env `BATTERY_SOC_MAX_DROP_PCT`, default **25**). On the ~92 kWh pool
a larger jump within one poll is physically impossible. The two directions are treated
**differently**:

- **A DROP** is rejected only from a HEALTHY held figure (`>= 30%`), so a low near the danger zone
  is never masked.
- **A RISE** is rejected **whatever** the held figure is. Keeping the lower value can only alarm too
  much, and it never masks a low. Otherwise an old HIGH figure served again would become the
  "healthy" baseline, and the guard against drops would then mask every real low after it.

The age of the held figure alone does not tell two cases apart. They have rules of their own since
v1.225.0:

- **An older body served again.** A body that the panel sent before the newest one (`advanceBodies`)
  does not replace the held figure: the newest stays on show.
  - **When the held figure expires:** After three minutes of bodies without pool figures the pool
    reads unknown. The older body does not replace the expired figure either. That figure is kept
    out of sight (`BackupPoolHold.expired`), and the next body is judged beside it as before.
  - **Percent of the older body:** It is kept apart (`DeviceSnapshot.olderBodyPct`), for the SoC
    ladder's check of the critical alerts still owed. If it agrees with the held figure to within
    the 25 points, it keeps the guard's ten minutes running, as it did when it still replaced the
    figure. Without that, a single false answer after an hour of old copies was believed at once.
  - **A newer body refused**
    - A newer body that the guard refuses may be a true fall. If only older copies keep the guard
      on, such copies in between would keep the fall out for good.
    - The store therefore remembers the refused percent (`BackupPoolHold.refused`). A later body may
      say the same again, to within three points plus half a point for each minute since. For that
      body, the ten minutes count from the older copy that came before the first refused one.
    - For a RISE this applies only where three bodies agree on it: a false 57 % said twice is no
      truer than once. A body refused within ten minutes of a reading of the panel's own is
      certainly false, and nothing of it is remembered.
  - **When an older body replaces the figure**
    - It does so in two cases:
      - The held figure comes from one body or two, no third has borne it out in ten minutes, and
        the older body says less.
      - The held figure itself comes from an older body taken by this rule, and the next one is less
        old.
    - Without this, a false 57 % as the panel's last word would stay over the true 22 for as long as
      the cloud served it.
- **A fall that came while the pool was not read.** After an outage a panel often comes back with a
  copy of its last body. Before v1.225.0 that copy made the held figure new again. A pool that had
  fallen from 80 to 9 % in eight hours was then shown at 80 for ten more minutes.
  - **When a fall is believed**
    - A far fall is now believed as soon as it is borne out (`poolFallBorneOut`). `POOL_FALL_BODIES`
      (3) different bodies in a row must give it, over at least `POOL_FALL_STOOD_MS` (90 s).
    - Each of them must be within five points of the one before. The first three must also be within
      `POOL_FALL_SPREAD_PCT` (3) of the first (`advancePoolRun`). Without this second limit, false
      answers on their way back to the true percent, such as 52, 48 and 44, would each agree with
      the one before.
    - The last reading of the pool must be more than ten minutes older than the first of them, and
      its capacity must be the same to within 5 %.
  - **A single answer in between:** The first answer after an outage is often false. One single
    answer between that last reading and these three therefore does not count as a reading, for ten
    minutes at the most.
  - **Mark for the SoC ladder:** Such a fall carries `poolRead.borneOut`, which the ladder's own
    guard reads ([chapter 5](05-runway-and-soc-alarms.md), *Coherence guard vs. transient zero*).

The guard still refuses what it is there for.

- **What is refused:**
  - a single false body of a panel that registers again. On record: 44, 17, 57 and 35 % in four
    bodies, and a coherent 0 %;
  - a fall in a pool that was read within the last ten minutes;
  - a percent of another capacity. With a Core out of the pool, the percent is the mean of the
    others.
- **Rises and repeated bodies:** A far rise is never believed early, whatever says it. Repeats of
  one body count as one body. A body without pool figures neither joins a run of agreeing bodies nor
  ends it.
- **Tests:** `test/poolReturnsLow.test.ts` plays the returns with and without a restart.
  `test/oldBodyScenes.test.ts` plays the orders in which true, false and old bodies can come.

A restart of the add-on changes nothing of this. The hold and the run are on file with the bodies
(*The onset across a restart* below), and the next body is judged as it would have been without the
restart.

- **Until the first good body:** The held figures are not shown again (`expired`). The pool reads
  unknown until a body gives a figure that the store takes.
- **Before v1.225.0** nothing was held after a restart, and the first answer was believed whatever
  it said. A copy of 54 % from hours before kept the panel's own 28 % off the screen for ten
  minutes, though 29 had been read a minute before the restart. And a false zero as the first answer
  was announced.
- **Test:** `test/oldBodyRestarts.test.ts` plays every one of those orders again, with a restart
  before its answers. Nothing else is shown or said than without the restart.

What remains:

- **The first body after a gap**
  - The FIRST body after more than ten minutes without one is believed whatever it says, as in every
    release. A false zero there is shown and announced. Since v1.225.0 it stays until the panel's
    next own body if the cloud then serves only the last true one. A pool that really ran empty
    looks the same.
  - A critical alert may be owed at a rung, that is, at one of the percents at which the SoC ladder
    announces. It waits while the cloud serves an older body with a percent above that rung, unless
    the grid is known to be gone. The wait ends with the panel's next own body, or when it has given
    no answer for five minutes.
- **Repeated false zeros**
  - Two false zeros more than ten minutes apart, with nothing but older bodies between them, are
    believed. They cannot be told from a pool that really ran empty. One false zero that the cloud
    serves again after as long is believed too. The zero stays until the panel's next own answer,
    and for ten minutes at the least.
  - Three false zeros in a row right after an outage are believed as well, if just one true body had
    come from the panel since the outage.
- **A false higher answer:** A false answer that says up to 25 points MORE than the pool holds is
  shown at once, as in every release. If the cloud then goes back to the last true body, that one
  takes its place after ten minutes.
- **An own body not confirmed:** If nothing has borne out one own body of the panel in ten minutes,
  it gives way to an older one that says less. The percent is then too low until ten minutes after
  the panel's next own bodies began. A critical alert that is not true is announced, and a force
  charge whose start is reckoned from the percent begins early.
- **Bodies without pool figures:** After three minutes of them the pool reads unknown, and an older
  body with a percent does not stand in for it. A rung that had not been announced by then is
  announced with the panel's next own body. The same happens where the polls fail.
- **On record:** None of these cases has been recorded.

`snapshot.ts` also tracks `backupPoolUnknownSince`, the onset of a pool published as null. The
reserve-blind alert, which stands in for the reserve alarms, reads it.

- **Onsets of error codes**
  - **`dpuErrOnset`** is the onset of each DPU's `sysErrCode`, and it starts anew after a clear. It
    keeps the "Inverter error code" CRITICAL from firing on reconnect blips of 20–160 s. Since
    v1.220.2 a change of code keeps the onset. Since v1.225.0 a body without the code neither clears
    it nor lets it run.
  - **`shp2SrcErrOnsets`** is the onset of each slot's `errorCodeNum`. This one and the per-DPU one
    both have `unreadSinceMs` while the code is not read.
  - **`mpptErrOnsets`** (v1.174.0) is the onset of an error of a Core's HV or LV MPPT string. Its
    clock runs only while the code is non-zero AND the string is producing.
- **The pool-unknown onset on file**
  - **Since v1.187.4** the onset of an unknown pool is saved (`pool-unknown.json`,
    `POOL_UNKNOWN_PATH`). A restart inside a blind window then carries the onset and does not
    restart the reserve-blind clock. This holds if the add-on was down for an hour at most
    (`POOL_UNKNOWN_CARRY_MAX_GAP_MS`).
  - **Since v1.195.0** an episode of up to a year is believed, so a panel that is dark for weeks
    keeps its onset. A file in a directory that this process cannot write (`poolUnknownDirWritable`,
    a read-only `/data`) is not carried and never written back.
  - **Panels of such a file** stay pending (`poolUnknownCarryPending`), but no onset is carried for
    them (`poolUnknownCarried`). A dark panel then counts as blind since its first listing in this
    process.
- **Release by the alert set:** The alert set waits for a pending panel. It lets it go as for a
  carried onset (`alerts.darkPanelBlindRaised`): once the panel reports, or once its own alarm
  stands. Since v1.197.1 this covers the pinned house panel too. Before, that panel had no alarm
  while dark and was let go only once it reported.
- **A dark panel's first projection:** If the first projection of a panel reads the pool unknown,
  the panel keeps the onset that its dark alarm read (v1.197.1). That is the earlier of the carried
  onset and its first listing, on the store's clock. The clock does not start again at that
  projection.
- **Panels never projected**
  - Since v1.197.1 (review) a panel that is listed in this process but never projected is saved too,
    as blind since that listing (`darkListedOnsets`). If it holds a carried entry, that one is kept
    instead, because it is earlier. The panel's first projection rewrites the file, so a pool that
    reads is removed from it at once.
  - Before, a panel dark since a cold boot had nothing on file. A second restart while it stayed
    dark then started its clock again.
  - Nothing is saved for such a panel while the file is not trusted.

#### The onset across a restart (v1.224.0)

"Reserve alarm blind" counts how long the pool has not been read, and so does the file. The onset of
every outage is on file from the poll that shows it:

- **A pool that reads unknown:** The onset is the moment from which the pool has read unknown. If
  the panel came back from an outage without a pool figure, the onset is that of the outage before.
- **A panel that gives no body:** It is listed offline, dropped by the device list, or listed online
  without a body for `POOL_NO_BODY_DARK_MS` (3 min). The onset is its last new upload, whatever that
  said (`panelSilentSinceMs`, `darkListedOnsets`). One old answer in an outage does not begin the
  clock anew (v1.225.0).

Only a reading of the pool takes the onset off the file (`poolReadAgain`). That is a body whose own
pool figure the store took (`DeviceSnapshot.poolRead`), that first came after the onset and was not
late.

- **Bodies that leave it there**
  - A body without a pool figure leaves the onset on file, and so does the body of before the outage
    when it is served again.
  - A single new body while the panel counts as replayed leaves it there too, if the alarm has stood
    in this process (`poolBlindStood`). Such a body does not end that alarm either.
  - If no alarm has stood, that single body is a reading like any other (v1.225.0). Before, the
    onset stayed on file and raised a critical alert after a restart, over a pool read minutes
    before.
- **Host clock set back:** An onset can then lie ahead of the clock. Any reading ends such an onset,
  and a restart takes it for one of now.
- **After a restart** the carried onset holds the alarm until the pool is read, whether or not the
  panel answers (`alerts.carriedBlindSince`). It also keeps the alert set unsettled until that alarm
  stands.

Before v1.224.0 a panel that the cloud listed offline kept its last percent, so its outage was on no
file. After a restart 57 minutes into an outage, off-grid, the critical push came 58 minutes late.
An alert that had already been pushed left the list and came back as a warning.
`test/blindOnsetAcrossRestart.test.ts` runs each outage with and without the restart and compares
the alarm minute by minute.

Since v1.225.0 `shadow-witness.json` carries more than each panel's last witness (the fingerprint of
its content). It also holds, per panel (`bodiesToFile`, `bodiesFromFile`):

- the bodies of its last hour. Of each it keeps the upload mark with a digest, its first arrival,
  its number and, where known, when the panel sent it;
- the last reading of its pool.

- **Grid word and reserve:** Since v1.226.0 it also holds what the newest marked body said of the
  grid, with the time of its mark (`gridWordFromFile`). Since v1.231.0 it holds the backup reserve
  of the newest body, with the time at which the panel sent it (`reserveWord`).
- **Why sending times are kept:** A write counts as confirmed by a body that the panel sent after it
  (`settingsReadAtMs`). With the arrival alone, an answer that had come some minutes late and was
  served again after a restart counted as "sent" when it came. It then confirmed a write made in the
  minutes between. The next answer also counted as sent that much later than it was.
- **Bodies from before a restart:** A body of before the restart is recognised when it is served
  again. An upload older than the newest of them is recognised by its mark. Neither is a reading of
  this process. Before, only the very last body was known, and an older copy took the outage off the
  file and ended the alarm.
- **Grace hold and run:** The file also carries what the grace hold judges the next body by.
  - **Contents:** the held figures with all that belongs to them (`poolHold`, `holdFromFile`), and
    the run of bodies that agree (`poolRun`, `runFromFile`).
  - **Numbers:** The bodies are numbered anew when they are read, and the numbers in the hold with
    them (`placeOnFile`). Of a longer file the last `SHP2_BODIES_KEPT` are taken, and the newest
    wherever it stands.
- **Writing and reading the file**
  - A time ahead of this host's clock counts as now. A damaged entry is left out.
  - The file is written at every answer that says something of the pool or the circuits, also at a
    repeated one. It is written whole or not at all, because a power cut is when it counts.
  - A file without these entries, as an older version leaves it, is read as before: the first answer
    after that start counts as a new one.

Two limits:

- **A panel that no device list names after the restart** is not in the device map: nothing is raised for it, and its entry lapses after an hour.
- **When an outage changes its form**, say from listed online without bodies to offline, the onset of the whole outage is carried. The alarm can then stand sooner than in a process that did not restart.

---

### SHP2 membership: home cores vs. spares (`shp2Membership.ts`)

An account can hold more Cores than the three source slots of the panel. A Core that is kept off the
panel, for example a bench spare, reports telemetry but cannot deliver energy to the home. The
SHP2's own list of connected sources, its roster, says which Cores are wired. Every fleet total must
exclude spares. (The reference plant's own roster is in
[the reference plant's notes](../history/reference-plant-notes.md).)

- **`shp2ConnectedDpuSns(devices)`** returns the connected sources as a `Set<sn>`: the SHP2's
  `sources[]` filtered on `isConnected && sn`. It is empty when no SHP2 is present.
- **`isShp2Connected(sn, connected)`** tells whether a Core is a member. With a roster it is exact.
  - **No roster:** When `connected` is empty (no SHP2 observed, or a setup of DPUs only), it returns
    **true for every SN**. Otherwise the tiles of a user without an SHP2 would read zero.
  - **Exception (v1.191.0):** A unit that `BENCH_SPARE_SNS` names, where that option is set, is left
    out even then, unless the last-known roster lists it.
- **`SPARE_DPU_SNS`** is the fixed list of bench-spare serials in the source. When `BENCH_SPARE_SNS`
  is set, it replaces this list wherever the list is read (`none` empties it). The list in the
  source is never edited.
  - **Limits of the list:** It is a **floor, not the answer**: a DPU that it does not name is never
    treated as a spare. A fixed list goes stale when a plant is rewired. It may then name a wired
    Core or miss a bench unit.
  - **Roster check:** `isBenchSpareSn(sn, lastKnownRoster?)` (v1.121.0) therefore treats an SN as a
    spare only when two conditions hold: the list names it AND the last-known SHP2 roster does not.
    That roster is durable (`setLastKnownHomeRoster`, persisted by index.ts). The check can only
    remove spare status, never add it.
  - **Offline alert:** For a spare, being offline is the *expected* state, so its connectivity alert
    is shown but not announced.
- **`isExpectedOfflineSpare(sn, …, lastKnownRoster?)`** is `!connected.has(sn) && isBenchSpareSn(sn, lastKnownRoster)`. Because of the `!has`, a spare counts as a home Core from the moment it is wired into an SHP2 and reports as a connected source. While the SHP2 is dark (`connected` empty), the saved last-known roster decides, not the fixed list alone.
- **`isSourceDpuStale(source, devices)`** marks a connected slot whose DPU is itself offline in the
  cloud. A Core set as the bench spare is never marked. It is observability only:
  `snapshotForClient` shows it as `dpuStale` on the source. It does **not** change the backup-pool
  capacity or the floor alarm.
- **`isSourceDpuFrozen(source, devices, nowMs)`** (v1.188.1) marks a connected slot whose Core is
  listed online with a projection, but whose content has not changed within
  `SHP2_READBACK_STALE_MS`. The clock is `dpuContentFresh`, which the grid resolver's Core-import
  gate reads too. `panelForClient` shows it as `dpuFrozen`, and also puts `readbackFresh` on each
  panel.
- **`homeCoreCoverage(devices)`** returns `{ connected, reporting, complete }`.
  - **Roster:** It is the first of these that is known:
    - the SHP2's connected sources, over all panels;
    - the saved last-known home roster (v1.121.0);
    - every DPU that is not in the bench-spare floor (`benchSpareFloor()`: `BENCH_SPARE_SNS` when
      set, else the `SPARE_DPU_SNS` list).

    A roster SN that is absent from the device map counts as not reporting, which is the cautious
    direction.
  - **What complete means:** `complete` is true when all Cores of the roster report. The principle
    is: *a partial sum can PROVE that the pool discharges, but it can never DISPROVE it.* An empty
    roster means that there are no home Cores at all, and `complete` is then true.
  - **With a clock** (`homeCoreCoverage(devices, roster, nowMs)`, v1.188.1), a Core counts as
    reporting only on a fresh meter (`dpuContentFresh`). A Core listed online whose readings stopped
    changing holds its last pack figures, and those cannot disprove a drain. The grid resolver's
    at-floor guard passes the clock. The console's quality flag does not.
- **`connectedSourceListings(devices, nowMs)`** (v1.188.1) lists each connected home Core once. A
  stale source list can make two panels list the same Core. It is then read at one panel only:
  - an online panel whose reading is fresh comes first, then any other online panel;
  - if two panels are equal in this, the house panel is taken, and otherwise the panel with the
    lower serial.

  The energy bridge and the backup timers' bound both use this.
- **`BridgeVerdicts`** (v1.188.1, `energyBridge.slotVerdicts`) tell how the two power sensors count
  each Core.
  - **Contents:** `own` holds the Cores counted at their own reading. `measuredPvW` holds the PV of
    each dark slot where the sensors read the panel's PV field, checked or not checked yet.
  - **Readers:** `poolNetUpperBound` / `backupTimerGate` and `panelForClient` take these verdicts.
    So the timers and the card count each Core as Fleet PV and Battery Net do. `panelForClient` puts
    them on each connected slot as `ownReading` and `pvMeasuredW`.
- **`isHomePoolDpu(sn, connectedOrDevices, lastKnownRoster?)`** (v1.92.0) tells whether this DPU is wired into the backup pool right now. It asks the SHP2 roster. While that is empty, it asks the last-known roster where one is passed (v1.117.0). Only when neither is known does it use the bench-spare floor.
- **`homeFleetMeanSoc(devices)`** is the mean SoC of the home Cores still reporting. Spares and
  offline Cores are excluded. The reserve ladder falls back to it when the panel's
  `backupBatPercent` is null, so it keeps alarming in a real depletion.
  - **Panel listed offline:** It keeps its last figure. [Chapter 5](05-runway-and-soc-alarms.md)
    says what the ladder reads beside that one.
  - **No home Core reports:** The result is null. With every Core offline in the cloud, the ladder
    has only the panel's percent, and the `reserve-alarm-blind` alert says when that is not read.
- **`coreFeedIsAdvisory(devices)`** (v1.230.0) tells whether a Core's own connection to the cloud is
  only a convenience.
  - **With a panel on the plant** it is, because the panel reads the charge, power, temperature and
    error code of each slot itself. The Core's offline, stale and data-gap alerts are then
    advisories: on the card, but neither pushed nor spoken.
  - **They stay warnings** for a Core whose slot the panel reads as not connected, and on a plant
    without a panel ([chapter 8](08-1-alerts.md#22-alerts-emitted-id--condition--severity)).
- **`aggregateFleetFlow(devices)`** computes the power flows of the fleet. Both `/api/ha-state` and
  the MQTT `buildState` read it. Before, each had an identical loop of its own.
  - **What it sums:** It sums `pvTotalWatts/totalInWatts/totalOutWatts/acInWatts` and the net of
    each pack (`Σ outputWatts − inputWatts`) over the DPUs that are **online and SHP2-connected**.
    `panelLoad` is the Σ of the SHP2 circuit watts. The sums are not rounded: each caller rounds on
    publishing.
  - **Battery-net sums**
    - There are two battery-net sums (v1.186.2). `fleetBatteryNet` is built from the polled pack
      fields. The at-floor discharge guard (`gridState` `poolDischargingObserved`) reads it as raw
      evidence. `fleetBatteryNetDisplay` prefers each pack's fresh MQTT `liveFlow`.
    - The Battery Net sensor and `/api/ha-state` `fleet_battery_net_watts` read the display sum,
      with each home Core counted once by what it delivers. See `Recorder.bridgedFleetFlow` and
      [chapter 7, path (c)](07-1-energy-accounting.md#22-the-two-accumulation-paths):
      - a frozen projection that is listed online is taken out;
      - a Core that the cloud lists offline, but whose own data still arrives, is added;
      - every dark home slot is metered at the panel.
    - The ±50 W gate of the charge and discharge timers (`backupTimerGate`) reads the display sum
      alone while every home Core reports.
  - **Panel load and partial data:** `panelLoad` sums the circuits of every panel (v1.185.0).
    `sources`, `packs` and `circuits` are guarded with `?? []`, so a partial projection cannot
    throw.

#### Two panels (v1.185.0)

A second SHP2 is supported. Night charge writes to the *house panel*. Every other panel is a
*secondary panel*.

- **The house panel is pinned, and the pin never moves by itself.**
  `resolveHousePanel(census, pin, singleStable)` is pure and returns
  `pinned | missing | ambiguous | none`.
  - **The census:** `census` is the panels ON THE ACCOUNT (`SnapshotStore.accountPanels`). These are
    all panels known by identity, less any that is absent from `PANEL_ABSENT_LISTS` = 3 device lists
    in a row. The device map itself never forgets a device.
  - **Pinned or missing:** A pin whose panel is on the account is `pinned`, and off the account it
    is `missing`. There is no automatic re-pin: one partial list after a restart used to give the
    role, and the pending revert, to the other panel for good.
  - **Without a pin:** One panel that stands alone for `FIRST_PIN_LISTS` = 2 lists is pinned. Two or
    more panels are `ambiguous`.
  - **Without a panel on the account:** An empty census gives `none`, and the pin is kept. Since
    v1.197.1 the pinned panel stays the house panel if it is the only one in the device map
    (`mapped`). So on a one-panel plant whose panel three lists left out, a dark panel is never
    demoted to a secondary one.
  - **What is stored:** `SnapshotStore` saves the pin and every panel's last list of connected
    sources. In production the file is `house-panel.json` beside the DB (`HOUSE_PANEL_PATH`
    overrides it), elsewhere memory.
  - **What is stamped:** `DeviceSnapshot.housePanel` marks the house panel. `housePanelMissing` (the
    pinned serial) is on every panel while the pinned one is missing. `lastRoster` is on each panel:
    it is carried along, and restored when the panel is first seen. The flags travel with the device
    into the analytics worker and the web.
- **`findShp2(devices)`** returns the flagged house panel. It returns **undefined while that panel
  has no projection or the pin is missing**, and never the other panel. With nothing flagged, it
  returns the panel with the lowest serial.
  - **Who uses it:** Every former inline `find(kind === 'shp2')` now goes through it or its web copy
    `findHousePanel`. They were in analytics, MQTT discovery, recorder, calendar, publish readiness,
    feature snapshot, TUI and web.
  - **`houseSnOf`** names the serial of the house panel: the flagged one, else the missing pin, else
    the fallback.
  - **`secondaryPanels`** lists every other panel by identity, projected or not.
    **`secondaryShp2s`** lists every other projected panel by serial.
  - **`panelRoster(panel)`** is the panel's live connected sources, else its `lastRoster`.
- **Writes.** Every write goes to `findShp2`. `multiPanelWriteBlock` refuses supervised apply writes
  while the pin is missing (any panel count), and while two panels stand with none flagged.
  - **Setting or moving the pin**
    - `POST /api/house-panel {sn}` (write-auth) pins a panel that is on the account. It refuses to
      MOVE an existing pin in each of these cases:
      - the arbitrage reserve is raised;
      - a night-charge force-charge is in flight, or rides a reserve that already stood (v1.200.1);
      - a reserve apply is unconfirmed, the force-charge ceiling is not yet restored, or the
        force-charge off of an earlier leg is not confirmed (v1.189.0);
      - a night-charge write is in flight, a Charge Now write awaits readback, or a house slot is
        force-charging.
  - **Alert and prompt:** While the house panel is ambiguous or missing, the `shp2-multi-panel`
    alert and the dashboard's `HousePanelPin` prompt stand.
- **Grid verdict per pool.** `livePoolGridBackstop(devices, sn)` runs the grid resolver over one
  panel and the Cores of its roster (`panelScopedDevices`). It judges by that panel's own gridSta,
  main-line flow, Cores' ac_in, veto, floor and discharge.
  - **With several panels,** every pool alarm, house and secondary, reads the verdict of its own
    pool: the alerts on screen (`computeAlerts(…, poolGrid)`), the SoC ladders and the runway
    alarms.
  - **With one panel** it returns `liveGridBackstop`, unchanged.
  - **For the whole plant,** `liveGridBackstop` says that the grid backs the house up only when it
    does so for every pool.
- **Alarms per panel.** `alerts.secondaryPanelAlerts` gives each secondary panel the same alerts as
  the house panel: the reserve pair, source and circuit faults, reserve-blind and the SoC band.
  Their ids end in `-<serial>`. `familyOf` stops at the serial, so every rule for a family applies.
  - **Names in the texts:** The panel's name leads the titles of the reserve pair, reserve-blind and
    the SoC band, and the detail of the source and circuit faults. These alerts ignore the night
    charge, which never writes to a secondary panel.
  - **Other alarms:** Their own producers raise the pool-out alarm (v1.208.0), and the battery
    temperature alarm from a slot reading (v1.219.0), for every panel. `resolveHandoffOwner` hands
    `backup-soc-<pct>-<serial>` to the reserve pair of that same panel.
  - **Ladders and runway:** `socLadders.ts` runs a SoC ladder per secondary panel
    (`battery-soc-alarm-<serial>.json`, `socAlarmMessage(t, poolName)`). index.ts runs a runway
    alarm per panel (`runway-alarm-<serial>.json`, `RunwayWording { poolName, basis: 'drain' }`).
- **The secondary runway** (`panelRunway.ts`) divides the energy of the pool by its measured drain.
  The drain is the net pack flow of the panel's connected Cores (`panelPoolNetWatts`), and it is
  null unless EVERY one of them reports.
  - **Averaging:** The drain is sampled at each 2-min runway tick, before the analytics worker's
    report and independent of it. It is averaged over 30 min, once the samples span 10 min. A null
    reading clears the window.
  - **When it is unavailable:** The figure is unavailable on a stale panel reading, and while any of
    those Cores is offline in the cloud. The SoC ladder and the reserve alerts of this pool work
    without them. An unavailable figure is not fed to the alarm, which then keeps its state and does
    not re-arm.
  - **Limits of the figure:** A drain under 50 W counts as no depletion. A time to the reserve or to
    empty of more than 24 h is not given either. A pool at or under its reserve reads at the floor
    whatever the drain.
- **Fallback SoC.** `housePoolFallbackSoc` is `homeFleetMeanSoc` with one panel. With more, it
  averages only the house panel's own Cores (`panelMeanSoc` over `panelRoster`). A house panel dark
  since a restart thus still reads its own. The result is null when no roster is known, and never
  the mean of all panels' Cores.
  - **Secondary panels,** projected or not, fall back to their own Cores. One without a projection
    raises `reserve-alarm-blind-<serial>`, counted from when it was first listed.
  - **The house panel:** Since v1.197.1 the pinned house panel without a projection raises the
    house's own `reserve-alarm-blind` in the same way. `findShp2` still returns nothing for it.
- **Plant totals.** `aggregateFleetFlow.panelLoad` sums the circuits of every panel. The flows
  already covered the Cores of all panels. The web flow model does the same and freezes the load if
  any panel is frozen. `publishReadiness.flow` waits until every panel in the census has a
  projection.
- **Muting.** On a multi-panel plant `multiPanelRosterUnsound` switches off the demotion of alerts
  for bench-spare and off-panel Cores. It does so only while some panel in the census lacks a
  projection or lists no connected source.
- **Saved grid readings.** A saved reading that is not Grid OK is removed only after its panel is
  absent from `PANEL_ABSENT_LISTS` consecutive lists that name a panel. One partial list is not
  evidence.

---

### Cloud-wedge vs. real-outage classification (`deviceLink.ts`)

#### What it does + why

The cloud's `online` flag of a device cannot tell two very different failures apart:

- **CLOUD WEDGE:** The device is alive on the LAN, but its EcoFlow cloud session or MQTT pipe is
  stuck. A Core can stay offline in the cloud for >25 h with a perfectly good LAN. Telemetry resumes
  on its own. A reflexive power-cycle only hides the cloud-side stall.
- **REAL OUTAGE:** The device is really gone: no power, a tripped breaker or dead WiFi. *This* is
  the case where a power-cycle, or a check of the breaker and the WiFi, helps.

**Home Assistant** tells whether the device can be reached. The add-on sends no ICMP of its own, so
it needs no extra container capabilities. The operator sets up one HA `ping` `binary_sensor`
(device_class connectivity) per device IP, and maps SN→entity in `ECOFLOW_DEVICE_REACHABILITY`
(JSON).

This is **purely additional diagnostics**. It never changes whether an alarm fires, its severity,
its id or the rules for spares. With the option unset it does nothing.

#### The pure classifier

```
classifyDeviceLink(cloudOnline, reachable):
  cloudOnline=true                       → 'online'        (reachability irrelevant)
  false, reachable='up'                  → 'cloud_wedge'
  false, reachable='down'                → 'real_outage'
  false, reachable='unknown'             → 'unknown'
```

- **`deviceReachabilityEntities()`** parses `ECOFLOW_DEVICE_REACHABILITY`. A malformed or empty
  value, or one that is no object, gives `{}`. As an extra guard against injection, it only accepts
  entity IDs that match `^[a-z0-9_]+\.[a-z0-9_]+$`.
- **`interpretReachabilityState(state)`** maps the HA states to `up`/`down`/`unknown`:
  - `on/home/connected/true/…` → up;
  - `off/not_home/…` → down;
  - `unavailable/unknown/none/''` → unknown.
- **Staleness guard:** `getDeviceReachability` turns a reading older than `REACHABILITY_MAX_AGE_MS`
  (default **150000 ≈ 5× the 30 s poll**) into `unknown`. A frozen HA reading must never replay an
  old `up` or `down` and so give the wrong cause.
- **`countCloudWedges(devices, reachableOf?)`** gives the value of the diagnostic sensor
  `ecoflow_cloud_wedge_count`. It is 0 when nothing is configured.

"WiFi loss" is usually **not** the radio. It is a stuck cloud session or MQTT connection, plus DNS
errors (`EAI_AGAIN`) after the router was power-cycled. The answer is a LAN ping per DPU, not a
reflexive reboot. The add-on has two remedies, and neither is a reboot.

- **The operator's write:** The operator can trigger the write
  [`refreshShp2CloudPresence`](02-2-home-assistant-wiring.md#refreshshp2cloudpresence--the-documented-no-op-write).
  It sends the last reserve that was read once more.
- **Automatic session rebuild**
  - The add-on rebuilds its own MQTT session in two cases, and in both only while the 24-hour budget
    that they share allows it:
    - the message rate of several devices, or of the smart panel alone (v1.121.0), has collapsed for
      a sustained time (§2.16);
    - the telemetry-blind alert goes active. The rebuild then runs at once (§2.15, v1.166.0).
  - While the telemetry-blind alert stands and the cloud still answers, up to three further rebuilds
    are tried in 24 h, beside the shared budget (v1.230.1).

---

