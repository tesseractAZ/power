/**
 * v1.229.2 — what is news to the house (voiceNews.ts).
 *
 * The case: the panel is listed offline for some seconds, and the speakers announce a new warning, in the words of another one (a Core silent for
 * months), and then a critical that has stood for days, as new. The first part plays that evening and its relatives through the whole house
 * (helpers/wholeHouse.ts: the shipped store, alert monitor and broadcast monitor in a process of their own); the second the rules one by one;
 * the third, on the broadcast monitor alone, what is not said of a critical that nobody has read as over.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import type { Alert } from '../src/alerts.js';
import type { DeviceSnapshot } from '../src/snapshot.js';
import type { SeenCritical } from '../src/voiceNews.js';
import { night, type NightStep } from './helpers/wholeHouse.js';
import * as SW from './helpers/panelSlotTempWorld.js';

/* ── environment: set BEFORE any src module is loaded ── */
const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-voice-news-'));
Object.assign(process.env, {
  DB_PATH: resolve(ROOT, 'ecoflow.db'), BROADCAST_RED_REPLAY_STATE_PATH: resolve(ROOT, 'red-replay.json'), ALERT_ONSET_PATH: resolve(ROOT, 'onset.json'),
  REPAIR_FIRST_SEEN_PATH: resolve(ROOT, 'first-seen.json'), SUPERVISOR_TOKEN: 'test-token',
  BROADCAST_ENABLED: 'true', BROADCAST_TARGETS: 'media_player.alpha', BROADCAST_SIP_TARGETS: '', BROADCAST_ANNOUNCE_VOLUME: 'standing',
  BROADCAST_MIN_SEVERITY: 'warning', BROADCAST_QUIET_HOURS: '', BROADCAST_BILINGUAL: 'true', BROADCAST_WYOMING_VOICE_ES: 'es_MX-made-up', BROADCAST_END_OF_MESSAGE: 'false', BROADCAST_REPEAT: '1',
  BROADCAST_LEAD_SILENCE_MS: '0', BROADCAST_ANNOUNCE_RETRIES: '0', BROADCAST_HEALTH_PROBE_MS: '3600000',
});
const V = await import('../src/voiceNews.js');
const B = await import('../src/broadcast.js');
const M = await import('../src/alertMonitor.js');
const O = await import('../src/alertOnset.js');
const P = await import('../src/panelSlotTemp.js');
const R = await import('../src/repairIssues.js');
const { pickPrimaryAlert, buildAlertMessage } = await import('../src/ttsService.js');
const { alertFingerprint } = await import('../src/redReplayGate.js');
const { generateAudioAssets } = await import('../src/audioAssets.js');
const { pcmToWav } = await import('../src/wyomingTts.js');

const S = 1_000, MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T = { timeout: 120_000 };

/* ═════════════ 1. the whole house ═════════════ */

const CLEARED = 'The critical alarm has cleared. Earlier warnings remain active.';
const WHAT: ReadonlyArray<[RegExp, string]> = [
  [/ Reminder\. Energy source error/, 'reminder'], [/Energy source error/, 'the slot'], [/Core three\. Device offline/, 'Core 3'], [/House Panel is flagged offline/, 'the panel'],
  [/Alarm system is blind/, 'blind'], [/grid presence unconfirmed/, 'the panel is dark'], [/^All clear\./, 'all clear'], [/cells overheating/, 'the hot cells'],
];
/** What was spoken, and pushed, from one minute up to another. `since`: how long the three Cores have been listed offline (null: as the night finds them).
 *  Each list of steps is a process of its own: between two of them the add-on is restarted. */
function evening(since: number | null, ...runs: NightStep[][]) {
  const dir = mkdtempSync(join(tmpdir(), 'ef-voice-house-'));
  try {
    if (since != null) {
      writeFileSync(join(dir, 'repair-first-seen.json'), JSON.stringify(Object.fromEntries([1, 2, 3].map((k) => [`${R.CLOUD_OFFLINE_REPAIR_PREFIX}COREXXX00XXX000${k}`, since]))));
    }
    const all = runs.map((steps) => night({ dir, reserve: 10, steps, env: { BROADCAST_MIN_SEVERITY: 'warning' } }));
    const e = { heard: all.flatMap((r) => r.heard), pushed: all.flatMap((r) => r.pushed), log: all.flatMap((r) => r.log) };
    assert.deepEqual(all.flatMap((r) => r.unhandled), []);
    return {
      said: (from: number, to: number) => e.heard.filter((h) => h.min >= from && h.min < to).map((h) => WHAT.find(([re]) => re.test(h.words))?.[1] ?? h.words),
      at: (words: RegExp) => e.heard.filter((h) => words.test(h.words)).map((h) => Math.floor(h.min)),
      pushed: (from: number, to: number) => e.pushed.filter((h) => h.min >= from && h.min < to).map((h) => h.title.replace(/^Power · /, '')),
      logged: (re: RegExp) => e.log.filter((l) => re.test(l)).length,
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const MONTHS_AGO = Date.UTC(2026, 9, 1, 8, 0); // the rig's night is in December
// v1.230.0 — a silent Core that the panel reads in its slot is an advisory. Core 3's slot reads as not connected: it is the warning that stands.
const DARK: NightStep = { min: 20, pool: 60, slotCode: 0, cores: 'dark', slot3: 'out' };
const FLIP = { atS: 14, forS: 8 };

test('★★★ THE CASE: three Cores silent for months, a slot in fault, and the panel gone from the cloud for some seconds: not a word; gone for two minutes, a push; for eight, "Alarm system is blind"; and the fault over, that it has cleared', T, () => {
  const e = evening(MONTHS_AGO, [
    DARK, { min: 30, slotCode: 63 },
    { min: 10, flip: FLIP },
    { min: 2, panel: 'offline' }, { min: 8, panel: 'ok' },
    { min: 8, panel: 'offline' }, { min: 12, panel: 'ok' },
    { min: 10, slotCode: 0 },
  ]);
  assert.deepEqual(e.said(0, 50), ['Core 3', 'the slot'], 'control: each announced once, when it came');
  assert.equal(e.logged(/^50\.\d broadcast: shp2-src-err-1 .* is out of sight, not over/), 1, 'control: the alert monitor did look in those seconds');
  assert.deepEqual([e.said(50, 60), e.pushed(50, 60)], [[], []], '★★★ "Core one. Device offline", and then the fault a second time');
  assert.deepEqual(e.said(60, 70), [], '★★★ likewise');
  assert.deepEqual(e.pushed(60, 70), ['[High] Device offline (per EcoFlow Cloud) — House Panel', 'Resolved: Device offline (per EcoFlow Cloud) — House Panel']);
  assert.deepEqual(e.said(70, 90), ['blind', 'reminder'], '★★ named, though the fault stands beside it out of sight; and the fault is no news when the panel is back, only, an hour old, not acknowledged');
  assert.deepEqual(e.said(90, 101), [CLEARED], '★★★ that, and not the Core that has been silent for months');
  assert.deepEqual(e.at(/has cleared/), [93], 'after the three minutes every lower condition stands first');
});

test('★★★ a fault that ends while the panel is away: read as over once the panel is back and has been looked at again; the panel, back, is not announced as offline', T, () => {
  const e = evening(MONTHS_AGO, [
    DARK, { min: 30, slotCode: 63 }, { min: 2, panel: 'offline' }, { min: 8, panel: 'ok', slotCode: 0 },
    { min: 10, slotCode: 63 }, { min: 50, slotCode: 'unread' },
  ]);
  assert.deepEqual(e.said(50, 60), [CLEARED]);
  assert.deepEqual(e.said(60, 70), ['the slot'], 'control: a new episode of it is news');
  // …and then no body says the slot's code any more: after half an hour the alarm ends, and nobody has read it as over.
  assert.deepEqual(e.said(70, 121), ['reminder'], '★★★ "has cleared" would not be known to be true');
  assert.equal(e.logged(/yellow adopted silently — shp2-src-err-1: over, but not read as cleared/), 1);
});

test('★★ Cores that have been silent for an hour: news still, and named when the fault is over, as before', T, () => {
  const e = evening(null, [DARK, { min: 30, slotCode: 63 }, { min: 10, slotCode: 0 }]);
  assert.deepEqual(e.said(0, 61), ['Core 3', 'the slot', 'Core 3']);
});

test('★★★ nothing else the matter: the panel gone for some seconds is not announced; gone for three minutes it is, once it has been for one', T, () => {
  const e = evening(null, [{ ...DARK, cores: 'ok' }, { min: 10, flip: FLIP }, { min: 3, panel: 'offline' }, { min: 10, panel: 'ok' }]);
  assert.deepEqual(e.said(0, 30), [], '★★★ ninety seconds of speech for five of silence, and an all-clear three minutes on');
  assert.deepEqual(e.said(30, 43), ['the panel', 'all clear']);
  assert.deepEqual(e.at(/House Panel/), [31]);
});

test('★★★ v1.231.0 the cells of a Core are too hot, and then the Core falls silent: no "All clear" is said over it; of the next alarm it is, with the Core silent still', T, () => {
  const HOT1 = 'temp-cell-COREXXX00XXX0001-1-critical';
  const e = evening(null, [
    { min: 20, pool: 60, slotCode: 0, cell1: 30 }, { min: 15, cell1: 60 }, { min: 30, core1: 'dark' }, { min: 15, slotCode: 63 }, { min: 15, slotCode: 0 },
  ]);
  assert.deepEqual(e.said(0, 35), ['the hot cells'], 'control');
  assert.deepEqual(e.said(35, 65), [], '★★★ "All clear. All stations report normal." of a battery last read at 140 °F');
  assert.equal(e.logged(new RegExp(`green adopted silently — ${HOT1}: over, but not read as cleared`)), 1);
  assert.deepEqual(e.said(65, 96), ['the slot', 'all clear'], '★★ a Core that stays away must not silence every later one');
  const cooled = evening(null, [{ min: 20, pool: 60, slotCode: 0, cell1: 30 }, { min: 15, cell1: 60 }, { min: 15, cell1: 30 }]);
  assert.deepEqual(cooled.said(0, 51), ['the hot cells', 'all clear'], 'control: read as cool again, it is said');
  const back = evening(null, [{ min: 20, pool: 60, slotCode: 0, cell1: 30 }, { min: 15, cell1: 60 }, { min: 4, core1: 'dark' }, { min: 15, core1: 'ok', cell1: 30 }]);
  assert.deepEqual(back.said(0, 55), ['the hot cells', 'all clear'], 'control: and so where the Core was away for some minutes');
  const late = evening(null, [{ min: 20, pool: 60, slotCode: 0, cell1: 30 }, { min: 15, cell1: 60 }, { min: 8, core1: 'dark' }, { min: 15, core1: 'ok', cell1: 30 }]);
  assert.deepEqual(late.said(0, 59), ['the hot cells', 'all clear'], '★★ back in the minute in which the all-clear would have been dropped: it waits for the look');
  const still = evening(null, [{ min: 20, pool: 60, slotCode: 0, cell1: 30 }, { min: 15, cell1: 60 }, { min: 8, core1: 'dark' }, { min: 15, core1: 'ok' }]);
  assert.ok(!still.said(0, 59).includes('all clear'), `and hot still, none is said: ${still.said(0, 59)}`);
});

test('★★★ v1.231.0 …nor over a restart: what nobody had read as over when the add-on stopped is not over because it has started', T, () => {
  const HEAT: NightStep[] = [{ min: 20, pool: 60, slotCode: 0, cell1: 30 }, { min: 15, cell1: 60 }];
  // Its Core silent, and the all-clear on its way, when the add-on stops: it was said a few minutes after the start.
  for (const min of [6, 8]) {
    const e = evening(null, [...HEAT, { min, core1: 'dark' }], [{ min: 25 }]);
    assert.deepEqual(e.said(0, 75), ['the hot cells'], `★★★ "All clear. All stations report normal." of a battery last read at 140 °F, and silent still (the restart ${min} minutes after)`);
  }
  const back = evening(null, [...HEAT, { min: 7, core1: 'dark' }], [{ min: 25, core1: 'ok', cell1: 30 }]);
  assert.deepEqual(back.said(0, 75), ['the hot cells', 'all clear'], 'control: read as cool after the start, it is said');
  // Silent from the restart on, beside another alarm, and that one ends.
  const TWO: NightStep[] = [{ min: 20, pool: 60, slotCode: 63, cell1: 30 }, { min: 15, cell1: 60 }];
  assert.deepEqual(evening(null, TWO, [{ min: 20, core1: 'dark' }, { min: 15, slotCode: 0 }]).said(0, 75), ['the slot', 'the hot cells'], '★★★ of the slot it is true, of the battery not');
  assert.deepEqual(evening(null, TWO, [{ min: 20, cell1: 30 }, { min: 15, slotCode: 0 }]).said(0, 75), ['the slot', 'the hot cells', 'all clear'], 'control');
});

/* ═════════════ 2. rule by rule ═════════════ */

const PANEL = 'PANEXXX00XXX0001', CORE = 'COREXXX00XXX0001';
const alert = (id: string, more: Partial<Alert> = {}): Alert => ({ id, severity: 'critical', category: 'Battery', device: 'x', title: id, detail: id, ...more });
const HOT = alert(`temp-crit-${CORE}-1`, { coreNum: 1 });
type Dev = { lastUpdated: number; online: boolean; onlineChangedAtMs?: number; projection?: unknown };

/** The memory over time: each look is what is published then, and the state of the Core. */
function looks(first: Alert = HOT) {
  const t0 = Date.UTC(2026, 11, 31, 3, 0);
  const seen = new Map<string, SeenCritical>();
  const lost: string[] = [];
  let changedAt: number | undefined, online = true;
  const at = (s: number, alerts: Alert[], isOnline = true, dev: Partial<Dev> = {}) => {
    const nowMs = t0 + s * S;
    if (isOnline !== online) { online = isOnline; changedAt = nowMs; }
    const devices: Record<string, Dev> = { [CORE]: { lastUpdated: nowMs, online, onlineChangedAtMs: changedAt, ...dev } };
    return V.withCriticalsOutOfSight({ alerts, seen, devices, nowMs, onLost: (a) => lost.push(a.id) });
  };
  assert.deepEqual(at(0, [first]), [first], 'as published');
  return { at, seen, lost, unread: () => V.criticalsLeftUnread(seen) };
}

test('★★★ OUT OF SIGHT: a critical stands for five minutes after its device was last read, and yields the words; then it is gone, and remembered as never read as over', () => {
  const w = looks();
  assert.deepEqual(w.at(10, [], false), [{ ...HOT, sourceSn: CORE, codeUnread: true }]);
  assert.equal(w.at(299, [], false).length, 1);
  assert.deepEqual([w.at(300, [], false), w.unread()], [[], [HOT.id]], 'five minutes');
  assert.deepEqual(w.at(4000, [], false), []);
  assert.deepEqual(w.lost, [HOT.id], 'said once');
  // Back: the set may be the one of a look at which it was away. Missing through half a minute of its being read, it is over.
  assert.deepEqual([w.at(4010, []), w.unread()], [[], [HOT.id]]);
  w.at(4039, []);
  assert.deepEqual(w.unread(), [HOT.id]);
  w.at(4040, []);
  assert.deepEqual(w.unread(), [], 'read as over');
});

test('★★★ OUT OF SIGHT: the device is back before the voice has looked: it stands until the alert monitor has looked again; read all along and missing, it is over at once', () => {
  const back = looks();
  back.at(5, [HOT], false);
  const stands = [{ ...HOT, sourceSn: CORE, codeUnread: true }];
  assert.deepEqual(back.at(10, []), stands, '★★★ the set of the look at which it was away');
  assert.deepEqual(back.at(20, [HOT]), [HOT], 'and it is back in it');
  assert.deepEqual(back.at(45, []), [], 'over, half a minute and more after the device was back');
  const readAllAlong = looks();
  assert.deepEqual([readAllAlong.at(10, []), readAllAlong.lost], [[], []], '★★ as before');
  const flickers = looks();
  for (let s = 10; s < 300; s += 10) assert.equal(flickers.at(s, [], s % 20 === 0).length, 1);
  assert.deepEqual(flickers.at(300, []), [], 'on and off: five minutes all the same');
  const comesBackMissing = looks();
  comesBackMissing.at(10, [], false);
  assert.equal(comesBackMissing.at(20, []).length, 1);
  assert.equal(comesBackMissing.at(49, []).length, 1);
  assert.equal(comesBackMissing.at(50, []).length, 0, 'half a minute of it read, and missing');
});

test('★★★ v1.231.0 ON RECORD: the criticals an all-clear would speak for go on record while nobody has read them as over, and the next start takes them up as out of sight', () => {
  const w = looks(), spoken = new Set([HOT.id, 'something-else']);
  assert.deepEqual(V.openCriticals(w.seen, spoken), { [HOT.id]: CORE }, 'one that stands');
  assert.deepEqual(V.openCriticals(w.seen, new Set()), {}, 'not one the condition has not spoken for');
  w.at(400, [], false);
  assert.deepEqual(V.openCriticals(w.seen, spoken), { [HOT.id]: CORE }, 'one that is out of sight');
  w.at(410, []); w.at(450, []);
  assert.deepEqual(V.openCriticals(w.seen, spoken), {}, 'one that was read as over is off it');
  // The next start: nothing is published of it, and it is not over.
  const t0 = Date.UTC(2026, 11, 31, 4, 0), seen = new Map<string, SeenCritical>();
  assert.deepEqual(V.takeUpCriticals(seen, { [HOT.id]: CORE }), [HOT.id]);
  const at = (s: number, alerts: Alert[], isOnline: boolean) => V.withCriticalsOutOfSight({
    alerts, seen, nowMs: t0 + s * S, devices: { [CORE]: { lastUpdated: isOnline ? t0 + s * S : 0, online: isOnline } },
  });
  assert.deepEqual([at(0, [], false), V.criticalsLeftUnread(seen)], [[], [HOT.id]], 'past its time for the voice');
  assert.deepEqual([at(600, [], false), V.criticalsLeftUnread(seen)], [[], [HOT.id]]);
  at(610, [], true);
  assert.equal(V.criticalsLeftUnread(seen).length, 1, 'its Core is read: the alert monitor has not looked yet');
  at(650, [], true);
  assert.equal(seen.size, 0, 'it has, and it is over');
  V.takeUpCriticals(seen, { [HOT.id]: CORE });
  assert.deepEqual([at(660, [HOT], true), seen.get(HOT.id)?.lost], [[HOT], null], 'published again, it is one like any other');
  for (const rubbish of [undefined, null, 7, 'x', [1, 2], { [HOT.id]: 5 }]) {
    const none = new Map<string, SeenCritical>();
    assert.deepEqual([V.takeUpCriticals(none, rubbish), none.size], [[], 0], JSON.stringify(rubbish));
  }
});

test('★★ OUT OF SIGHT: a body that is not new is no reading either, and an alarm that stands on a code no longer sent runs from the last one', () => {
  const old = looks();
  assert.equal(old.at(60, [], true, { bodyOlder: true } as Partial<Dev>).length, 1);
  // A new one: no flip of its flag says when, and the set may still be the one without the alarm.
  assert.equal(old.at(70, []).length, 1);
  assert.equal(old.at(99, []).length, 1);
  assert.equal(old.at(100, []).length, 0);
  const stale = looks();
  assert.equal(stale.at(250, [], true, { lastUpdated: 0 }).length, 1);
  const code = looks();
  code.at(200, [{ ...HOT, codeUnread: true }], false);
  assert.equal(code.at(299, [], false).length, 1);
  assert.equal(code.at(300, [], false).length, 0, '★ five minutes after the last reading, not after the last time it was on the list');
});

test('★★★ OUT OF SIGHT: only a critical of the voice, and only one whose device is known', () => {
  const t = Date.UTC(2026, 11, 31, 3, 0);
  const standing = (a: Alert, devices: Record<string, Dev>, later: Record<string, Dev> = devices) => {
    const seen = new Map<string, SeenCritical>();
    V.withCriticalsOutOfSight({ alerts: [a], seen, devices, nowMs: t });
    return V.withCriticalsOutOfSight({ alerts: [], seen, devices: later, nowMs: t + 10 * S }).map((x) => x.id);
  };
  const on = { lastUpdated: t, online: true }, off = { lastUpdated: t, online: false };
  const both = { [CORE]: on, [PANEL]: on }, dark = { [CORE]: off, [PANEL]: off };
  assert.deepEqual(standing(HOT, both, dark), [HOT.id], 'its serial in its id');
  assert.deepEqual(standing(alert('shp2-something', { sourceSn: PANEL }), both, dark), ['shp2-something'], 'or named by it');
  assert.deepEqual(standing(HOT, both, {}), [HOT.id], 'and the device gone from the list');
  assert.deepEqual(standing(alert('telemetry-blind'), both, dark), [], '★★ the alarm on the silence itself has no device: over when it is');
  assert.deepEqual(standing({ ...HOT, severity: 'warning' }, both, dark), []);
  assert.deepEqual(standing({ ...HOT, voiceSeverity: 'warning' }, both, dark), [], 'a card louder than its voice');
  for (const a of [HOT, alert('shp2-something', { sourceSn: PANEL })]) assert.deepEqual(standing(a, {}, {}), [], 'a device that was never there');
  // It is a warning now: no critical is out of sight.
  const seen = new Map<string, SeenCritical>();
  V.withCriticalsOutOfSight({ alerts: [HOT], seen, devices: both, nowMs: t });
  const warm = { ...HOT, severity: 'warning' as const };
  assert.deepEqual(V.withCriticalsOutOfSight({ alerts: [warm], seen, devices: dark, nowMs: t + 10 * S }), [warm]);
  assert.equal(seen.size, 0);
});

test('★★★ OUT OF SIGHT: a battery temperature read from the panel is judged by its producer\'s record, not by its battery, which is dark all along', () => {
  const at = (ms: number, temp: number): Record<string, DeviceSnapshot> =>
    SW.byKey(SW.panel({ now: ms, seq: ms / MIN, slots: [{ slot: 1, sn: SW.C1, temp }] }), SW.core({ sn: SW.C1, online: false, now: ms } as never));
  P._resetPanelSlotTempForTest();
  let ms = SW.T0, hot: Alert | undefined;
  for (let k = 0; k < 6 && hot == null; k++) { ms += 2 * MIN; hot = P.panelSlotTempPass(at(ms, 50), ms, true).find((a) => a.severity === 'critical'); }
  assert.ok(hot, 'control: critical');
  const q = { id: hot.id, sourceSn: hot.sourceSn, deviceSns: [SW.C1, SW.P1], devices: at(ms, 50) as never, nowMs: ms };
  assert.equal(M.leftOutOfSight(q), true, 'no record of an end');
  for (let k = 0; k < 12 && !M.leftOutOfSight(q) === false; k++) { ms += 2 * MIN; P.panelSlotTempPass(at(ms, 20), ms, true); }
  assert.equal(M.leftOutOfSight(q), false, '★★ its end is on record, and its battery is as dark as before');
  assert.equal(M.fallingEdgeFrozenByEvidence(q), true, 'control: by the battery it would never end');
  P._resetPanelSlotTempForTest();
});

test('★★ A MINUTE OFFLINE: "Device offline" alone waits, as long as its push does', () => {
  const t = Date.UTC(2026, 11, 31, 3, 0), off = { id: `offline-${PANEL}`, severity: 'warning' as const };
  assert.equal(M.DEBOUNCE_MS, MIN);
  assert.deepEqual([undefined, t, t - 59 * S, t - MIN, t - DAY].map((onset) => V.offlineUnconfirmed(off, t, onset)), [true, true, true, false, false]);
  assert.equal(V.offlineUnconfirmed({ ...off, severity: 'critical' }, t, t), false);
  assert.equal(V.offlineUnconfirmed({ ...off, id: 'telemetry-blind' }, t, t), false);
});

test('★★★ SINCE WHEN: a device listed offline for longer than an alert\'s start is kept has the older of the two', () => {
  const t = Date.now(), sn = CORE, id = `offline-${sn}`;
  O.syncAlertOnsets([id, 'telemetry-blind'], t - 2 * HOUR);
  R.resetRepairFirstSeenForTesting([]);
  assert.deepEqual([V.voiceOnset(id), V.voiceOnset('telemetry-blind'), V.voiceOnset('never')], [t - 2 * HOUR, t - 2 * HOUR, undefined]);
  R.resetRepairFirstSeenForTesting([[`${R.CLOUD_OFFLINE_REPAIR_PREFIX}${sn}`, t - 77 * DAY], [`${R.CLOUD_OFFLINE_REPAIR_PREFIX}other`, t - 9 * DAY]]);
  assert.equal(V.voiceOnset(id), t - 77 * DAY, '★★★ its start was noted anew at a restart');
  assert.equal(V.voiceOnset('offline-other'), t - 9 * DAY, 'known to the list alone');
  R.resetRepairFirstSeenForTesting([[`${R.CLOUD_OFFLINE_REPAIR_PREFIX}${sn}`, t - MIN]]);
  assert.equal(V.voiceOnset(id), t - 2 * HOUR, 'the older, whichever it is');
  R.resetRepairFirstSeenForTesting([]);
  O.syncAlertOnsets([], t);
});

test('★★★ OLD NEWS: a warning of more than a day yields the words to every younger one, whatever its place, and never leaves the count', () => {
  const t = Date.UTC(2026, 11, 31, 3, 0);
  assert.deepEqual([undefined, t - DAY + 1, t - DAY].map((onset) => V.isOldNews({ severity: 'warning' }, t, onset)), [false, false, true]);
  assert.equal(V.isOldNews({ severity: 'critical' }, t, t - 9 * DAY), false);
  const core3 = alert(`offline-${CORE}`, { severity: 'warning', category: 'Connectivity', coreNum: 3 });
  const panel = alert(`offline-${PANEL}`, { severity: 'warning', category: 'Connectivity' });
  const onsets: Record<string, number> = { [core3.id]: t - 77 * DAY, [panel.id]: t - 2 * MIN };
  const voiced = (of: Alert[], on = onsets) => B.speakableAlerts(of, t, (id) => on[id]);
  for (const of of [[core3, panel], [panel, core3]]) {
    assert.equal(pickPrimaryAlert(of, 'yellow')?.id, core3.id, 'control: the one with a place');
    assert.equal(pickPrimaryAlert(voiced(of), 'yellow')?.id, panel.id, '★★★ the one that has just come');
    assert.equal(B.conditionFromAlerts(voiced(of)).warningFingerprints.length, 2);
  }
  assert.equal(pickPrimaryAlert(voiced([core3]), 'yellow')?.id, core3.id, 'and alone it is the one');
  assert.deepEqual(voiced([core3, panel], { ...onsets, [panel.id]: t - 30 * S }).map((a) => a.id), [core3.id], 'the minute is asked in the same place');
  assert.equal(core3.oldNews, undefined, 'the published alert is not written to');
  const counted = voiced([core3]);
  assert.deepEqual((['red', 'yellow', 'green'] as const).map((l) => V.saysCriticalCleared(l, counted, true)), [false, true, false]);
  assert.deepEqual([V.saysCriticalCleared('yellow', counted, false), V.saysCriticalCleared('yellow', voiced([core3, panel]), true), V.saysCriticalCleared('yellow', [], true)], [false, false, false]);
});

test('★★ OLD NEWS: a repeat of an announcement whose warning is over does not turn to one of more than a day', () => {
  const young = alert('grid-something', { severity: 'warning', category: 'Grid' }), other = alert('pv-something', { severity: 'warning', category: 'Solar' });
  const old = alert(`offline-${CORE}`, { severity: 'warning', category: 'Connectivity', coreNum: 3, oldNews: true });
  const words = (left: Alert[]) => B.conditionRetryWords('yellow', alertFingerprint(young), left, left);
  assert.equal(words([young, old]).action, 'replay');
  assert.equal(words([old]).action, 'drop', '★★ months old, in place of the one that is over');
  const turned = words([other, old]);
  assert.equal(turned.action, 'rederive');
  assert.equal(turned.action === 'rederive' && turned.message, buildAlertMessage('yellow', [other]), 'to a younger one, as before');
});

/* ═════════════ 3. not read as over ═════════════ */

const realNow = Date.now.bind(Date);
let offset = 0;
const agent = new MockAgent();
const before = getGlobalDispatcher();
const KLAXON = mkdtempSync(resolve(tmpdir(), 'ef-voice-klaxon-'));
after(async () => {
  Date.now = realNow;
  setGlobalDispatcher(before);
  await agent.close();
  for (const d of [ROOT, KLAXON]) rmSync(d, { recursive: true, force: true });
});

test('★★★ A critical of a Core that has gone dark was never read as over: of another one that ends after it, nothing is said to have cleared; read as over, it is', async () => {
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  const ha = agent.get('http://supervisor');
  ha.intercept({ path: '/core/api/services', method: 'GET' }).reply(200, JSON.stringify([{ domain: 'music_assistant', services: { play_announcement: {} } }])).persist();
  ha.intercept({ path: (p: string) => p.startsWith('/core/api/states'), method: 'GET' }).reply(200, (o) => (String(o.path).endsWith('/states') ? '[]' : JSON.stringify({ state: 'idle', attributes: {} }))).persist();
  ha.intercept({ path: '/core/api/services/music_assistant/play_announcement', method: 'POST' })
    .reply(() => { offset += 30 * S; return { statusCode: 200, data: '[]' }; }).delay(20).persist(); // a play takes its time
  await generateAudioAssets(KLAXON, () => {});
  Date.now = () => realNow() + offset;

  const OTHER = 'COREXXX00XXX0002';
  const old = alert(`offline-${OTHER}`, { severity: 'warning', category: 'Connectivity', coreNum: 2, title: 'Device offline' });
  R.resetRepairFirstSeenForTesting([[`${R.CLOUD_OFFLINE_REPAIR_PREFIX}${OTHER}`, Date.now() - 30 * DAY]]);
  const blind = alert('telemetry-blind', { category: 'Connectivity' });
  let alerts: Alert[] = [old], online = true;
  const store = { get: () => ({ alerts, devices: { [CORE]: { online, lastUpdated: Date.now() }, [OTHER]: { online: false, lastUpdated: 0 } } }) } as never;
  const spoken: string[] = [], logs: string[] = [];
  const cacheDir = mkdtempSync(resolve(ROOT, 'cache-'));
  const mon = B.startBroadcastMonitor(store, (m) => { logs.push(m); }, {
    klaxonDir: KLAXON, cacheDir, cacheUrlPath: '/audio-render', tickMs: 10,
    renderTts: async (o: { text: string }) => { spoken.push(o.text); return { ok: true as const, wav: pcmToWav(Buffer.alloc(2200), 22050, 2, 1), durationMs: 1 }; },
  } as never);
  const keepAlive = setInterval(() => {}, 1_000);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (what: string, n: number) => {
    const count = () => logs.filter((l) => l.includes(what)).length;
    for (const t = realNow(); count() < n; await sleep(5)) if (realNow() - t > 8_000) throw new Error(`waiting for ${what}\n${logs.join('\n')}`);
  };
  /** On by so many minutes, the clock's jump seen by ticks on both sides of it. */
  const on = async (min: number) => { await sleep(60); offset += min * MIN; await sleep(60); };
  const silent = 'yellow adopted silently';
  try {
    await on(15); // past the warm-up
    alerts = [HOT, old]; await until('condition transition → red', 1); await until('broadcast: red → ok', 1);
    alerts = [old]; online = false; await until('is out of sight, not over', 1);
    await on(4);
    assert.ok(!logs.some((l) => /red → yellow held/.test(l)), 'for five minutes it stands');
    await on(2); await until('red → yellow held', 1);
    await on(4); await until(silent, 1);
    assert.ok(logs.some((l) => l.includes(`${silent} — ${HOT.id}: over, but not read as cleared`)), logs.join('\n'));
    alerts = [blind, old]; await until('condition transition → red', 2); await until('broadcast: red → ok', 2);
    alerts = [old]; await until('red → yellow held', 2);
    await on(4); await until(silent, 2);
    assert.ok(!spoken.some((w) => /cleared|terminado/.test(w)), '★★★ with a battery last read too hot');
    online = true; await on(40); // read again, and not in the set; and past the time in which the same words are not played twice
    // A critical that the condition does not count (the reserve alarm has speakers of its own) stands on.
    const floor = alert('shp2-below-reserve', { category: 'SHP2' });
    alerts = [blind, floor, old]; await until('condition transition → red', 3); await until('broadcast: red → ok', 3);
    alerts = [floor, old]; await until('red → yellow held', 3);
    await on(4); await until(`${silent} — a critical alert is still active`, 1);
    await on(40);
    alerts = [blind, old]; await until('condition transition → red', 4); await until('broadcast: red → ok', 4);
    alerts = [old]; await until('red → yellow held', 4);
    await on(4); await until('broadcast: yellow → ok', 1);
    assert.deepEqual(spoken.slice(-2).sort(), [V.CRITICAL_CLEARED_MESSAGE, V.CRITICAL_CLEARED_MESSAGE_ES].sort(), 'in both languages');
    assert.equal(spoken.filter((w) => /cleared|terminado/.test(w)).length, 2, 'once');
  } finally { mon.stop(); clearInterval(keepAlive); R.resetRepairFirstSeenForTesting([]); }
});
