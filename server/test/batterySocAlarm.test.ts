import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BATTERY_SOC_THRESHOLDS,
  createBatterySocAlarm,
  socAlarmMessage,
  socAlarmMessageEs,
  socAlarmAdvisory,
  socAlarmAdvisoryEs,
  activeSocBand,
  socAlertSeverity,
  type SocThreshold,
  type SocAlarmCarry,
} from '../src/batterySocAlarm.js';
import type { AlarmPriority } from '../src/alertPriority.js';
import { socLadderHarness, settle, house, HOUSE } from './helpers/socLadderHarness.js';

// v0.12.0 — Unit tests for the backup-pool SoC audible alarm. Each test uses a
// UNIQUE tmp statePath so the persisted armed-map / lastSoc never leaks between
// cases (the alarm boot-arms from /data on construction). We collect the paths
// and best-effort remove them at the end.
const tmpPaths: string[] = [];
let seq = 0;
function makeAlarm(onCross: (t: SocThreshold) => void) {
  const statePath = join(tmpdir(), `soc-${process.pid}-${Date.now()}-${seq++}.json`);
  tmpPaths.push(statePath);
  // v0.75.0 — onCross now fires per crossed band with an isPrimary flag; this helper
  // records only the ANNOUNCED (most-severe) band, so `fired` reflects what the operator
  // actually hears (the audible collapse). The per-band firing itself is asserted directly
  // by the "onCross fires for EVERY crossed band" test below.
  return createBatterySocAlarm({ onCross: (t, isPrimary) => { if (isPrimary) onCross(t); }, statePath });
}

test('BATTERY_SOC_THRESHOLDS — pcts and escalating priorities', () => {
  assert.deepEqual(
    BATTERY_SOC_THRESHOLDS.map((t) => t.pct),
    [50, 40, 30, 20, 15, 10, 8, 4, 2],
  );
  assert.deepEqual(
    BATTERY_SOC_THRESHOLDS.map((t) => t.priority),
    // audit #24 — 10 %/8 % promoted 'high'→'critical' to match alerts.ts's
    // reserve-floor classifier at the default 15 % reserve (both below floor, off-grid).
    ['low', 'low', 'low', 'medium', 'medium', 'critical', 'critical', 'critical', 'critical'],
  );
});

test('v0.14.0 — 50% advisory fires on a downward crossing (booted above 50)', () => {
  const fired: { pct: number; priority: string }[] = [];
  const alarm = makeAlarm((t) => fired.push({ pct: t.pct, priority: t.priority }));
  alarm.update(60); // boot above 50 → 50 is armed
  alarm.update(49); // cross down through 50 only
  assert.deepEqual(fired, [{ pct: 50, priority: 'low' }]);
  // Booting AT 49 must NOT retroactively fire 50.
  const fired2: number[] = [];
  const alarm2 = makeAlarm((t) => fired2.push(t.pct));
  alarm2.update(49);
  assert.deepEqual(fired2, []);
});

test('fresh alarm — only the 40 threshold crossed, no re-fire on repeat', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  // First reading arms all (50 is above every threshold).
  alarm.update(50);
  // Down to 35: crosses only 40 (35 is still above 30).
  alarm.update(35);
  assert.deepEqual(fired, [40]);
  // Same reading again: edge-triggered, so no new fire.
  alarm.update(35);
  assert.deepEqual(fired, [40]);
});

test('boot-arming — first reading below thresholds must NOT re-announce', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  // FIRST reading is 18: 40/30/20 are already below current SoC and must not
  // fire on boot — they are simply disarmed since we booted under them.
  alarm.update(18);
  assert.deepEqual(fired, []);
});

test('crossing deep — collapses to the worst band (4) but not 2 when landing at 3', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  // v0.54.4 — a 47-pt fall in one tick is implausible from a FRESH baseline (the
  // single-tick plausibility guard would treat it as a stale-reconnect artifact). Here we
  // exercise the deep crossing against a STALE baseline (>10 min apart), which the guard
  // intentionally allows (a large change after a long gap is real).
  alarm.update(50, 0); // arms all
  alarm.update(3, 11 * 60 * 1000); // crosses 40/30/20/15/10/8/4 in ONE tick (not 2: 3 > 2)
  // v0.75.0 — collapsed to the single most-severe band crossed (4%, critical). The critical
  // alarm is still announced (never suppressed); 2 still does NOT fire because 3 > 2.
  assert.deepEqual(fired, [4]);
});

test('hysteresis — a value hovering on a boundary does not re-arm/chatter', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  // v0.54.4 — stale baseline (>10 min) so the 50→19 deep crossing is honored (the plausibility
  // guard only suppresses a big fall from a FRESH baseline). The subsequent small moves are
  // within the cap so they pass regardless.
  const t0 = 11 * 60 * 1000;
  alarm.update(50, 0); // arms all
  alarm.update(19, t0); // crosses 40, 30, 20 in one tick → v0.75.0 collapses to the worst (20)
  assert.deepEqual(fired, [20]);
  // +1 over the 20 boundary is NOT enough hysteresis to re-arm 20.
  alarm.update(21, t0 + 1000);
  assert.deepEqual(fired, [20]);
  // +2 over the boundary DOES re-arm 20.
  alarm.update(22, t0 + 2000);
  // Back below 20 → 20 fires again (the re-arm/hysteresis behaviour is unchanged by collapse).
  alarm.update(19, t0 + 3000);
  assert.deepEqual(fired, [20, 20]);
});

test('activeSocBand — lowest threshold currently crossed', () => {
  assert.equal(activeSocBand(51), null); // above the top threshold (now 50)
  assert.equal(activeSocBand(50)?.pct, 50); // 50 ≤ 50 → the new top band
  assert.equal(activeSocBand(45)?.pct, 50); // 45 ≤ 50, > 40
  assert.equal(activeSocBand(18)?.pct, 20); // 18 ≤ 20, > 15
  assert.equal(activeSocBand(1)?.pct, 2); // 1 ≤ 2 (the lowest band)
});

test('socAlertSeverity — derives the (severity, source, priority) for each priority', () => {
  // v0.44.0 — these are REAL measured crossings: always source='threshold', and
  // the ISA tier is carried in the explicit `priority` field (Medium no longer
  // fakes source='learned').
  assert.deepEqual(socAlertSeverity('medium'), {
    severity: 'warning',
    source: 'threshold',
    priority: 'medium',
  });
  assert.equal(socAlertSeverity('high').source, 'threshold');
  assert.equal(socAlertSeverity('high').priority, 'high');
  assert.equal(socAlertSeverity('critical').severity, 'critical');
  assert.equal(socAlertSeverity('critical').source, 'threshold');
  assert.equal(socAlertSeverity('low').severity, 'info');
  assert.equal(socAlertSeverity('low').priority, 'low');
  // Every tier must be source='threshold' now — none route to the Predictive page.
  for (const p of ['critical', 'high', 'medium', 'low'] as const) {
    assert.equal(socAlertSeverity(p).source, 'threshold');
  }
});

test('socAlarmMessage — speaks the pct and band', () => {
  assert.ok(
    socAlarmMessage({ pct: 20, priority: 'medium' }).includes('Backup pool at 20 percent'),
  );
});

/* ─── v0.54.4 — single-tick plausibility guard (transient SoC=0 on SHP2 reconnect) ─── */

const MIN = 60_000;

test('v0.54.4 — a transient SoC=0 from a healthy fresh baseline does NOT ladder the cascade', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(63, 0); // boot healthy → arms every threshold
  alarm.update(0, 1 * MIN); // 63→0 in one 60s tick = the 2026-06-21 18:12 reconnect artifact
  assert.deepEqual(fired, [], 'an implausible single-tick collapse must be ignored, not announced');
  alarm.update(63, 2 * MIN); // pool was fine all along → recovers, still nothing fires
  assert.deepEqual(fired, []);
});

test('v0.54.4 — a SUSTAINED stale 0 keeps being ignored (baseline never poisoned)', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(63, 0);
  alarm.update(0, 1 * MIN); // ignored
  alarm.update(0, 2 * MIN); // still ignored — lastSoc stayed 63, so still a >25 drop
  alarm.update(0, 3 * MIN);
  assert.deepEqual(fired, []);
});

test('v0.54.4 — a genuine gradual discharge still fires every band once', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  // Each step is well under the 25-pt cap → the guard never engages; the ladder fires normally.
  alarm.update(63, 0); // boot, arms all (no fire)
  alarm.update(45, 1 * MIN); // ↓ crosses 50
  alarm.update(35, 2 * MIN); // ↓ crosses 40
  alarm.update(28, 3 * MIN); // ↓ crosses 30
  alarm.update(18, 4 * MIN); // ↓ crosses 20
  alarm.update(13, 5 * MIN); // ↓ crosses 15
  alarm.update(9, 6 * MIN); // ↓ crosses 10 (baseline now <30 — guard inactive anyway)
  alarm.update(7, 7 * MIN); // ↓ crosses 8
  alarm.update(3, 8 * MIN); // ↓ crosses 4
  alarm.update(1, 9 * MIN); // ↓ crosses 2
  assert.deepEqual(fired, [50, 40, 30, 20, 15, 10, 8, 4, 2]);
});

test('v0.54.4/v0.75.0 — a real deep discharge that reaches 0 from a LOW baseline still fires critical (collapsed to the worst band)', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(12, 0); // boot already low (<30) → 50..15 disarmed, 10/8/4/2 armed
  alarm.update(0, 1 * MIN); // 12→0 in one tick: guard inactive (baseline <30); crosses 10/8/4/2
  // v0.75.0 — the same-tick multi-band crossing collapses to ONE announce for the most-severe
  // band (2%, critical). The critical alarm still fires — collapse never suppresses it.
  assert.deepEqual(fired, [2]);
});

test('v0.54.4/v0.75.0 — after a long gap (stale baseline) a large real change re-baselines and announces the worst band, not suppressed', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(63, 0); // boot healthy
  // 25 min later (add-on down / SHP2 offline) the pool genuinely sits at 20 — a real 43-pt
  // change, plausible across the gap (stale baseline → guard inactive). Crosses 50/40/30/20.
  // v0.75.0 — collapsed to the most-severe band crossed (20%): the alarm IS announced (not
  // suppressed), once, instead of laddering 50/40/30/20.
  alarm.update(20, 25 * MIN);
  assert.deepEqual(fired, [20]);
});

test('★★★ v1.225.0 — a far fall the panel itself bears out is taken on that tick, and is the baseline of the next', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(80, 0);
  alarm.update(80, 1 * MIN);
  alarm.update(9, 2 * MIN);
  assert.deepEqual(fired, [], 'one body: refused, as ever');
  alarm.update(9, 3 * MIN, null, true);
  assert.deepEqual(fired, [10], '★ borne out (LadderFeed.borneOut): the deepest level, once');
  alarm.update(3, 4 * MIN);
  assert.deepEqual(fired, [10, 4], 'and judged from 9 from here on: a fall to 3 is no far one');
});

test('v0.54.4 — throttled persist keeps the slew guard active across a quick restart', () => {
  const sp = join(tmpdir(), `soc-restart-${process.pid}-${Date.now()}-${seq++}.json`);
  tmpPaths.push(sp);
  // Run quietly at 63% for a while: no crossings, but the throttle persists the baseline so the
  // on-disk lastSocAtMs stays fresh (without it, only the boot persist @ t=0 would survive).
  const a1 = createBatterySocAlarm({ onCross: () => {}, statePath: sp });
  a1.update(63, 0); // boot → persist baseline @ 0
  a1.update(63, 6 * MIN); // quiet, >5min since persist → throttled persist @ 6min
  a1.update(63, 12 * MIN); // quiet → throttled persist @ 12min
  // "Restart": a fresh instance loads the persisted state (baseline ≈ 12min old at t=13min → fresh).
  const fired: number[] = [];
  const a2 = createBatterySocAlarm({ onCross: (t) => fired.push(t.pct), statePath: sp });
  a2.update(0, 13 * MIN); // transient 0 right after restart — guard still active (baseline 1min old)
  assert.deepEqual(fired, [], 'a quick restart must not re-open the cascade — throttled persist kept the baseline fresh');
});

/* ── v0.75.0 — same-tick multi-band crossing collapses to one announce ──── */

test('v0.75.0 — a long-offline reconnect at low SoC announces only the worst band', () => {
  const fired: SocThreshold[] = [];
  const a = makeAlarm((t) => fired.push(t));
  const t0 = 1_700_000_000_000;
  a.update(60, t0); // cold-start baseline (no fire), arms every band
  assert.equal(fired.length, 0, 'cold start does not fire');
  // 11 min later the SHP2 returns at 17% (a long-offline reconnect → stale baseline,
  // so the slew guard re-baselines rather than rejecting). Crosses 50/40/30/20 in one
  // tick; only the most-severe (20%, medium) should announce — not the whole ladder.
  a.update(17, t0 + 11 * MIN);
  assert.equal(fired.length, 1, 'exactly one announce for a same-tick multi-band crossing');
  assert.equal(fired[0].pct, 20);
  assert.equal(fired[0].priority, 'medium');
});

test('v0.75.0 — gradual one-band-per-tick discharge still fires each band once (unchanged)', () => {
  const fired: number[] = [];
  const a = makeAlarm((t) => fired.push(t.pct));
  let now = 1_710_000_000_000;
  a.update(60, now); // baseline
  a.update(45, (now += MIN)); // crosses 50 only
  a.update(35, (now += MIN)); // crosses 40 only
  a.update(25, (now += MIN)); // crosses 30 only
  assert.deepEqual(fired, [50, 40, 30], 'a normal gradual discharge is byte-identical to before');
});

test('v0.75.0 — a fast same-tick discharge below the slew cap collapses to the worst band', () => {
  const fired: SocThreshold[] = [];
  const a = makeAlarm((t) => fired.push(t));
  let now = 1_720_000_000_000;
  a.update(28, now); // baseline just under 30 (arms 20/15/10/8/4/2)
  // 28→9 in one tick: 19-pt drop is under the 25-pt slew cap AND the baseline is
  // <30 so the guard is inactive; crosses 20/15/10 → announce only 10% (now
  // 'critical' — audit #24 reconciled the ladder to the reserve-floor classifier).
  a.update(9, (now += MIN));
  assert.equal(fired.length, 1);
  assert.equal(fired[0].pct, 10);
  assert.equal(fired[0].priority, 'critical');
});

test('v0.75.0 — bands re-arm after recovery so a later dip re-announces the worst band', () => {
  const fired: number[] = [];
  const a = makeAlarm((t) => fired.push(t.pct));
  let now = 1_730_000_000_000;
  a.update(60, now);
  a.update(17, (now += 11 * MIN)); // collapse → 20
  a.update(60, (now += MIN)); // recover well above all bands → re-arm (no fire on the way up)
  a.update(17, (now += 11 * MIN)); // dip again after >10min → fire 20 again
  assert.deepEqual(fired, [20, 20]);
});

test('v0.75.0 — onCross fires for EVERY crossed band, flagging only the most-severe as primary', () => {
  // Guards the regression the adversarial review caught: the consumer (socLadders.ts) records the
  // grid-downgrade re-escalation map inside onCross, so it must hear EVERY crossed band — not
  // just the announced one — or a later grid drop can fail-silent on the higher emergency bands.
  const calls: { pct: number; primary: boolean }[] = [];
  const sp = join(tmpdir(), `soc-perband-${process.pid}-${Date.now()}-${seq++}.json`);
  tmpPaths.push(sp);
  const a = createBatterySocAlarm({ onCross: (t, primary) => calls.push({ pct: t.pct, primary }), statePath: sp });
  a.update(60, 0); // cold-start baseline (no fire)
  a.update(17, 11 * MIN); // stale baseline → crosses 50/40/30/20 in one tick
  assert.deepEqual(calls.map((c) => c.pct), [50, 40, 30, 20], 'consumer is notified of every crossed band');
  assert.deepEqual(
    calls.map((c) => c.primary),
    [false, false, false, true],
    'only the most-severe band (20%) is the primary/announced one',
  );
});

test('v0.75.0 — REGRESSION: grid-drop re-escalates ALL crossed emergency bands after a partial recovery', async (t) => {
  // The first adversarial review's exact fail-silent scenario, locked in end-to-end: on-grid same-tick
  // multi-emergency crossing → partial recovery above the worst band → grid drop MUST audibly
  // re-escalate the shallower emergency bands. If the collapse had starved the grid-downgrade record
  // of the non-worst bands (the bug), the grid drop would be silent here.
  // v1.187.22 — driven through the PRODUCTION glue (socLadders.ts startSocLadders: the house onCross,
  // its record and the re-escalation pass) by store ticks, the grid verdict flipped between them; the
  // hand copy of the consumer this test used to carry is gone. Secondary panels: test/socLadders.test.ts.
  let backstopping = true; // grid present
  const h = socLadderHarness(t, { hydrated: true, grid: () => ({ backstopping, importLive: true }) });
  const tick = async (soc: number) => { h.store.change({ [HOUSE]: house(soc) }); await settle(); };
  await tick(12); // boot low, on-grid (a cold-start baseline <30 arms 10/8/4/2)
  await tick(3); // 12→3 crosses 10/8/4 in one tick — the collapse announces the worst (4) only, downgraded
  assert.deepEqual(h.announced, [{ priority: 'low', message: socAlarmAdvisory(4, undefined, true) }],
    'one on-grid advisory for the worst band, worded by the measured import');
  assert.deepEqual(h.messagesEs(), [socAlarmAdvisoryEs(4, undefined, true)], 'its Spanish second pass worded by the measured import too');
  // Despite the audible collapse, EVERY crossed emergency band is recorded for later re-escalation:
  assert.deepEqual([...h.ladders.houseDowngraded.keys()].sort((x, y) => y - x), [10, 8, 4]);
  await tick(5); // partial recovery to 5%: above the 4 % band, whose rung has NOT re-armed (that takes 6 %)
  // v1.221.0 — a record lives exactly as long as its rung stays disarmed (socGridDispatch.ts reEscalateGridDrop). It
  // was dropped here, at the first reading above the band, while the rung stayed spoken-as-an-advisory: a pool back
  // at 4 % with the grid down then said nothing until 2 %.
  assert.deepEqual([...h.ladders.houseDowngraded.keys()].sort((x, y) => y - x), [10, 8, 4]);
  backstopping = false; // GRID DROPS
  await tick(5); // at 5% off-grid → re-escalate the emergency bands the figure is in; 4 % is above its band: kept, not spoken
  // audit #24 — 10%/8% are priority='critical' in the ladder (reconciled to the reserve-floor classifier).
  assert.deepEqual(h.announced.slice(1), [
    { priority: 'critical', message: socAlarmMessage({ pct: 10, priority: 'critical' }) },
    { priority: 'critical', message: socAlarmMessage({ pct: 8, priority: 'critical' }) },
  ], 'grid drop must audibly re-escalate the higher emergency bands, not go silent');
  assert.deepEqual(h.messagesEs().slice(1), [
    socAlarmMessageEs({ pct: 10, priority: 'critical' }),
    socAlarmMessageEs({ pct: 8, priority: 'critical' }),
  ], 'each re-escalation with its Spanish second pass');
  await tick(5);
  assert.equal(h.announced.length, 3, 'once each');
  assert.deepEqual([...h.ladders.houseDowngraded.keys()], [4], 'the 4 % record waits: the figure reads above its band');
  await tick(4); // back in the 4 % band with the grid still down: the critical owed since its advisory
  assert.deepEqual(h.announced.slice(3), [{ priority: 'critical', message: socAlarmMessage({ pct: 4, priority: 'critical' }) }],
    'v1.221.0 — the rung never re-armed, so the engine does not cross it again: only its record can speak it');
  assert.equal(h.ladders.houseDowngraded.size, 0);
  await tick(4);
  assert.equal(h.announced.length, 4, 'once');
});

test('v1.221.0 — a record is dropped where its rung RE-ARMS: 6 % is out of the 4 % band, and the pool back at 4 % off the grid speaks it as a new crossing', async (t) => {
  let backstopping = true;
  const h = socLadderHarness(t, { hydrated: true, grid: () => ({ backstopping, importLive: true }) });
  const tick = async (soc: number) => { h.store.change({ [HOUSE]: house(soc) }); await settle(); };
  await tick(12);
  await tick(3); // crosses 10/8/4 on the grid: one advisory, three records
  await tick(6); // 6 = 4 + 2: the 4 % rung re-arms, and its record goes with it; 8 % (re-arms at 10) and 10 % (at 12) stay
  assert.deepEqual([...h.ladders.houseDowngraded.keys()].sort((x, y) => y - x), [10, 8]);
  backstopping = false;
  await tick(6);
  assert.deepEqual(h.announced.slice(1).map((a) => a.message), [
    socAlarmMessage({ pct: 10, priority: 'critical' }), socAlarmMessage({ pct: 8, priority: 'critical' }),
  ]);
  await tick(4); // the re-armed rung crosses anew, off the grid: its own critical, once
  assert.deepEqual(h.announced.slice(3), [{ priority: 'critical', message: socAlarmMessage({ pct: 4, priority: 'critical' }) }]);
  assert.equal(h.ladders.houseDowngraded.size, 0, 'a crossing off the grid leaves no record');
});

/* ── v1.221.0 — a stand-in reading, and the consumer's state in the engine's file ──── */

const tmpState = (tag: string): string => {
  const sp = join(tmpdir(), `soc-${tag}-${process.pid}-${Date.now()}-${seq++}.json`);
  tmpPaths.push(sp);
  return sp;
};
const fileOf = (sp: string) => JSON.parse(readFileSync(sp, 'utf8')) as {
  armed: Record<string, boolean>; lastSoc: number | null; lastSocAtMs: number | null;
  downgraded?: number[]; told?: number[]; standIn?: { pct: number; atMs: number; beside: number; of: string }; taken?: number; early?: number[];
};
const armedAbove = (soc: number, override: Record<number, boolean> = {}): Record<string, boolean> =>
  Object.fromEntries(BATTERY_SOC_THRESHOLDS.map((t) => [t.pct, override[t.pct] ?? soc > t.pct]));

test('v1.221.0 — a STAND-IN reading is not held back by the implausible-drop guard; the panel\'s own figure still is, and is judged against the PANEL\'s last one', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(63, 0);
  alarm.update(30, 1 * MIN); // 63 → 30 between two readings of the panel: one false body, refused (v0.54.4)
  assert.deepEqual(fired, []);
  alarm.update(30, 2 * MIN, null);
  assert.deepEqual(fired, [], 'said in so many words: read beside nothing, still refused');
  // The same figure as the pool's stand-in, read beside the kept 63: every Core on its own stream, stood ninety seconds.
  alarm.update(30, 3 * MIN, 63);
  assert.deepEqual(fired, [30], 'crossed 50, 40 and 30: the deepest is announced');
  // The baseline is still the panel's 63. A figure 38 points below it, and one no nearer than six to the Cores' 30:
  alarm.update(24, 4 * MIN);
  assert.deepEqual(fired, [30], 'refused: neither the panel\'s last figure nor the Cores bear it out');
  alarm.update(4, 5 * MIN);
  assert.deepEqual(fired, [30]);
  alarm.update(4, 6 * MIN, 63);
  assert.deepEqual(fired, [30, 4], 'and the stand-in at 4 % is taken');
  // Nor is it where the kept figure beside it is itself one the guard is refusing: a body of 30 % after 63, and a restart,
  // which forgets when that body came. The Cores say 29.
  const again: number[] = [];
  const restarted = makeAlarm((t) => again.push(t.pct));
  restarted.update(63, 0);
  restarted.update(30, 1 * MIN);
  restarted.update(30, 2 * MIN);
  assert.deepEqual(again, []);
  restarted.update(29, 3 * MIN, 30);
  assert.deepEqual(again, [30], 'every Core bears it out: not eight minutes later');
});

test('v1.221.0 — THE PANEL COMES BACK with one false zero after the Cores took the ladder down: refused as the version before refused it, and the true figure beside it is taken at once', () => {
  // Kept figure, the Cores' mean the ladder stands on, and what the ladder would have said to a body of 0 % had the
  // mean been its baseline (24 and 28 under the healthy floor of 30, 40 → 16 inside the 25 points).
  for (const [kept, cores, falseBody, wrong] of [[80, 24, 0, 2], [80, 28, 5, 8], [80, 40, 16, 20]] as const) {
    const fired: number[] = [];
    const alarm = makeAlarm((t) => fired.push(t.pct));
    alarm.update(kept, 0);
    alarm.update(cores, 1 * MIN, kept);
    const spoken = [...fired];
    alarm.update(falseBody, 2 * MIN);
    assert.deepEqual(fired, spoken, `${kept} kept, Cores at ${cores}: a body of ${falseBody} % must not say "at ${wrong} percent"`);
    alarm.update(cores - 1, 3 * MIN); // the panel's own figure, a point under what the Cores read a minute ago
    assert.equal(alarm.armed()[wrong], true);
    alarm.update(falseBody, 4 * MIN); // and the false one again, after the true one
    assert.deepEqual(fired, spoken, 'the figure borne out by the Cores did not end the guard');
    assert.equal(alarm.armed()[wrong], true);
  }
});

test('v1.221.0 — BORNE OUT is within five points below the figure last taken from the Cores, to the point', () => {
  const at = (pct: number): number[] => {
    const fired: number[] = [];
    const alarm = makeAlarm((t) => fired.push(t.pct));
    alarm.update(80, 0);
    alarm.update(35, 1 * MIN, 80); // the Cores: 50 and 40 crossed, 40 announced
    alarm.update(pct, 2 * MIN);
    return fired;
  };
  assert.deepEqual(at(30), [40, 30], 'five points below: what the Cores say too');
  assert.deepEqual(at(29.9), [40], 'further than five: refused');
  // Each figure so taken is the next one's measure: the pool goes on falling under the panel's own figures.
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(80, 0);
  alarm.update(35, 1 * MIN, 80);
  alarm.update(31, 2 * MIN);
  alarm.update(27, 3 * MIN);
  assert.deepEqual(fired, [40, 30], '27 is eight below 35, four below the 31 taken since');
});

test('v1.221.0 — the guard ends when it would have ended with no Core heard: ten minutes after the last tick beside the kept figure, whatever was borne out meanwhile', () => {
  const run = (falseAtMs: number): number[] => {
    const fired: number[] = [];
    const alarm = makeAlarm((t) => fired.push(t.pct));
    alarm.update(80, 0);
    alarm.update(35, 1 * MIN, 80); // the last tick of the outage
    for (let m = 2; m <= 10; m++) alarm.update(35, m * MIN); // the panel's own figure, borne out each time
    alarm.update(0, falseAtMs);
    return fired;
  };
  assert.deepEqual(run(11 * MIN), [40], 'ten minutes to the millisecond: refused');
  assert.deepEqual(run(11 * MIN + 1), [40, 2], 'past them any figure is taken, as before this version');
  // And from there the panel's figure is the baseline again: nothing of the Cores is left to bear anything out.
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(80, 0);
  alarm.update(35, 1 * MIN, 80);
  alarm.update(60, 11 * MIN + 1); // the pool has recharged; the panel says so
  alarm.update(31, 12 * MIN); // 29 below it, four below the Cores' last word of before
  assert.deepEqual(fired, [40], 'refused: that word was used up with the first figure the guard took by itself');
});

/** One random history of a pool's ladder, twice: fed the panel's figure alone (the version before), and fed the lower of
 *  that figure and a stand-in. Both restart at the same moments. */
function twoLadders(seed: number, steps: number) {
  let x = seed >>> 0;
  const rnd = (): number => { x = (x + 0x6d2b79f5) >>> 0; let r = Math.imul(x ^ (x >>> 15), 1 | x); r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r; return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
  const files = [tmpState(`alone-${seed}`), tmpState(`cores-${seed}`)];
  const spoken: [number[], number[]] = [[], []];
  const make = (i: 0 | 1) => createBatterySocAlarm({ statePath: files[i], onCross: (t) => { spoken[i].push(t.pct); } });
  let alone = make(0);
  let cores = make(1);
  let atMs = 0;
  let own = 20 + Math.round(rnd() * 80);
  let mean: number | null = null;
  const seen = { restarts: 0, sooner: 0, early: 0, refusedByBoth: 0, borneOut: 0, again: 0 };
  for (let n = 0; n < steps; n++) {
    atMs += Math.round((rnd() < 0.1 ? 11 : rnd() * 2) * MIN);
    if (rnd() < 0.05) { alone = make(0); cores = make(1); seen.restarts++; }
    // The panel's figure: mostly kept, now and then another one, a false zero among them.
    if (rnd() < 0.3) own = rnd() < 0.2 ? 0 : Math.max(0, Math.min(100, Math.round(own + (rnd() - 0.55) * 60)));
    // The stand-in: absent, or somewhere under or over the panel's figure; read beside it only where it is below.
    if (rnd() < 0.1) mean = null;
    else if (mean == null || rnd() < 0.05) mean = Math.round(rnd() * 100);
    else mean = Math.max(0, Math.min(100, mean + Math.round((rnd() - 0.6) * 6)));
    const below = mean != null && mean < own;
    const [was, wasC, from] = [alone.armed(), cores.armed(), [spoken[0].length, spoken[1].length]];
    alone.update(own, atMs);
    cores.update(below ? mean : own, atMs, below ? own : null);
    const [a, c] = [alone.armed(), cores.armed()];
    const [fa, fc] = [fileOf(files[0]), fileOf(files[1])];
    const where = `seed ${seed}, step ${n}`;
    // AT THE SAME READING: what a ladder fed the panel's figure alone crosses, this one crosses, whatever it crossed before.
    const [byAlone, byCores] = [spoken[0].slice(from[0]), spoken[1].slice(from[1])];
    assert.deepEqual(byAlone.filter((pct) => !byCores.includes(pct)), [], `${where}: crossed by the ladder fed the panel's figure alone, not by the other`);
    assert.deepEqual(byCores, [...new Set(byCores)].sort((x, y) => y - x), `${where}: each rung once, shallowest first`);
    if (byAlone.length > 0 && !below) assert.deepEqual(byCores, byAlone, `${where}: a figure of the panel's own crosses no more than that`);
    seen.again += byAlone.filter((pct) => !wasC[pct]).length;
    for (const { pct } of BATTERY_SOC_THRESHOLDS) assert.ok(a[pct] || !c[pct], `${where}: ${pct} % disarmed for the ladder fed the panel's figure alone, armed for the other`);
    assert.deepEqual([fc.armed, fc.lastSoc, fc.lastSocAtMs], [fa.armed, fa.lastSoc, fa.lastSocAtMs], `${where}: the arming map and the baseline on file`);
    assert.deepEqual(fa.armed, Object.fromEntries(Object.entries(a)), `${where}: written at every change`);
    assert.deepEqual(fc.early ?? [], BATTERY_SOC_THRESHOLDS.map((t) => t.pct).filter((pct) => a[pct] && !c[pct]), `${where}: the rungs the Cores brought alone`);
    assert.equal('early' in fa || 'taken' in fa, false, `${where}: nothing new in the file of a ladder no Core was read for`);
    if (fc.early) seen.early++;
    const refused = own <= 50 && BATTERY_SOC_THRESHOLDS.some((t) => was[t.pct] && a[t.pct] && own <= t.pct);
    if (refused && !below) { if (BATTERY_SOC_THRESHOLDS.some((t) => c[t.pct] && own <= t.pct)) seen.refusedByBoth++; else seen.borneOut++; }
  }
  seen.sooner = spoken[1].length - spoken[0].length;
  return seen;
}

test('v1.221.0 — over random histories with restarts: every rung a ladder fed the panel\'s figure alone crosses is crossed AT THE SAME READING, and the arming map and the guard\'s baseline on file are that ladder\'s', () => {
  const all = { restarts: 0, sooner: 0, early: 0, refusedByBoth: 0, borneOut: 0, again: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    const seen = twoLadders(seed, 250);
    for (const k of Object.keys(all) as Array<keyof typeof all>) all[k] += seen[k];
  }
  // Every state the claim is about was met.
  for (const [k, n] of Object.entries(all)) assert.ok(n > 50, `${k}: ${n}`);
});

test('v1.221.0 — A RESTART: the guard stands no longer than it would have with no Core heard (a rung crossed on the Cores\' word does not make the baseline on file younger)', () => {
  // The panel dark at 80 %; the Cores bring 50 % at 17 min and 40 % at 34; one falls silent (40 is held), the pool goes on
  // to 10 %, and the add-on restarts at 36 min. The panel is back with its true 10 %.
  const firstCritical = (stand: boolean): number => {
    const sp = tmpState('restart-guard');
    let at = -1;
    const make = () => createBatterySocAlarm({ statePath: sp, onCross: (t) => { if (t.pct === 10) at = now; } });
    let now = 0;
    let alarm = make();
    for (let m = 0; m <= 35; m++) {
      now = m * MIN;
      const mean = m < 17 ? 60 : m < 34 ? 50 : 40;
      if (stand && m >= 10) alarm.update(mean, now, 80); else alarm.update(80, now);
    }
    alarm = make();
    for (let m = 36; m <= 60 && at < 0; m++) { now = m * MIN; alarm.update(10, now); }
    return at / MIN;
  };
  assert.equal(firstCritical(false), 46, 'the version before: ten minutes past its last save, at 35 min');
  assert.equal(firstCritical(true), 46);
});

test('v1.221.0 — a restart keeps the panel\'s baseline and the Cores\' last word: a false zero right after it is refused, the true figure taken', () => {
  const sp = tmpState('kept');
  const fired: number[] = [];
  const make = () => createBatterySocAlarm({ statePath: sp, onCross: (t, primary) => { if (primary) fired.push(t.pct); } });
  let alarm = make();
  alarm.update(80, 0);
  alarm.update(24, 1 * MIN, 80); // crosses 50, 40 and 30: written at once, the baseline of the file left as it was
  const f = fileOf(sp);
  assert.deepEqual([f.lastSoc, f.lastSocAtMs, f.taken, f.early], [80, 0, 24, [50, 40, 30]]);
  assert.deepEqual(f.armed, armedAbove(80), 'the map of a ladder fed the panel\'s figure alone');
  alarm = make();
  alarm.update(0, 2 * MIN);
  assert.deepEqual(fired, [30], 'refused');
  alarm.update(20, 3 * MIN);
  assert.deepEqual(fired, [30, 20], 'four points under the Cores\' last word: taken');
  assert.deepEqual([fileOf(sp).lastSoc, fileOf(sp).lastSocAtMs, fileOf(sp).taken], [80, 0, 20]);
  // The panel's own figure once the guard has run out: an ordinary baseline again, and nothing of the Cores is left.
  alarm.update(20, 11 * MIN);
  const g = fileOf(sp);
  assert.deepEqual([g.lastSoc, g.lastSocAtMs, 'taken' in g, 'early' in g], [20, 11 * MIN, false, false]);
  assert.deepEqual(fired, [30, 20, 20], 'and the panel\'s own figure crosses what the Cores brought, as the version before crossed it here');
  // Nothing of it is left to be crossed a third time, in memory or on file.
  alarm = make();
  alarm.update(20, 12 * MIN);
  assert.deepEqual(fired, [30, 20, 20]);
});

test('v1.221.0 — A RUNG CROSSED ON THE CORES\' WORD IS CROSSED ONCE MORE when the panel\'s own figure crosses it, and no more than once', () => {
  const lines: string[] = [];
  const fired: Array<[number, boolean]> = [];
  const alarm = createBatterySocAlarm({ statePath: tmpState('again'), onCross: (t, primary) => { fired.push([t.pct, primary]); }, log: (m) => lines.push(m) });
  const step = (soc: number, m: number, beside: number | null = null) => { fired.length = 0; alarm.update(soc, m * MIN, beside); return [...fired]; };
  step(60, 0);
  assert.deepEqual(step(45, 11, 60), [[50, true]]);
  assert.deepEqual(step(39, 20, 60), [[40, true]]);
  assert.deepEqual(step(39, 21, 60), [], 'not again on the Cores\' word');
  // The panel is back at 38 %: 22 points under its last figure, which the guard takes.
  assert.deepEqual(step(38, 22), [[50, false], [40, true]], 'both, at the reading at which the version before crossed them');
  assert.match(lines[lines.length - 1], /crossed 40% \(low\) — SoC 38\.0% \[collapsed 2 same-tick crossings: 50%\(low\)\/40%\(low\) → one announcement at most, for 40%\] \[50%\/40% crossed before on the Cores' word, and once more now\]$/);
  assert.deepEqual(step(38, 23), []);
  assert.deepEqual(step(37, 24, 38), [], 'nor on the next stand-in');
  assert.deepEqual(step(30, 25), [[30, true]]);
  assert.doesNotMatch(lines[lines.length - 1], /crossed before/);
  // One reading that crosses a rung on the Cores' word and another on the panel's: one crossing each, the deepest primary.
  step(60, 40);
  assert.deepEqual(step(44, 41, 60), [[50, true]]);
  assert.deepEqual(step(39, 42, 49), [[50, false], [40, true]], 'the panel\'s kept figure, 49 now, crosses 50; the Cores\' reading crosses 40');
});

test('v1.221.0 — the consumer is told of each rung whether the PANEL\'S OWN FIGURE crossed it: what it keeps of a downgraded one depends on that', () => {
  const crossed: Array<[number, boolean]> = [];
  const alarm = createBatterySocAlarm({ statePath: tmpState('own'), onCross: (t, _primary, own) => { crossed.push([t.pct, own]); } });
  const step = (soc: number, m: number, beside: number | null = null) => { crossed.length = 0; alarm.update(soc, m * MIN, beside); return [...crossed]; };
  step(60, 0);
  assert.deepEqual(step(49, 1), [[50, true]]);
  assert.deepEqual(step(39, 12, 49), [[40, false]], 'the Cores\' word alone');
  // One body of the panel came between: its kept figure crosses 40 for itself, the Cores' reading crosses 30.
  assert.deepEqual(step(29, 13, 39), [[40, true], [30, false]]);
  assert.deepEqual(step(28, 14), [[30, true]]);
});

test('v1.221.0 — THE NIGHT NOBODY HEARD: every rung crossed on the Cores\' word is crossed again at the panel\'s return, after a restart too', () => {
  // 62 % when the panel goes dark at 21:00; its Cores bring the ladder to 9 % by the morning (every announcement of it
  // refused in quiet hours); the panel is back at 9 %, 53 points under its last figure: ten minutes later the guard is out.
  for (const restart of [false, true]) {
    const sp = tmpState('night');
    const fired: number[] = [];
    const make = () => createBatterySocAlarm({ statePath: sp, onCross: (t, primary) => { if (primary) fired.push(t.pct); } });
    let alarm = make();
    alarm.update(62, 0);
    for (let m = 10; m <= 500; m++) alarm.update(Math.max(9, 62 - Math.floor(m / 9)), m * MIN, 62);
    assert.deepEqual(fired, [50, 40, 30, 20, 15, 10]);
    if (restart) alarm = make();
    for (let m = 501; m <= 520; m++) alarm.update(9, m * MIN);
    assert.deepEqual(fired, [50, 40, 30, 20, 15, 10, 10], `restart ${restart}: once more, for the deepest`);
  }
});

test('v1.221.0 — forgetCores(): what was taken from one pool\'s Cores bears out no reading of another pool', () => {
  const run = (forget: boolean): number[] => {
    const fired: number[] = [];
    const alarm = makeAlarm((t) => fired.push(t.pct));
    alarm.update(80, 0);
    alarm.update(5, 1 * MIN, 80); // the first pool's Cores
    if (forget) alarm.forgetCores();
    alarm.update(0, 2 * MIN); // the other panel's first figure
    return fired;
  };
  assert.deepEqual(run(false), [8, 2], 'five points under the Cores\' last word: taken');
  assert.deepEqual(run(true), [8], 'refused, as any fall of 80 points in a minute');
});

test('v1.221.0 — what the file says of the Cores is read only as what it is: a finite number, and rungs of the ladder', () => {
  const start = (extra: object) => {
    const sp = tmpState('cores-bad');
    writeFileSync(sp, JSON.stringify({ armed: armedAbove(80, { 50: false, 40: false }), lastSoc: 80, lastSocAtMs: 0, ...extra }));
    const fired: number[] = [];
    const alarm = createBatterySocAlarm({ statePath: sp, onCross: (t) => { fired.push(t.pct); } });
    alarm.update(30, 1 * MIN);
    alarm.save();
    return { fired, file: fileOf(sp) };
  };
  assert.deepEqual(start({ taken: 33 }).fired, [30], 'a figure three points under it is borne out');
  for (const taken of ['33', null, {}, [33]]) assert.deepEqual(start({ taken }).fired, [], `not a finite number: ${JSON.stringify(taken)}`);
  assert.deepEqual(start({ early: [40, 99, 20] }).file.early, [20], '99 is no rung, and 40 the panel\'s own figure has crossed');
  assert.deepEqual(start({ early: [30], lastSoc: 40 }).fired, [30], 'a rung the Cores brought: crossed once more by the panel\'s own figure');
  for (const early of ['50', 7, { 40: true }, null]) assert.equal('early' in start({ early }).file, false, `not a list: ${JSON.stringify(early)}`);
});

test('v1.221.0 — save() writes the consumer\'s state at once and leaves the BASELINE of the file as the engine last wrote it', () => {
  const sp = tmpState('save');
  const downgraded = new Map<number, AlarmPriority>();
  const carry: SocAlarmCarry = { standIn: null };
  const alarm = createBatterySocAlarm({ onCross: () => {}, statePath: sp, downgraded, carry });
  // Never before the first reading: a file written then would carry a full arming map, and the next start would skip
  // the rule that keeps a boot at 18 % from speaking 50, 40, 30 and 20.
  carry.standIn = { pct: 55, atMs: 7, beside: 60, of: HOUSE };
  alarm.save();
  assert.equal(existsSync(sp), false);
  carry.standIn = null;
  alarm.update(63, 0); // the first reading: the engine writes its file (baseline 63 at 0)
  alarm.update(60, 1 * MIN); // no crossing, inside the five-minute throttle: memory moves, the file does not
  assert.deepEqual([fileOf(sp).lastSoc, fileOf(sp).lastSocAtMs], [63, 0]);
  carry.standIn = { pct: 55, atMs: 1 * MIN, beside: 60, of: HOUSE };
  downgraded.set(10, 'critical');
  alarm.save();
  const f = fileOf(sp);
  assert.deepEqual(f.standIn, { pct: 55, atMs: 1 * MIN, beside: 60, of: HOUSE });
  assert.deepEqual(f.downgraded, [10]);
  // The file's own baseline: its age decides, at the next start, how long the plausibility guard still stands.
  assert.deepEqual([f.lastSoc, f.lastSocAtMs], [63, 0]);
  assert.deepEqual(f.armed, armedAbove(63));
  // Emptied, the consumer's state leaves the file with the next save.
  carry.standIn = null;
  downgraded.clear();
  alarm.save();
  assert.equal('standIn' in fileOf(sp), false);
  assert.deepEqual(fileOf(sp).downgraded, []);
});

test('v1.221.0 — save() does not put off the engine\'s own five-minute save of the baseline', () => {
  const sp = tmpState('save-cadence');
  const carry: SocAlarmCarry = { standIn: null };
  const alarm = createBatterySocAlarm({ onCross: () => {}, statePath: sp, carry });
  alarm.update(63, 0);
  for (let m = 1; m <= 9; m++) {
    alarm.update(62, m * MIN);
    carry.standIn = m % 2 ? { pct: 61, atMs: m * MIN, beside: 62, of: HOUSE } : null; // what is held comes and goes: the consumer saves
    alarm.save();
  }
  assert.deepEqual([fileOf(sp).lastSoc, fileOf(sp).lastSocAtMs], [62, 5 * MIN], 'older than that, a restart would take a drop the guard still refuses');
});

test('v1.221.0 — the engine\'s own saves carry the consumer\'s state: a crossing, its record and what is held are one write', () => {
  const sp = tmpState('atomic');
  const downgraded = new Map<number, AlarmPriority>();
  const carry: SocAlarmCarry = { standIn: null };
  const alarm = createBatterySocAlarm({
    statePath: sp, downgraded, carry,
    onCross: (t) => { downgraded.set(t.pct, t.priority); }, // the consumer records the rung inside the crossing
  });
  alarm.update(12, 0);
  carry.standIn = { pct: 10, atMs: 1 * MIN, beside: 12, of: HOUSE };
  alarm.update(10, 1 * MIN, 12);
  const f = fileOf(sp);
  assert.deepEqual([f.armed['10'], f.early], [true, [10]], 'spent on the Cores\' word');
  assert.deepEqual(f.downgraded, [10], 'the record is on file with the rung it belongs to');
  assert.deepEqual(f.standIn, { pct: 10, atMs: 1 * MIN, beside: 12, of: HOUSE });
  assert.deepEqual([f.lastSoc, f.lastSocAtMs], [12, 0], 'and the baseline stays the panel\'s, as it was saved');
  // The next start: the rung is spent, so its record comes back.
  const back = new Map<number, AlarmPriority>();
  const again = createBatterySocAlarm({ statePath: sp, downgraded: back, onCross: () => assert.fail('nothing to cross') });
  assert.deepEqual([...back], [[10, 'critical']]);
  again.update(10, 2 * MIN, 12);
});

test('v1.221.0 — THE VERSION BEFORE, PUT BACK, stands where it would have stood: its map and its baseline are in the file, and the rungs crossed on the Cores\' word are still its to speak', () => {
  // The panel dark at 41 %, its Cores down to 9 %: 40 to 10 crossed on their word. Then the add-on goes back a version,
  // which knows nothing of `early`, `taken`, `downgraded` and `standIn`, and the panel answers with its 9 %.
  const sp = tmpState('rollback');
  const alarm = createBatterySocAlarm({ statePath: sp, onCross: () => {} });
  alarm.update(41, 0);
  for (let m = 1; m <= 32; m++) alarm.update(41 - m, m * MIN, 41);
  const f = fileOf(sp);
  assert.deepEqual(f.early, [40, 30, 20, 15, 10]);
  writeFileSync(sp, JSON.stringify({ armed: f.armed, lastSoc: f.lastSoc, lastSocAtMs: f.lastSocAtMs }));
  const fired: number[] = [];
  const before = createBatterySocAlarm({ statePath: sp, onCross: (t, primary) => { if (primary) fired.push(t.pct); } });
  for (let m = 33; m <= 45; m++) before.update(9, m * MIN);
  assert.deepEqual(fired, [10], 'the critical it owes: its rungs were never spent');
});

test('v1.221.0 — at a start the records come back only for rungs of the ladder that are DISARMED, each with its rung\'s own priority', () => {
  const sp = tmpState('records');
  // On file: 10 % and 4 % disarmed, 8 % armed (its record cannot be owed), 99 % is no rung of the ladder.
  writeFileSync(sp, JSON.stringify({ armed: armedAbove(12, { 10: false, 8: true, 4: false }), lastSoc: 12, lastSocAtMs: 0, downgraded: [4, 8, 10, 99] }));
  const downgraded = new Map<number, AlarmPriority>();
  createBatterySocAlarm({ onCross: () => {}, statePath: sp, downgraded });
  assert.deepEqual([...downgraded], [[10, 'critical'], [4, 'critical']]);
  // A file of an earlier version has no such list: none on record, as after every restart before this version.
  const old = tmpState('records-old');
  writeFileSync(old, JSON.stringify({ armed: armedAbove(12, { 10: false }), lastSoc: 12, lastSocAtMs: 0 }));
  const none = new Map<number, AlarmPriority>();
  createBatterySocAlarm({ onCross: () => {}, statePath: old, downgraded: none });
  assert.equal(none.size, 0);
  // A list that is not a list is read as none.
  const bad = tmpState('records-bad');
  writeFileSync(bad, JSON.stringify({ armed: armedAbove(12, { 10: false }), lastSoc: 12, lastSocAtMs: 0, downgraded: { 10: 'critical' } }));
  const noneBad = new Map<number, AlarmPriority>();
  createBatterySocAlarm({ onCross: () => {}, statePath: bad, downgraded: noneBad });
  assert.equal(noneBad.size, 0);
});

test('v1.221.0 — which records have been spoken on the Cores\' word is on file beside them, and comes back only with its record', () => {
  const sp = tmpState('told');
  const downgraded = new Map<number, AlarmPriority>([[10, 'critical'], [8, 'critical']]);
  const told = new Set<number>();
  const alarm = createBatterySocAlarm({ onCross: () => {}, statePath: sp, downgraded, told });
  alarm.update(7, 0);
  assert.equal('told' in fileOf(sp), false, 'none: nothing of it in the file');
  told.add(10);
  alarm.save();
  assert.deepEqual(fileOf(sp).told, [10]);
  const restart = (file?: Record<string, unknown>): [number[], number[]] => {
    if (file) writeFileSync(sp, JSON.stringify({ armed: armedAbove(12, { 10: false }), lastSoc: 12, lastSocAtMs: 0, ...file }));
    const back = { downgraded: new Map<number, AlarmPriority>(), told: new Set<number>() };
    createBatterySocAlarm({ onCross: () => {}, statePath: sp, ...back });
    return [[...back.downgraded.keys()], [...back.told]];
  };
  assert.deepEqual(restart(), [[10, 8], [10]]);
  assert.deepEqual(restart({ downgraded: [10, 8], told: [10, 8, 99] }), [[10], [10]], 'the 8 % rung is armed: its record does not come back, and no mark waits for the next one');
  for (const bad of [10, { 10: true }, null]) assert.deepEqual(restart({ downgraded: [10], told: bad }), [[10], []]);
});

test('v1.221.0 — with no state file, a first reading from the Cores sets the arming in silence, and bears out the panel\'s own figure after it', () => {
  const fired: number[] = [];
  const alarm = makeAlarm((t) => fired.push(t.pct));
  alarm.update(24, 0, 80);
  assert.deepEqual(fired, []);
  alarm.update(20, 1 * MIN); // sixty points below the panel's last figure, four below the Cores'
  assert.deepEqual(fired, [20]);
});

test('v1.221.0 — what the consumer held comes back only as three finite numbers and a serial, and only beside a COMPLETE arming state', () => {
  const start = (state: object): SocAlarmCarry => {
    const sp = tmpState('carry');
    writeFileSync(sp, JSON.stringify(state));
    const carry: SocAlarmCarry = { standIn: { pct: 1, atMs: 1, beside: 1, of: 'x' } }; // whatever the box held before is replaced
    createBatterySocAlarm({ onCross: () => {}, statePath: sp, carry });
    return carry;
  };
  const standIn = { pct: 31, atMs: 5 * MIN, beside: 40, of: HOUSE };
  assert.deepEqual(start({ armed: armedAbove(40), lastSoc: 40, lastSocAtMs: 0, standIn }).standIn, standIn);
  assert.deepEqual(start({ armed: armedAbove(40), lastSoc: 40, lastSocAtMs: 0, standIn: { ...standIn, extra: 'dropped' } }).standIn, standIn, 'only the four fields are taken');
  assert.equal(start({ armed: armedAbove(40), lastSoc: 40, lastSocAtMs: 0 }).standIn, null, 'a file of an earlier version: nothing held');
  for (const bad of [{ ...standIn, pct: '31' }, { ...standIn, atMs: null }, { pct: 31, atMs: 5, of: HOUSE }, { ...standIn, beside: Number.NaN }, { pct: 31, atMs: 5, beside: 40 }, { ...standIn, of: 7 }, 'x', 31, null]) {
    assert.equal(start({ armed: armedAbove(40), lastSoc: 40, lastSocAtMs: 0, standIn: bad }).standIn, null, `not three finite numbers and a serial: ${JSON.stringify(bad)}`);
  }
  // An arming state that is not complete (a ladder whose rungs changed, or no file): the first reading sets the arming
  // in silence, and that reading must be the figure the ladder read before it held anything of its own.
  const partial = armedAbove(40);
  delete partial['15'];
  assert.equal(start({ armed: partial, lastSoc: 40, lastSocAtMs: 0, standIn }).standIn, null);
  const noFile: SocAlarmCarry = { standIn: { pct: 1, atMs: 1, beside: 1, of: 'x' } };
  createBatterySocAlarm({ onCross: () => {}, statePath: tmpState('carry-nofile'), carry: noFile });
  assert.equal(noFile.standIn, null);
});

test('cleanup — remove tmp state files (best effort)', () => {
  for (const p of tmpPaths) {
    try {
      rmSync(p, { force: true });
    } catch {
      /* best effort */
    }
  }
});
