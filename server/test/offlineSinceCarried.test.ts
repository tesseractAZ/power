/**
 * v1.187.10 — the offline hint carries how long the device was already listed offline before the
 * restart, from the add-on's persisted record.
 *
 * The v1.187.1 wording for a device with no data this session took its age from
 * SnapshotStore.firstListedAt, which is per process: five hours after the 2026-10-03 12:08 restart
 * the Smart Generator, WAVE 2 and a DELTA 3 Plus read "listed it offline since the add-on's first
 * device list (5 h ago); how long before that, and why, is not known here", while
 * /api/repair-issues had them first seen offline 104, 104 and 89 days earlier
 * (repair-first-seen.json). That record is now kept by the alert monitor on every evaluation —
 * stamped on the first offline listing, cleared only by an ONLINE listing, persisted on either
 * change — and the hint reads it when it predates this process: "listed it offline since at least
 * 104 d ago (first seen offline before the add-on's last restart, and not seen online since)".
 * (The alert-onset sidecar is not used: it drops entries older than 7 days at load.)
 * Id, severity, priority and annunciation are unchanged. Test serials are placeholders.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert, ConnectivityContext } from '../src/alerts.js';
import type { DeviceSnapshot } from '../src/snapshot.js';

const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

const DAY = 86_400_000;
const WAVE = 'WAVEXXX00XXX0001';
const GEN = 'GENEXXX00XXX0001';
const SPARE_LIKE = 'COREXXX00XXX0009';

const tmp = mkdtempSync(join(tmpdir(), 'ef-offline-since-'));
const FIRST_SEEN = join(tmp, 'repair-first-seen.json');
// The record from before "the restart": WAVE first seen offline 104 days ago.
const SEEDED_AT = Date.now() - 104 * DAY;
writeFileSync(FIRST_SEEN, JSON.stringify({ [`cloud-offline-${WAVE}`]: SEEDED_AT, 'wash-panels': Date.now() - DAY }));
process.env.REPAIR_FIRST_SEEN_PATH = FIRST_SEEN;
process.env.DB_PATH = join(tmp, 'ecoflow.db');
process.env.ALERT_EVAL_MS = '100';
process.env.ALERT_FEED_BUDGET_MS = '60';
process.env.ALERT_DEBOUNCE_MS = '0';
process.env.NOTIFY_QUIET_HOURS = '';
process.env.NOTIFY_STATE_PATH = join(tmp, 'notify-state.json');
process.env.DIGEST_STATE_PATH = join(tmp, 'digest.json');
process.env.CLEARED_LOG_PATH = join(tmp, 'cleared.json');
process.env.ALERT_ONSET_PATH = join(tmp, 'alert-onset.json');
process.env.IDLE_POOL_STATE_PATH = join(tmp, 'idle-pool.json');
process.env.VDIFF_KNEE_STATE_PATH = join(tmp, 'knee.json');
process.env.DEFECTIVE_PACK_LATCH_PATH = join(tmp, 'latch.json');
delete process.env.NOTIFY_CHANNEL;
delete process.env.SUPERVISOR_TOKEN;
delete process.env.NOTIFY_RESOLVED;

// v1.191.0 — imported after the environment is set: the stub's import chain now reaches config.ts
// (aggregator.ts → siteTime.ts), which reads DB_PATH once when it loads.
const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const repair = await import('../src/repairIssues.js');
const { computeAlerts } = await import('../src/alerts.js');
const { startAlertMonitor } = await import('../src/alertMonitor.js');
const { SnapshotStore } = await import('../src/snapshot.js');

const persisted = (): Record<string, number> => (existsSync(FIRST_SEEN) ? JSON.parse(readFileSync(FIRST_SEEN, 'utf8')) : {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(10);
  }
}

/* ── the hint ──────────────────────────────────────────────────────────── */

const dev = (sn: string, over: Partial<DeviceSnapshot> = {}) =>
  ({ sn, deviceName: 'WAVE 2', productName: 'WAVE 2', online: false, lastUpdated: 0, ...over } as DeviceSnapshot);
const hint = (offlineSinceMs: number | null, firstListedAtMs: number | null) => {
  const now = Date.now();
  return computeAlerts({ [WAVE]: dev(WAVE) }, {
    lastDeviceListAttemptAt: now, lastDeviceListSuccessAt: now,
    perDevice: new Map([[WAVE, { mqttCount: 0, firstListedAtMs, offlineSinceMs }]]),
  }).find((a) => a.id === `offline-${WAVE}`)!;
};

test('★★★ a stamp from before this process: "since at least 104 d ago", not "since the add-on\'s first device list"', () => {
  const a = hint(Date.now() - 104 * DAY, Date.now() - 5 * 3_600_000);
  assert.match(a.detail, /EcoFlow Cloud has listed it offline since at least 104 d ago \(first seen offline before the add-on's last restart, and not seen online since\); why is not known here\. If the device is meant to be on, check its power and its Wi-Fi\.$/, a.detail);
  assert.doesNotMatch(a.detail, /first device list|how long before that/);
  assert.equal(a.severity, 'info', 'unchanged');
  assert.equal(a.priority, 'low', 'unchanged');
  assert.equal(a.annunciate, undefined, 'unchanged');
});

test('★★ a stamp taken in THIS process (at or after its first listing) says nothing new: the v1.187.1 wording stands', () => {
  const listed = Date.now() - 5 * 3_600_000;
  assert.match(hint(listed, listed).detail, /since the add-on's first device list \(5 h ago\); how long before that, and why, is not known here\./);
  assert.match(hint(listed + 60_000, listed).detail, /since the add-on's first device list/);
  assert.match(hint(null, listed).detail, /since the add-on's first device list/);
});

test('★ no listing time but a stamp: the stamp is used', () => {
  assert.match(hint(Date.now() - 3 * DAY, null).detail, /since at least 3 d ago/);
});

test('★★★ v1.216.7 (F13) "at least" rounds DOWN: 61 d 18 h is "at least 61 d", never 62', () => {
  // Live 2026-12-15: the gap began Oct 15 01:54; at 20:12 Dec 15 that is 61 d 18 h 18 min, printed "at least 62 d ago".
  const H = 3_600_000;
  const MIN = 60_000;
  assert.match(hint(Date.now() - (61 * DAY + 18 * H + 18 * MIN), null).detail, /listed it offline since at least 61 d ago \(first seen offline/);
  // Every step floors: 47 h 50 min is "47 h" (fmtAge rounded it to 48 h, then "2 d"); 1 h 59 min is "1 h"; 89.5 s is "89s".
  assert.match(hint(Date.now() - (47 * H + 50 * MIN), null).detail, /since at least 47 h ago/);
  assert.match(hint(Date.now() - (119 * MIN + 30_000), null).detail, /since at least 1 h ago/);
  assert.match(hint(Date.now() - 89_500, null).detail, /since at least 89s ago/);
});

/* ── the record ────────────────────────────────────────────────────────── */

test('★★★ the record survives a restart (loaded from the sidecar at boot)', () => {
  assert.equal(repair.cloudOfflineFirstSeenAt(WAVE), SEEDED_AT);
});

test('★★★ stamped on the first offline listing, kept while offline or ABSENT, cleared only by an ONLINE listing — persisted each change', () => {
  const t0 = Date.now();
  repair.syncCloudOfflineFirstSeen({ [GEN]: { sn: GEN, online: false } }, t0);
  assert.equal(repair.cloudOfflineFirstSeenAt(GEN), t0);
  assert.equal(persisted()[`cloud-offline-${GEN}`], t0, 'persisted');
  repair.syncCloudOfflineFirstSeen({ [GEN]: { sn: GEN, online: false } }, t0 + 60_000);
  assert.equal(repair.cloudOfflineFirstSeenAt(GEN), t0, 'never restamped while offline');
  repair.syncCloudOfflineFirstSeen({}, t0 + 120_000);
  assert.equal(repair.cloudOfflineFirstSeenAt(GEN), t0, 'absence from a list is no evidence the outage ended');
  repair.syncCloudOfflineFirstSeen({ [GEN]: { sn: GEN } }, t0 + 150_000);
  assert.equal(repair.cloudOfflineFirstSeenAt(GEN), t0, 'an unknown online flag is no evidence either');
  repair.syncCloudOfflineFirstSeen({ [GEN]: { sn: GEN, online: true } }, t0 + 180_000);
  assert.equal(repair.cloudOfflineFirstSeenAt(GEN), null, 'listed online: cleared');
  assert.equal(persisted()[`cloud-offline-${GEN}`], undefined, 'and the clear is persisted — a restart cannot bring the old stamp back');
  repair.syncCloudOfflineFirstSeen({ [GEN]: { sn: GEN, online: false } }, t0 + 240_000);
  assert.equal(repair.cloudOfflineFirstSeenAt(GEN), t0 + 240_000, 'the next outage starts fresh');
});

test('★★ the repair fetch never clears a cloud-offline stamp on absence — only an online listing does', () => {
  const ctx = (devices: Record<string, unknown>) => ({ devices: devices as never, alerts: [], degradation: null, soiling: null, equipmentHealth: null, forecastSkill: null });
  repair.computeRepairIssues(ctx({}));
  assert.equal(repair.cloudOfflineFirstSeenAt(WAVE), SEEDED_AT, 'a fetch on an empty (boot) map keeps it');
  const listed = { sn: GEN, deviceName: 'Generator', productName: 'Smart Generator', online: false, lastUpdated: 0 };
  const kept = repair.cloudOfflineFirstSeenAt(GEN);
  assert.ok(kept != null, 'precondition: the previous test left GEN stamped');
  const card = repair.computeRepairIssues(ctx({ [GEN]: listed })).issues.find((i) => i.id === `cloud-offline-${GEN}`)!;
  assert.equal(card.firstSeenAt, kept, 'the card reports the stamp the monitor keeps');
  repair.computeRepairIssues(ctx({ [GEN]: { ...listed, online: true } }));
  assert.equal(repair.cloudOfflineFirstSeenAt(GEN), null, 'listed online at a fetch: cleared');
  assert.equal(persisted()[`cloud-offline-${GEN}`], undefined, 'and persisted');
});

test('a bench spare is never stamped (its offline state is expected, as the repair card skips it)', async () => {
  const { setLastKnownHomeRoster } = await import('../src/shp2Membership.js');
  setLastKnownHomeRoster(null);
  const { benchSpareSns } = await import('../src/shp2Membership.js');
  const spare = benchSpareSns()[0];
  assert.ok(spare != null, 'precondition: the safety-floor literal names a bench spare');
  repair.syncCloudOfflineFirstSeen({ [spare]: { sn: spare, online: false }, [SPARE_LIKE]: { sn: SPARE_LIKE, online: false } });
  assert.equal(repair.cloudOfflineFirstSeenAt(spare), null);
  assert.ok(repair.cloudOfflineFirstSeenAt(SPARE_LIKE) != null, 'a non-spare is');
});

/* ── through the real alert monitor ────────────────────────────────────── */

test('★★★ end to end: the monitor reads the persisted stamp into the hint, and an online listing clears it on disk', { timeout: 30_000 }, async () => {
  repair.resetRepairFirstSeenForTesting();
  repair.reloadRepairFirstSeenForTesting(); // as at boot: WAVE's stamp is back from the sidecar if still on disk
  if (repair.cloudOfflineFirstSeenAt(WAVE) == null) {
    writeFileSync(FIRST_SEEN, JSON.stringify({ ...persisted(), [`cloud-offline-${WAVE}`]: SEEDED_AT }));
    repair.reloadRepairFirstSeenForTesting();
  }
  const store = new SnapshotStore();
  store.setDeviceList([{ sn: WAVE, deviceName: 'WAVE 2', productName: 'WAVE 2', online: 0 } as never]);
  store.markFirstPollSettled();
  const logs: string[] = [];
  const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m) => logs.push(m), () => {}, {
    analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : []) } as any,
    stormPrep: async () => [],
    captureLrFeatures: (async () => null) as any,
    send: (async () => {}) as any,
  });
  const onScreen = (id: string) => ((store.get().alerts ?? []) as Alert[]).find((a) => a.id === id);
  try {
    await until(() => onScreen(`offline-${WAVE}`) != null, 5_000, 'the offline alert');
    assert.match(onScreen(`offline-${WAVE}`)!.detail, /listed it offline since at least 104 d ago \(first seen offline before the add-on's last restart/);
    // The device comes back: the next evaluation clears the stamp, on disk too.
    (store.get().devices as Record<string, DeviceSnapshot>)[WAVE].online = true;
    await until(() => persisted()[`cloud-offline-${WAVE}`] == null, 5_000, 'the persisted clear');
    assert.equal(repair.cloudOfflineFirstSeenAt(WAVE), null);
  } finally {
    mon.stop();
  }
});

/* ── v1.216.7: a Core the panel lists in a connected slot ─────────────────────────────────────── */

const PANEL = 'PANEXXX00XXX0001';
const PANEL_B = 'PANEXXX00XXX0002';
const WIRED = 'COREXXX00XXX0001';
const READ_HINT = /why is not known here\. A panel lists it in a connected slot and still reads that slot \(state of charge, watts, temperature\); its own telemetry is what is missing\. If it is meant to report on its own, check its Wi-Fi\.$/;
const LISTED_HINT = /why is not known here\. A panel listed it in a connected slot at that panel's last report, but the panel's reading is not current, so there is no current reading of that slot either\. If the device is meant to be on, check its power and its Wi-Fi\.$/;
/** A panel listing WIRED in slot 1. Fresh by default (listed online, a quota just now, no replay): shp2ReadbackFresh. */
const panel = (connected: boolean, over: Partial<DeviceSnapshot> = {}, sn = PANEL) => ({
  sn, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true, lastUpdated: Date.now(), lastQuotaAtMs: Date.now(),
  projection: { kind: 'shp2', pairedCircuits: [], circuits: [], sources: [{ slot: 1, sn: WIRED, isConnected: connected, hwConnect: connected }] },
  ...over,
} as unknown as DeviceSnapshot);
/** The whole alert set for WIRED (no data this session, listed offline for 62 days) beside these panels. `extra`: more of the
 *  connectivity context (a standing pool-out episode). */
const alertsWith = (panels: DeviceSnapshot[], extra: Partial<ConnectivityContext> = {}) => {
  const now = Date.now();
  const core = dev(WIRED, { deviceName: 'Core 1', productName: 'DELTA Pro Ultra' });
  return computeAlerts({ [WIRED]: core, ...Object.fromEntries(panels.map((p) => [p.sn, p])) }, {
    lastDeviceListAttemptAt: now, lastDeviceListSuccessAt: now,
    perDevice: new Map([[WIRED, { mqttCount: 0, firstListedAtMs: now - 3_600_000, offlineSinceMs: now - 62 * DAY }]]),
    ...extra,
  });
};
const coreHintWith = (panels: DeviceSnapshot[], extra: Partial<ConnectivityContext> = {}) =>
  alertsWith(panels, extra).find((a) => a.id === `offline-${WIRED}`)!;
const coreHint = (connected: boolean, over: Partial<DeviceSnapshot> = {}) => coreHintWith([panel(connected, over)]);

test('★★ v1.216.7: a Core a panel whose reading is current lists in a connected slot is read through it — the hint names its own telemetry, not its power', () => {
  const a = coreHint(true);
  assert.ok(a, 'the offline alert is raised');
  assert.match(a.detail, /since at least 62 d ago /, a.detail);
  assert.match(a.detail, READ_HINT, a.detail);
  assert.doesNotMatch(a.detail, /check its power/);
});

test('★ v1.216.7: the same Core in a slot the panel reports NOT connected keeps the power-and-Wi-Fi hint', () => {
  const a = coreHint(false);
  assert.ok(a, 'the offline alert is raised');
  assert.match(a.detail, /why is not known here\. If the device is meant to be on, check its power and its Wi-Fi\.$/, a.detail);
  assert.doesNotMatch(a.detail, /connected slot/);
});

test('★★★ v1.216.7 (review): a panel whose reading is NOT current — listed offline, a stale quota, a cloud replay — is not said to read the slot, and the power check stays', () => {
  const H = 3_600_000;
  const cases: Array<[string, Partial<DeviceSnapshot>]> = [
    // The panel listed offline 3 h ago: its projection, slot 1 connected, is kept (snapshot.setDeviceList / setDeviceOnline).
    ['listed offline', { online: false, lastQuotaAtMs: Date.now() - 3 * H }],
    // Listed online, the last quota older than SHP2_READBACK_STALE_MS (5 min).
    ['stale quota', { online: true, lastQuotaAtMs: Date.now() - 6 * 60_000 }],
    // Listed online with a quota just now, but the cloud is replaying its last payload (shp2Shadow).
    ['cloud replay', { online: true, lastQuotaAtMs: Date.now(), contentStaleSinceMs: Date.now() - 10 * 60_000 }],
    // Listed online, no quota this session at all.
    ['no quota', { online: true, lastQuotaAtMs: undefined }],
  ];
  const fresh = coreHint(true);
  for (const [what, over] of cases) {
    const a = coreHint(true, over);
    assert.ok(a, `${what}: the offline alert is raised`);
    assert.doesNotMatch(a.detail, /still reads that slot/, `${what}: ${a.detail}`);
    assert.match(a.detail, /check its power and its Wi-Fi\.$/, `${what}: ${a.detail}`);
    assert.match(a.detail, LISTED_HINT, `${what}: ${a.detail}`);
    // Text only: the alert is the same alert.
    for (const k of ['id', 'severity', 'priority', 'category', 'title', 'annunciate'] as const) assert.equal(a[k], fresh[k], `${what}: ${k}`);
    assert.deepEqual(a.facts, fresh.facts, `${what}: facts`);
  }
});

test('★★ v1.216.7 (review): two panels list the Core — a current one reads it; a frozen listing alone does not', () => {
  const H = 3_600_000;
  const frozen = panel(true, { online: false, lastQuotaAtMs: Date.now() - 3 * H }, PANEL);
  const live = panel(true, {}, PANEL_B);
  assert.match(coreHintWith([frozen, live]).detail, READ_HINT, 'the current listing is the one read (connectedSourceListings: a fresh panel first)');
  assert.match(coreHintWith([live, frozen]).detail, READ_HINT, 'whatever the device map order');
  // The current panel reports the slot NOT connected; only the frozen panel still lists it.
  const liveNotListing = panel(false, {}, PANEL_B);
  assert.match(coreHintWith([frozen, liveNotListing]).detail, LISTED_HINT);
});

test('★ v1.216.7 (review): no panel at all (a panel-less install) — the power-and-Wi-Fi hint, no slot named', () => {
  const a = coreHintWith([]);
  assert.match(a.detail, /why is not known here\. If the device is meant to be on, check its power and its Wi-Fi\.$/, a.detail);
  assert.doesNotMatch(a.detail, /connected slot/);
});

test('★★★ v1.216.7 (review) panelSlotReadings: a listing is "read" only on a panel shp2ReadbackFresh passes, at the 5-min edge too', async () => {
  const { panelSlotReadings, offlinePanelSlotHint } = await import('../src/alerts.js');
  const { SHP2_READBACK_STALE_MS } = await import('../src/shp2Membership.js');
  const now = 1_800_000_000_000;
  const at = (over: Partial<DeviceSnapshot>, connected = true) => panelSlotReadings({ [PANEL]: panel(connected, over) }, now);
  assert.equal(at({ lastQuotaAtMs: now }).get(WIRED), 'read');
  assert.equal(at({ lastQuotaAtMs: now - SHP2_READBACK_STALE_MS }).get(WIRED), 'read', 'exactly at the edge: still fresh');
  assert.equal(at({ lastQuotaAtMs: now - SHP2_READBACK_STALE_MS - 1 }).get(WIRED), 'listed', 'one ms past it: not current');
  assert.equal(at({ lastQuotaAtMs: now, online: false }).get(WIRED), 'listed');
  assert.equal(at({ lastQuotaAtMs: now, contentStaleSinceMs: now - 1 }).get(WIRED), 'listed');
  assert.equal(at({ lastQuotaAtMs: now }, false).has(WIRED), false, 'not connected: not listed at all');
  assert.equal(panelSlotReadings({}, now).size, 0, 'no panel: nothing');
  assert.equal(offlinePanelSlotHint(undefined), ' If the device is meant to be on, check its power and its Wi-Fi.');
  assert.match(offlinePanelSlotHint('read'), /still reads that slot/);
  assert.doesNotMatch(offlinePanelSlotHint('listed'), /still reads that slot/);
  assert.match(offlinePanelSlotHint('listed'), /check its power and its Wi-Fi\.$/);
});

/* ── (final review) a slot with no hardware link, or a panel with a standing pool-out episode, is not "read" ─────────────
 * Slot membership (isConnected) and the panel's freshness do not show that a Core is behind the slot delivering. On a slot
 * the panel reports with no hardware link (computeAlerts raises shp2-src-hw-<slot> for it in the same set), or on a panel
 * whose pool has a Core out (2026-11-14: a slot listed connected, no error code, 0 W for 44.5 h), the hint does not say the
 * panel reads the slot or that only the Core's own telemetry is missing, and keeps the power check. Fresh and not-current
 * panels alike: the generic sentence. */

const GENERIC_HINT = /why is not known here\. If the device is meant to be on, check its power and its Wi-Fi\.$/;
/** A panel listing WIRED in slot 1 as connected, but with no hardware link (`hwConnect` false). Fresh by default. */
const unlinked = (over: Partial<DeviceSnapshot> = {}, sn = PANEL) => {
  const p = panel(true, over, sn) as unknown as { projection: Record<string, unknown> };
  return { ...p, projection: { ...p.projection, sources: [{ slot: 1, sn: WIRED, isConnected: true, hwConnect: false }] } } as unknown as DeviceSnapshot;
};
/** A standing "Core out of the backup pool" episode on each named panel, as the store hands it over (poolOutAlerts). */
const poolOut = (...sns: string[]): NonNullable<ConnectivityContext['poolOutBySn']> => new Map(sns.map((sn) => [sn, {
  severity: 'warning' as const, title: 'Core out of the backup pool', fault: 'out-1', detail: 'A Core is out of the pool.', spoken: 'A Core is out of the pool.', facts: [], card: null,
}]));
/** The panel states the hint is judged on: current (fresh) and three that are not. */
const PANEL_STATES: Array<[string, Partial<DeviceSnapshot>]> = [
  ['fresh panel', {}],
  ['panel listed offline', { online: false, lastQuotaAtMs: Date.now() - 3 * 3_600_000 }],
  ['stale quota', { online: true, lastQuotaAtMs: Date.now() - 6 * 60_000 }],
  ['cloud replay', { online: true, lastQuotaAtMs: Date.now(), contentStaleSinceMs: Date.now() - 10 * 60_000 }],
];

test('★★★ (final review) a slot the panel shows connected with NO hardware link: the Core is not said to be read there — the power-and-Wi-Fi hint, fresh panel or not', () => {
  const read = coreHint(true);
  assert.match(read.detail, READ_HINT, 'control: the same slot WITH a hardware link on a fresh panel is read');
  for (const [what, over] of PANEL_STATES) {
    const all = alertsWith([unlinked(over)]);
    const a = all.find((x) => x.id === `offline-${WIRED}`)!;
    assert.ok(a, `${what}: the offline alert is raised`);
    assert.doesNotMatch(a.detail, /still reads that slot|own telemetry is what is missing|connected slot/, `${what}: ${a.detail}`);
    assert.match(a.detail, GENERIC_HINT, `${what}: ${a.detail}`);
    // Text only: the alert is the same alert.
    for (const k of ['id', 'severity', 'priority', 'category', 'title', 'annunciate'] as const) assert.equal(a[k], read[k], `${what}: ${k}`);
    assert.deepEqual(a.facts, read.facts, `${what}: facts`);
  }
  // On the fresh panel the same set carries the panel's own word for that slot: connected, no hardware link.
  const fresh = alertsWith([unlinked()]);
  assert.match(fresh.find((x) => x.id === 'shp2-src-hw-1')?.detail ?? '', /shows connected but no hardware link/, 'premise: the source-link alert stands beside it');
});

test('★★★ (final review) a panel with a standing pool-out episode: a Core it lists is not said to be read there — the power-and-Wi-Fi hint, fresh panel or not', () => {
  const read = coreHint(true);
  for (const [what, over] of PANEL_STATES) {
    const all = alertsWith([panel(true, over)], { poolOutBySn: poolOut(PANEL) });
    assert.ok(all.some((x) => x.id === 'shp2-pool-out'), `${what}: premise: the pool-out alarm stands in the same set`);
    const a = all.find((x) => x.id === `offline-${WIRED}`)!;
    assert.ok(a, `${what}: the offline alert is raised`);
    assert.doesNotMatch(a.detail, /still reads that slot|own telemetry is what is missing|connected slot/, `${what}: ${a.detail}`);
    assert.match(a.detail, GENERIC_HINT, `${what}: ${a.detail}`);
    for (const k of ['id', 'severity', 'priority', 'category', 'title', 'annunciate'] as const) assert.equal(a[k], read[k], `${what}: ${k}`);
    assert.deepEqual(a.facts, read.facts, `${what}: facts`);
  }
  // An episode on ANOTHER panel, or none standing (the store hands over a map on every pass, empty most of the time): the
  // fresh panel still reads the slot.
  assert.match(coreHintWith([panel(true)], { poolOutBySn: poolOut(PANEL_B) }).detail, READ_HINT);
  assert.match(coreHintWith([panel(true)], { poolOutBySn: new Map() }).detail, READ_HINT);
  // A not-current panel with no episode keeps its own sentence.
  assert.match(coreHintWith([panel(true, { online: false, lastQuotaAtMs: Date.now() - 3 * 3_600_000 })], { poolOutBySn: new Map() }).detail, LISTED_HINT);
});

test('★★ (final review) panelSlotReadings: no hardware link, or a pool-out panel, leaves the Core out — at any freshness', async () => {
  const { panelSlotReadings } = await import('../src/alerts.js');
  const now = 1_800_000_000_000;
  const freshOver = { lastQuotaAtMs: now };
  const staleOver = { lastQuotaAtMs: now, online: false };
  assert.equal(panelSlotReadings({ [PANEL]: unlinked(freshOver) }, now).has(WIRED), false, 'no hardware link, fresh');
  assert.equal(panelSlotReadings({ [PANEL]: unlinked(staleOver) }, now).has(WIRED), false, 'no hardware link, not current');
  assert.equal(panelSlotReadings({ [PANEL]: panel(true, freshOver) }, now, new Set([PANEL])).has(WIRED), false, 'pool-out, fresh');
  assert.equal(panelSlotReadings({ [PANEL]: panel(true, staleOver) }, now, new Set([PANEL])).has(WIRED), false, 'pool-out, not current');
  assert.equal(panelSlotReadings({ [PANEL]: panel(true, freshOver) }, now, new Set([PANEL_B])).get(WIRED), 'read', 'an episode on another panel');
  assert.equal(panelSlotReadings({ [PANEL]: panel(true, freshOver) }, now, new Set()).get(WIRED), 'read', 'no episode');
  assert.equal(panelSlotReadings({ [PANEL]: panel(true, staleOver) }, now, new Set()).get(WIRED), 'listed', 'no episode, not current');
});
