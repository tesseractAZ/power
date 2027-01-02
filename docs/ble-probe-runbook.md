# BLE probe runbook — optional cloud-independent DPU cross-check

> **Status: NOT PURSUED — retained as a reference procedure (reviewed 2026-09-06).**
>
> This runbook was written 2026-06-25 (v0.72.0) to evaluate reverse-engineered EcoFlow BLE
> (Bluetooth Low Energy) as an *optional secondary* telemetry source. **The motivating problem was
> solved another way and the probe was never carried through.** Nothing below has been executed
> against this fleet: treat every step as untried.
>
> Two things settled it.
>
> - **Cause of the outages:** The recurring "cloud-offline" pain that prompted the runbook turned
>   out to be an EcoFlow cloud **session** wedge, not radio loss. What shipped first is a label that
>   tells the two apart: the cloud-wedge-vs-real-outage classification, on LAN reachability per DPU.
>   Then came rebuilds of the add-on's own cloud session (see the closing section).
> - **Limits of BLE:** A source with BLE's range, decode fragility and per-firmware breakage was
>   never going to pass the decision gates below. It can never be an alarm authority here. The
>   *only* role left for it was a nice-to-have cross-check, which nobody needed once the real cause
>   was understood.
>
> The runbook is kept because the research is sound and the constraint it documents is durable: the
> DPU and SHP2 expose **no LAN-IP protocol at all**. If a cloud-independent path is ever wanted
> again, BLE is the only one that exists, and these are the gates it would have to clear. Do **not**
> read the runbook as an open invitation to run the probe.

## Why BLE (and why only as a cross-check)
The Delta Pro Ultra (DPU, `EF-YJ`/`hs_yj751`) and SHP2 (`EF-HD3`/`pd303`) expose
**no LAN-IP protocol**: no Modbus, no local HTTP, no honor-a-local-MQTT-broker. Research of
2026-06-25 established this. The engineering reference summarises it:
[The EcoFlow IoT-Open cloud protocol (no LAN)](reference/02-1-cloud-protocol-and-snapshot.md#the-ecoflow-iot-open-cloud-protocol-no-lan).

- **The BLE path:** The *only* genuinely cloud-free telemetry path is reverse-engineered **BLE** via
  [`rabits/ha-ef-ble`](https://github.com/rabits/ha-ef-ble) +
  [`rabits/ef-ble-reverse`](https://github.com/rabits/ef-ble-reverse). It decodes per-pack SoC/power/ temp and port
  power for the DPU.
- **Why not for alarms:** BLE is unsuitable as a *primary/alarm* source for four reasons:
  - It allows a single connection: the EcoFlow phone app and the add-on cannot both connect.
  - It is RF/range-bound.
  - It is firmware-fragile: a FW update can silently break decoding.
  - Critically for SHP2, it only exposes per-circuit channels, **not** the `backupIncreInfo`
    aggregate the floor/SoC/runway alarms depend on. Re-summing channels reintroduces the exact
    over/under-count we engineered against.

## What this probe answers (the decision gates)
1. **Stability** — over a continuous 24–48 h read, what is the disconnect / `unavailable` rate?
2. **Contention** — when you open the EcoFlow phone app, does the BLE read starve (it shares the one
   allowed BLE connection)? How long until it recovers?
3. **Field coverage** — does the decoded field set actually cover what we'd cross-check (per-pack SoC,
   pack power, AC/MPPT port power, runtime)?
4. **Self-consistency** — do BLE values track the cloud values field-by-field (shadow comparison)?
5. **SHP2 only:** can per-circuit BLE channels faithfully reconstruct `backupIncreInfo`? (Expected: **no.**
   If it can't, SHP2 BLE stays diagnostic-only and never touches an alarm input.)

## Hardware
- **DPU (start here):** You need a BLE radio within range of one DPU. If a DPU is close enough, use
  the Home Assistant host's built-in BLE (a Raspberry Pi has one). Otherwise put an
  **ESP32 BLE proxy** (ESPHome `bluetooth_proxy`) near the unit.
- **SHP2 (later, optional):** The SHP2 is a high-bandwidth BLE peer, and plain ESPHome proxies drop
  packets. The `ha-ef-ble` maintainer recommends an **Ethernet-backed ESP32** proxy, the Waveshare
  ESP32-S3-ETH (`ha-ef-ble` issue #221). SHP2 BLE must also be manually enabled via the panel's
  physical IoT button.

## Procedure (read-only, shadow)
1. **Provision once (the residual cloud dependency):** Obtain your EcoFlow account `userId`. Take it
   from the EcoFlow app's MMKV store, or log into the EcoFlow site → `data.user.userId`.
   - **Result:** The local BLE key is derived as `md5(userId + deviceSN)`. After this the BLE
     session is fully local.
   - *Note: "cloud-free" is true at runtime only — provisioning still needs a one-time cloud login.*
2. **Stand up `rabits/ha-ef-ble`** (HACS custom integration) OR a standalone `ef-ble-reverse`
   harness. Point it at **one DPU**, in read-only mode. Do not enable any control entities.
3. **Run continuously for 24–48 h.** Log connect/disconnect events, `unavailable` windows, and the
   decoded fields + their values at ~1-min cadence.
4. **Test the contention:** At a known time, open the EcoFlow phone app for ~5 min, then close it.
   - **While it is open,** note how the BLE read behaves. Expect it to starve.
   - **After you close it,** note how fast the read recovers.
5. **Compare in shadow:** Line up BLE per-pack SoC / pack power against the add-on's cloud-derived
   values for the same timestamps. Quantify the divergence.
6. **Decide at the gate:** Proceed to a shadow-mode adapter **only if** all three hold. Otherwise
   stop: BLE is not viable here.
   - The DPU read is stable (low disconnect rate).
   - It is self-consistent with cloud (small, explainable divergence).
   - It survived the contention test acceptably.

## Integration seam (only after the gate passes)
- Emit raw maps keyed in the exact REST dot-keys the projectors read (`hs_yj751_pd_appshow_addr.*`,
  `hs_yj751_bms_slave_addr.{1..5}.*`). Feed them via
  `SnapshotStore.mergeDeviceQuota(sn, partial, 'local_ble')` (`server/src/snapshot.ts`) into a
  **parallel/shadow channel only**.
- Widen two types to carry `'local_ble'`, so the source is explicit and never silently coerced into
  `'rest'`/`'mqtt'`:
  - the `'rest' | 'mqtt'` source type: `SnapshotStore.lastSourceBySn`, and the `source` parameter of
    `setDeviceQuota`/`mergeDeviceQuota`;
  - the alert enrichment's `lastSource` (`alertMonitor.ts`).
- Run shadow mode for a sustained period. The alarm engine keeps consuming **cloud only**. Compare
  field-by-field and log divergences.

## Hard rules (non-negotiable for this alarm system)
- BLE is **diagnostic / secondary only**. It must **never** overwrite or satisfy an alarm input on
  its own.
- A **RED alarm is never suppressed** by a local-only read.
- SHP2 aggregate fields (`backupIncreInfo.*`) stay **cloud-authoritative** unless the probe
  conclusively proves faithful BLE reconstruction. It almost certainly won't.
- A self-consistency / coherence guard must **fail CLOSED to cloud**. A broken/forked BLE decode
  (e.g. after a firmware update) degrades to "no local cross-check," never to a bad value the alarm
  trusts.
- The cloud source remains the validated alarm authority throughout.

## Relationship to the resilience track (shipped separately)
What shipped for the recurring "cloud-offline" pain is **not** BLE, because the documented root cause is an EcoFlow
cloud *session* wedge, not radio loss.

- **Outage label:** The cloud-wedge-vs-real-outage classification (LAN reachability via HA ping
  sensors) labels a device's offline alert. It does so only while `ECOFLOW_DEVICE_REACHABILITY` maps
  that device to a ping sensor. It restores nothing. See
  [Cloud-wedge vs. real-outage classification](reference/02-1-cloud-protocol-and-snapshot.md#cloud-wedge-vs-real-outage-classification-devicelinkts)
  in the engineering reference.
- **BLE's role:** BLE here only adds an optional, cloud-independent **cross-check** for the DPUs if
  you want one.
- **Later remedies:** Later releases address the same cause directly.
  - The cloud-session self-heal (v1.76.0, `sessionSelfHeal.ts`) rebuilds the add-on's own MQTT
    session when message rates collapse.
  - Since v1.166.0 a telemetry-blind episode is remediated first (`blindRemediation.ts`). It alarms
    only if the remedy fails within a hard deadline, or at once when no rebuild is available.
  - Since v1.230.1 up to three more rebuilds a day are tried beside that alarm.
- **While a Core stays offline** in the cloud, what the panel reads of its slot stands in for it:
  the pool, its solar, one temperature and its error code. The Core's cells are not read.
