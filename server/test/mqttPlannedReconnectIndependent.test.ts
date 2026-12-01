import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The planned daily MQTT session rebuild, checked from its requirements rather than from its own tests:
 * when it may run, what holds it, how old a session can get, that it books nothing against the self-heal,
 * restarts and clock steps, a two-panel plant, and how much it logs.
 *
 * Every instant is built from a fixed calendar date in an explicit zone; the machine's clock and zone are
 * never read (the one exception, the write counter's own stamp, is used only as a difference).
 */

// Config-derived paths go to a throwaway dir BEFORE commands.ts (writeLog -> config) loads.
const tmp = mkdtempSync(join(tmpdir(), 'ef-planned-rebuild-indep-'));
process.env.DB_PATH = join(tmp, 'ecoflow.db');
process.env.WRITE_LOG_PATH = join(tmp, 'writes.log');
process.env.SELF_HEAL_STATE_PATH = join(tmp, 'self-heal-budget.json');

const P = await import('../src/plannedSessionRebuild.js');
const { zonedWallTimeMs, zonedParts, addDaysYmd } = await import('../src/siteTime.js');
const { buildApsREvModel, rateAt } = await import('../src/tariff.js');
const { resolveCheapWindow, nextOnPeakStartMs } = await import('../src/chargeWindows.js');
const { nightScheduleOf } = await import('../src/nightSchedule.js');
const { emptyCycle, asChargeLeg } = await import('../src/chargeCycle.js');
const { armFromPlan, emptyActuationState } = await import('../src/nightChargeActuator.js');
const { FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS } = await import('../src/nightForceCharge.js');
const SH = await import('../src/sessionSelfHeal.js');
const BR = await import('../src/blindRemediation.js');
const { debugSendCommand, deviceWriteActivity } = await import('../src/ecoflow/commands.js');
const { ecoflow } = await import('../src/ecoflow/rest.js');
type Readings = import('../src/plannedSessionRebuild.js').PlannedRebuildReadings;
type Decision = import('../src/plannedSessionRebuild.js').PlannedRebuildDecision;
type TariffModel = import('../src/tariff.js').TariffModel;
type ChargeLegState = import('../src/chargeCycle.js').ChargeLegState;
type ChargeCycleState = import('../src/chargeCycle.js').ChargeCycleState;
type SelfHealState = import('../src/sessionSelfHeal.js').SelfHealState;

const S = 1000;
const M = 60_000;
const H = 3_600_000;
const PHX = 'America/Phoenix';
const UTC = 'UTC';
const NYC = 'America/New_York';
const at = (zone: string, ymd: string, h: number, m: number, s = 0): number => zonedWallTimeMs(ymd, h, m, zone) + s * S;
const minuteOf = (t: number, zone: string): number => { const p = zonedParts(t, zone); return p.hour * 60 + p.minute; };
/** The APS preset, its windows pinned to an explicit zone (the preset reads the site zone otherwise). */
const aps = (zone: string): TariffModel => ({ ...buildApsREvModel(), timezone: zone });

/* ── a world the scheduler reads, and a harness that records what it did ──────────────────────────── */

interface World {
  opened: number | null;
  blind: 'idle' | 'remediating' | 'failed' | 'unavailable';
  starved: number | null;
  canRemediate: boolean;
  inFlight: number;
  lastEnded: number | null;
  actuationTick: boolean;
  chargeNowVerify: boolean;
  forceChargeOn: boolean;
  nightCharge: string | null;
  tariffWindow: string | null;
  evening: { fireMin: number; cutoffMin: number } | null;
  throwOnRead: boolean;
}
const clearWorld = (opened: number | null): World => ({
  opened, blind: 'idle', starved: null, canRemediate: true, inFlight: 0, lastEnded: null, actuationTick: false, chargeNowVerify: false,
  forceChargeOn: false, nightCharge: null, tariffWindow: null, evening: { fireMin: 21 * 60 + 30, cutoffMin: 23 * 60 },
  throwOnRead: false,
});
const readingsOf = (w: World): Readings => ({
  sessionOpenedAtMs: w.opened,
  selfHeal: { blindPhase: w.blind, starvedSinceMs: w.starved, canRemediate: w.canRemediate },
  writes: { inFlight: w.inFlight, lastEndedAtMs: w.lastEnded, actuationTick: w.actuationTick, chargeNowVerify: w.chargeNowVerify },
  forceChargeOn: w.forceChargeOn, nightCharge: w.nightCharge, tariffWindow: w.tariffWindow, evening: w.evening,
});

function harness(zone: string, armedAtMs: number, w: World, onRebuild?: (t: number) => void, hourOf?: (ymd: string) => number | null) {
  const reads: number[] = [];
  const rebuilds: number[] = [];
  const lines: string[] = [];
  let now = NaN;
  const s = new P.PlannedRebuildScheduler({
    armedAtMs, zone, hourOf,
    read: (t) => { reads.push(t); if (w.throwOnRead) throw new Error('reading failed'); return readingsOf(w); },
    rebuild: () => { rebuilds.push(now); onRebuild?.(now); },
    log: (m) => lines.push(m),
  });
  const tick = (t: number): Decision => { now = t; return s.tick(t); };
  return { tick, reads, rebuilds, lines };
}
/** A rebuild opens the next session a couple of seconds later (certificate fetch and connect). */
const reopen = (w: World) => (t: number) => { w.opened = t + 2 * S; };

/* ══ (when) one rebuild a site day, inside 20:00–21:00 on the site clock, nothing read outside it ═══════ */

test('one rebuild per site day at 20:00 on the zone\'s wall clock, and nothing is read outside 20:00–21:00 (incl. both daylight-saving days)', () => {
  const runs: Array<[string, string]> = [[PHX, '2026-11-17'], [UTC, '2026-11-17'], [NYC, '2026-03-07'], [NYC, '2026-10-31']];
  for (const [zone, first] of runs) {
    const w = clearWorld(at(zone, first, 0, 0) - 30 * H);
    const h = harness(zone, at(zone, first, 0, 0) - 24 * H, w, reopen(w));
    const days = [first, addDaysYmd(first, 1), addDaysYmd(first, 2)];
    for (let t = at(zone, days[0], 0, 0); t < at(zone, addDaysYmd(first, 3), 0, 0); t += M) h.tick(t);
    assert.deepEqual(h.rebuilds, days.map((d) => at(zone, d, 20, 0)), `${zone}: rebuilt at the first minute of each day's window`);
    for (const r of h.reads) {
      const m = minuteOf(r, zone);
      assert.ok(m >= 20 * 60 && m < 21 * 60, `${zone}: read at minute ${m}, outside the window`);
    }
    assert.equal(h.reads.length, 3, `${zone}: one reading per day (the rebuild spends the day)`);
    assert.equal(h.lines.length, 3);
  }
});

test('nothing before the first planned time after start-up: started at or after 20:00 the day is not tried; started 19:59 the young session is not rebuilt', () => {
  const zone = PHX;
  for (const [h0, m0] of [[20, 0], [20, 30], [20, 59]] as const) {
    const start = at(zone, '2026-11-18', h0, m0);
    const w = clearWorld(start - 40 * H); // even a session that looks old is not rebuilt before the first planned time
    const h = harness(zone, start, w, reopen(w));
    for (let t = start; t < at(zone, '2026-11-19', 20, 0); t += M) h.tick(t);
    assert.deepEqual(h.reads, [], `started ${h0}:${m0}: nothing read before the next day's 20:00`);
    assert.deepEqual(h.rebuilds, []);
    assert.deepEqual(h.lines, []);
    h.tick(at(zone, '2026-11-19', 20, 0));
    assert.deepEqual(h.rebuilds, [at(zone, '2026-11-19', 20, 0)]);
  }
  // Started a moment before 20:00: a restart opened its session, which is far too young to rebuild.
  const start = at(zone, '2026-11-18', 19, 59, 30);
  const w = clearWorld(start + 5 * S);
  const h = harness(zone, start, w, reopen(w));
  for (let t = at(zone, '2026-11-18', 20, 0); t < at(zone, '2026-11-19', 21, 0); t += M) h.tick(t);
  assert.deepEqual(h.rebuilds, [at(zone, '2026-11-19', 20, 0)], 'not the start-up day; the next day at 20:00');
  assert.equal(h.lines.filter((l) => l.includes('skipped')).length, 1, 'one young line on the start-up day');
});

/* ══ (a) never inside a charge window, near the evening plan, while a force-charge is ON or a write is open ══ */

test('on the APS preset no tariff period is open, or opens within 30 min, at any minute of 20:00–21:00 on any day of a year', () => {
  const zone = PHX;
  const model = aps(zone);
  let ymd = '2026-01-01';
  for (let i = 0; i < 365; i++, ymd = addDaysYmd(ymd, 1)) {
    for (let m = 0; m < 60; m++) {
      const t = at(zone, ymd, 20, m);
      assert.equal(rateAt(model, t).periodId, 'off_peak', `${ymd} 20:${m}`);
      assert.equal(rateAt(model, t + 30 * M).periodId, 'off_peak', `${ymd} 20:${m} + 30 min`);
      assert.equal(P.tariffWindowNear(model, t), null, `${ymd} 20:${m}`);
    }
  }
});

test('a tariff window at 20:00, or opening within 30 min, holds the rebuild; read from the model, not a constant', () => {
  const zone = PHX;
  const base = aps(zone);
  const cents = { summer: null, winter: null };
  // On-peak running through the planned hour: held the whole window.
  const lateOnPeak: TariffModel = { ...base, planId: 'custom', periods: [{ id: 'on_peak', label: '', startHour: 16, endHour: 21, weekdays: null, seasons: null, centsBySeason: cents, onPeak: true }], cheapPeriodId: null };
  // A cheap window opening at 21:00: allowed until 20:29, held from 20:30.
  const earlyCheap: TariffModel = { ...base, planId: 'custom', periods: [{ id: 'cheap', label: '', startHour: 21, endHour: 5, weekdays: null, seasons: null, centsBySeason: cents }], cheapPeriodId: 'cheap' };
  for (let m = 0; m < 60; m++) {
    const t = at(zone, '2026-11-18', 20, m);
    assert.notEqual(P.tariffWindowNear(lateOnPeak, t), null, `on-peak at 20:${m}`);
    assert.equal(P.tariffWindowNear(earlyCheap, t) == null, m < 30, `cheap window from 21:00, at 20:${m}`);
  }
  // Wired through the decision: a held minute is a 'tariff' skip and never a rebuild.
  const w = clearWorld(at(zone, '2026-11-17', 20, 0));
  const h = harness(zone, at(zone, '2026-11-17', 12, 0), w, reopen(w));
  for (let t = at(zone, '2026-11-18', 20, 0); t < at(zone, '2026-11-18', 21, 0); t += M) {
    w.tariffWindow = P.tariffWindowNear(lateOnPeak, t);
    assert.equal((h.tick(t) as { reason?: string }).reason, 'tariff');
  }
  assert.deepEqual(h.rebuilds, []);
});

/** Every minute of the planned hour starting at `startMin` on `ymd` is clear of the tariff and the evening plan. */
function assertHourQuiet(zone: string, ymd: string, model: TariffModel, evening: { fireMin: number; cutoffMin: number }, startMin: number, label: string): void {
  for (let m = startMin; m < startMin + 60; m++) {
    const t = at(zone, ymd, Math.floor(m / 60), m % 60);
    assert.equal(P.tariffWindowNear(model, t), null, `${label}: tariff at minute ${m}`);
    assert.ok(m + 30 < evening.fireMin || m >= evening.cutoffMin, `${label}: minute ${m} near the evening plan (${evening.fireMin}–${evening.cutoffMin})`);
  }
}
/** A day of minute ticks through the scheduler with its real planned hour: the rebuild times, lines and reads. */
function runDay(zone: string, ymd: string, model: TariffModel, evening: { fireMin: number; cutoffMin: number } | null) {
  const w = clearWorld(at(zone, ymd, 0, 0) - 30 * H);
  w.evening = evening;
  const h = harness(zone, at(zone, ymd, 0, 0) - 24 * H, w, reopen(w), (d) => P.plannedHourStart(d, zone, model, evening));
  for (let t = at(zone, ymd, 0, 0); t < at(zone, addDaysYmd(ymd, 1), 0, 0); t += M) {
    w.tariffWindow = P.tariffWindowNear(model, t);
    h.tick(t);
  }
  return h;
}

test('★★ the planned hour is read from the evening plan in effect: an earlier evening time moves it off 20:00, never into the plan', () => {
  const zone = PHX;
  const model = aps(zone);
  const expected: Record<string, number> = { '21:30': 20 * 60, '22:0': 20 * 60, '21:0': 19 * 60 + 30 };
  for (const [hr, mi] of [[19, 0], [20, 0], [20, 30], [21, 0], [21, 30], [22, 0]] as const) {
    const sched = nightScheduleOf(model, { hour: hr, minute: mi });
    const evening = { fireMin: sched.notify.fireMin, cutoffMin: sched.eveningCutoffMin };
    for (const ymd of ['2026-11-18', '2026-11-21', '2026-07-15']) {
      const start = P.plannedHourStart(ymd, zone, model, evening);
      assert.ok(start != null, `evening ${hr}:${mi} on ${ymd}: a planned hour`);
      if (expected[`${hr}:${mi}`] != null) assert.equal(start, expected[`${hr}:${mi}`], `evening ${hr}:${mi} on ${ymd}`);
      assertHourQuiet(zone, ymd, model, evening, start!, `evening ${hr}:${mi} on ${ymd}`);
      const h = runDay(zone, ymd, model, evening);
      assert.deepEqual(h.rebuilds, [at(zone, ymd, Math.floor(start! / 60), start! % 60)], `evening ${hr}:${mi} on ${ymd}: rebuilt once, at its planned hour`);
      for (const r of h.reads) assert.ok(minuteOf(r, zone) >= start! && minuteOf(r, zone) < start! + 60, 'read only inside it');
    }
  }
});

test('★★ the planned hour is read from the tariff in effect: a plan whose window covers 20:00 moves it; a day with no clear hour logs once and rebuilds nothing', () => {
  const zone = PHX;
  const base = aps(zone);
  const cents = { summer: 20, winter: 20 };
  // A two-tier plan charging off-peak: on-peak 15–20 on weekdays, so its cheap window runs 20:00–15:00.
  const twoTier: TariffModel = { ...base, planId: 'two_tier', periods: [{ id: 'on_peak', label: '', startHour: 15, endHour: 20, weekdays: [1, 2, 3, 4, 5], seasons: null, centsBySeason: cents, onPeak: true }], cheapPeriodId: 'off_peak', holidays: [] };
  const s2 = nightScheduleOf(twoTier, { hour: 21, minute: 30 });
  const ev2 = { fireMin: s2.notify.fireMin, cutoffMin: s2.eveningCutoffMin };
  assert.equal(P.plannedHourStart('2026-11-18', zone, twoTier, ev2), null, 'a weekday has no clear hour');
  const wed = runDay(zone, '2026-11-18', twoTier, ev2);
  assert.deepEqual(wed.rebuilds, []);
  assert.deepEqual(wed.reads, [], 'nothing read');
  assert.equal(wed.lines.length, 1, 'one line for the day');
  assert.match(wed.lines[0], /^mqtt: planned session rebuild skipped today — no hour of the site day is clear/);
  for (const ymd of ['2026-11-21', '2026-11-22']) {
    const start = P.plannedHourStart(ymd, zone, twoTier, ev2);
    assert.ok(start != null && start !== 20 * 60, `${ymd}: a weekend hour off 20:00`);
    assertHourQuiet(zone, ymd, twoTier, ev2, start!, ymd);
    assert.equal(runDay(zone, ymd, twoTier, ev2).rebuilds.length, 1);
  }
  // On-peak 16–21 every day and an overnight cheap period 0–6: the afternoon.
  const late: TariffModel = { ...base, planId: 'custom', periods: [{ id: 'on_peak', label: '', startHour: 16, endHour: 21, weekdays: null, seasons: null, centsBySeason: cents, onPeak: true }, { id: 'overnight', label: '', startHour: 0, endHour: 6, weekdays: null, seasons: null, centsBySeason: cents }], cheapPeriodId: 'overnight', holidays: [] };
  const s3 = nightScheduleOf(late, { hour: 21, minute: 30 });
  const ev3 = { fireMin: s3.notify.fireMin, cutoffMin: s3.eveningCutoffMin };
  const start3 = P.plannedHourStart('2026-11-18', zone, late, ev3);
  assert.ok(start3 != null);
  assertHourQuiet(zone, '2026-11-18', late, ev3, start3!, 'on-peak 16–21');
  assert.equal(runDay(zone, '2026-11-18', late, ev3).rebuilds.length, 1);
});

/** Wednesday 2026-11-18's evening plan, armed at 21:30 for its resolved window (Wed 23:00 – Thu 05:00). */
function weekdayLeg(zone: string): ChargeLegState {
  const model = aps(zone);
  const t = at(zone, '2026-11-18', 21, 30);
  const w = resolveCheapWindow((x) => rateAt(model, x).periodId, t, 'overnight', 30)!;
  assert.deepEqual(w, { startMs: at(zone, '2026-11-18', 23, 0), endMs: at(zone, '2026-11-19', 5, 0) });
  const leg = armFromPlan(emptyActuationState(), '2026-11-18',
    { chargeTonight: true, basisComplete: true, buyKwh: 12, setpointSocPct: 45, window: w }, t, 30, false, nextOnPeakStartMs(model, w.startMs));
  assert.ok(leg != null, 'the evening plan arms');
  return asChargeLeg(leg);
}

test('the night-charge record holds the rebuild while armed, applied, restoring, force-charging or owing a ceiling, and releases it once read back', () => {
  const zone = PHX;
  const T = at(zone, '2026-11-19', 20, 0); // Thursday 20:00, the next planned time
  const leg = weekdayLeg(zone);
  const cyc = (active: ChargeLegState, more: Partial<ChargeCycleState> = {}): ChargeCycleState => ({ ...emptyCycle(), active, ...more });
  const applied = { ...leg, appliedAtMs: at(zone, '2026-11-18', 23, 0), applyVerifiedAtMs: at(zone, '2026-11-18', 23, 4), priorReservePct: 30 };
  const restored = { ...applied, revertedAtMs: at(zone, '2026-11-19', 5, 0) };
  const verified = { ...restored, revertVerifiedAtMs: at(zone, '2026-11-19', 5, 3) };

  assert.equal(P.nightChargeHold(emptyCycle(), T, 30), null, 'nothing armed: nothing holds');
  // Armed with nothing written, its write (the 23:00 open) more than 30 min away: nothing to reach yet.
  assert.equal(P.nightChargeHold(cyc(leg), at(zone, '2026-11-18', 22, 0), 30), null, 'armed, its write an hour away');
  assert.equal(P.nightChargeHold(cyc(leg), at(zone, '2026-11-18', 22, 29, 59), 30), null, 'armed, its write just over 30 min away');
  assert.notEqual(P.nightChargeHold(cyc(leg), at(zone, '2026-11-18', 22, 30), 30), null, 'armed, its write within 30 min');
  assert.notEqual(P.nightChargeHold(cyc(leg), at(zone, '2026-11-18', 23, 10), 30), null, 'window open, not yet written');
  assert.notEqual(P.nightChargeHold(cyc({ ...leg, applyAttemptedAtMs: at(zone, '2026-11-18', 21, 40) }), at(zone, '2026-11-18', 22, 0), 30), null,
    'a write attempted early holds it, however far the window');
  assert.notEqual(P.nightChargeHold(cyc({ ...leg, windowStartMs: null }), at(zone, '2026-11-18', 22, 0), 30), null, 'an armed leg with no window holds it');
  assert.notEqual(P.nightChargeHold(cyc(applied), T, 45), null, 'applied, never restored');
  assert.notEqual(P.nightChargeHold(cyc(restored), T, 45), null, 'restore sent, the panel still reads the raise');
  assert.notEqual(P.nightChargeHold(cyc(restored), T, 30), null, 'restore sent, not yet read back');
  assert.equal(P.nightChargeHold(cyc(verified), T, 30), null, 'restored and read back');

  const fcOn = { ...verified, forceChargeOnAtMs: at(zone, '2026-11-19', 2, 0), forceChargeSlots: [1, 2] };
  assert.notEqual(P.nightChargeHold(cyc(fcOn), T, 30), null, 'force-charge ON, OFF not sent');
  const fcOffSent = { ...fcOn, forceChargeOffAtMs: at(zone, '2026-11-19', 4, 40) };
  assert.notEqual(P.nightChargeHold(cyc(fcOffSent), T, 30), null, 'force-charge OFF sent, not verified');
  assert.equal(P.nightChargeHold(cyc({ ...fcOffSent, forceChargeOffVerifiedAtMs: at(zone, '2026-11-19', 4, 44) }), T, 30), null, 'OFF verified');

  assert.notEqual(P.nightChargeHold(cyc(verified, { pendingLegs: [leg] }), T, 30), null, 'a leg armed behind the active one');
  assert.notEqual(P.nightChargeHold(cyc(verified, { trailing: fcOffSent }), T, 30), null, 'a trailing leg still confirming its OFF');

  const owed = { ...verified, forceChargeCeilingPriorPct: 95 };
  assert.notEqual(P.nightChargeHold(cyc(owed), T, 30), null, 'the panel ceiling still to be restored');
  assert.equal(P.nightChargeHold(cyc({ ...owed, forceChargeCeilingRestoreAttempts: FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS }), T, 30), null,
    'restore attempts spent: it travels on with the next leg (as arming does)');

  // Through the decision, each is a skip and never a rebuild.
  const d = (over: Partial<World>) => P.decidePlannedRebuild({
    ...readingsOf({ ...clearWorld(T - 30 * H), ...over }), nowMs: T, zone, armedAtMs: T - 48 * H, lastRebuildDay: null,
  });
  assert.deepEqual([d({ nightCharge: P.nightChargeHold(cyc(applied), T, 45) }).kind, (d({ nightCharge: 'x' }) as { reason?: string }).reason], ['skip', 'night-charge']);
  assert.equal((d({ forceChargeOn: true }) as { reason?: string }).reason, 'force-charge');
  assert.equal((d({ chargeNowVerify: true }) as { reason?: string }).reason, 'write');
  assert.equal((d({ actuationTick: true }) as { reason?: string }).reason, 'write');
  assert.equal(d({}).kind, 'rebuild');
});

test('a slot force-charging on EITHER panel holds the rebuild (one session serves both); a non-panel device never does', () => {
  const panel = (on: boolean) => ({ projection: { kind: 'shp2', sources: [{ forceCharge: 'FORCE_CHARGE_OFF' }, { forceCharge: on ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF' }, null] } });
  assert.equal(P.panelForceChargeOn({ A: panel(false), B: panel(false) }), false);
  assert.equal(P.panelForceChargeOn({ A: panel(false), B: panel(true) }), true, 'the second panel');
  assert.equal(P.panelForceChargeOn({ A: panel(true), B: undefined }), true, 'the first panel');
  assert.equal(P.panelForceChargeOn({ C: { projection: { kind: 'dpu', sources: [{ forceCharge: 'FORCE_CHARGE_ON' }] } } }), false);
  assert.equal(P.panelForceChargeOn({ D: { projection: { kind: 'shp2' } } }), false, 'no sources read: nothing ON');
});

test('★ a device write in flight (the real write counter) holds the rebuild, and so does one that returned under 5 min ago', async () => {
  const zone = PHX;
  const original = ecoflow.sendCommand;
  try {
    let release!: () => void;
    ecoflow.sendCommand = () => new Promise((res) => { release = () => res({}); });
    const w = clearWorld(at(zone, '2026-11-17', 20, 0));
    const T0 = at(zone, '2026-11-18', 20, 0);
    // The scheduler reads the counter; its return stamp is mapped onto the simulated clock by difference.
    let simReturn = NaN;
    let realReturn = NaN;
    const sync = () => {
      const a = deviceWriteActivity();
      w.inFlight = a.inFlight;
      w.lastEnded = a.lastEndedAtMs == null || Number.isNaN(realReturn) ? null : simReturn + (a.lastEndedAtMs - realReturn);
    };
    const h = harness(zone, at(zone, '2026-11-17', 12, 0), w, reopen(w));
    const p = debugSendCommand({ sn: 'TESTSN', body: { x: 1 }, source: {} });
    for (let t = T0; t <= T0 + 10 * M; t += M) { sync(); assert.equal((h.tick(t) as { reason?: string }).reason, 'write', 'in flight'); }
    release();
    await p;
    simReturn = T0 + 10 * M + 30 * S;
    realReturn = Date.now();
    for (let t = T0 + 11 * M; t <= T0 + 15 * M; t += M) { sync(); assert.equal((h.tick(t) as { reason?: string }).reason, 'write', 'returned under 5 min ago'); }
    sync();
    assert.equal(h.tick(T0 + 16 * M).kind, 'rebuild', 'more than 5 min after it returned');
    assert.deepEqual(h.rebuilds, [T0 + 16 * M]);
    assert.equal(h.lines.filter((l) => l.includes('skipped')).length, 1, 'both write holds are one reason: one line');
  } finally {
    ecoflow.sendCommand = original;
  }
});

test('★ a write that STARTS as the rebuild runs: the guards were read in the same tick, the rebuild runs once, and the day is spent', async () => {
  const zone = PHX;
  const original = ecoflow.sendCommand;
  try {
    let release!: () => void;
    ecoflow.sendCommand = () => new Promise((res) => { release = () => res({}); });
    const w = clearWorld(at(zone, '2026-11-17', 20, 0));
    let pending: Promise<unknown> | null = null;
    const h = harness(zone, at(zone, '2026-11-17', 12, 0), w, (t) => {
      w.opened = t + 2 * S;
      pending = debugSendCommand({ sn: 'TESTSN', body: { y: 1 }, source: {} }); // a write begins as the session is torn down
    });
    const T0 = at(zone, '2026-11-18', 20, 0);
    assert.equal(h.tick(T0).kind, 'rebuild');
    assert.deepEqual(h.reads, [T0], 'the readings that allowed it were taken in the rebuild\'s own tick');
    assert.equal(deviceWriteActivity().inFlight, 1);
    for (let t = T0 + M; t < at(zone, '2026-11-18', 21, 0); t += M) assert.equal(h.tick(t).kind, 'notYet');
    assert.deepEqual(h.rebuilds, [T0], 'one rebuild; no second one while or after the write runs');
    assert.deepEqual(h.reads, [T0], 'nothing read for the rest of the day');
    release();
    await pending;
    assert.equal(deviceWriteActivity().inFlight, 0);
  } finally {
    ecoflow.sendCommand = original;
  }
});

/* ══ (b) the age bound ═════════════════════════════════════════════════════════════════════════════ */

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test('THE AGE BOUND: with random self-heals, restarts and guards that hold for part of the window, no session reaches 30 h + a tick (+1 h across a daylight-saving change)', () => {
  const cases: Array<[string, string, number]> = [[PHX, '2026-11-02', 11], [UTC, '2026-01-05', 12], [NYC, '2026-02-23', 13], [NYC, '2026-10-12', 14]];
  let worst = 0;
  for (const [zone, first, seed] of cases) {
    const r = rng(seed);
    const start = at(zone, first, 9, 0);
    const w = clearWorld(start + 30 * S);
    let h = harness(zone, start, w, reopen(w));
    let maxAge = 0;
    let planned = 0;
    let ymd = first;
    for (let day = 0; day < 56; day++, ymd = addDaysYmd(ymd, 1)) {
      const healAt = r() < 0.35 ? at(zone, ymd, 0, 0) + Math.floor(r() * 1440) * M : null;
      const restartAt = r() < 0.06 ? at(zone, ymd, 0, 0) + Math.floor(r() * 1440) * M : null;
      const blockMin = r() < 0.4 ? 1 + Math.floor(r() * 59) : 0;
      const end = at(zone, addDaysYmd(ymd, 1), 0, 0);
      for (let t = at(zone, ymd, 0, 0); t < end; t += M) {
        if (t === healAt) w.opened = t + 90 * S;
        if (t === restartAt) { w.opened = t + 30 * S; h = harness(zone, t, w, reopen(w)); }
        const m = minuteOf(t, zone);
        w.inFlight = m >= 20 * 60 && m < 20 * 60 + blockMin ? 1 : 0;
        if (w.opened != null && t > w.opened) maxAge = Math.max(maxAge, t - w.opened);
        if (h.tick(t).kind === 'rebuild') planned++;
      }
    }
    const allowance = zone === NYC ? H : 0;
    assert.ok(maxAge <= 30 * H + M + allowance, `${zone} from ${first}: a session reached ${(maxAge / H).toFixed(2)} h`);
    assert.ok(planned >= 25, `${zone}: ${planned} planned rebuilds in 8 weeks`);
    worst = Math.max(worst, maxAge);
  }
  assert.ok(worst > 28 * H, 'the simulation reached the late-afternoon heal followed by a held window (not vacuous)');
});

/**
 * Weeks of minute ticks on the APS preset with the night-charge legs the evening job really arms: at 21:30 each
 * evening the plan's resolved overnight window (resolveCheapWindow; a Saturday plan resolves Monday 00:00–05:00,
 * and a plan before a holiday the next charge night) is armed through armFromPlan, written at its open, restored
 * at its close and read back three minutes after each. A session ends EXPIRY after it opened (the observed
 * ~48 h), and the self-heal then opens a new one seven minutes later. The scheduler's planned hour is the real
 * one (plannedHourStart) on the real evening span.
 */
const EXPIRY = 47 * H + 53 * M;
function simulateArmedWeeks(zone: string, startYmd: string, days: number, opts: { healAt?: number[]; armEvery?: (ymd: string) => boolean } = {}) {
  const model = aps(zone);
  const evening = { fireMin: 21 * 60 + 30, cutoffMin: 23 * 60 };
  let cycle: ChargeCycleState = emptyCycle();
  const start = at(zone, startYmd, 12, 0);
  const w = clearWorld(start);
  const h = harness(zone, start - M, w, reopen(w), (ymd) => P.plannedHourStart(ymd, zone, model, evening));
  const stalls: number[] = [];
  const skipReasons = new Set<string>();
  let armed = 0;
  let maxAge = 0;
  for (let t = start; t < start + days * 24 * H; t += M) {
    const p = zonedParts(t, zone);
    if (p.hour * 60 + p.minute === evening.fireMin && (opts.armEvery?.(p.ymd) ?? true)) {
      const win = resolveCheapWindow((x) => rateAt(model, x).periodId, t, 'overnight', 30);
      if (win != null) {
        const leg = armFromPlan(emptyActuationState(), p.ymd, { chargeTonight: true, basisComplete: true, buyKwh: 12, setpointSocPct: 45, window: win }, t, 30, false, nextOnPeakStartMs(model, win.startMs));
        if (leg != null) { cycle = { ...emptyCycle(), active: asChargeLeg(leg) }; armed++; }
      }
    }
    const a = cycle.active;
    if (a.day != null && a.windowStartMs === t) cycle = { ...cycle, active: { ...a, applyAttemptedAtMs: t, appliedAtMs: t, priorReservePct: 30 } };
    if (a.appliedAtMs != null && a.applyVerifiedAtMs == null && t === a.appliedAtMs + 3 * M) cycle = { ...cycle, active: { ...a, applyVerifiedAtMs: t } };
    if (a.applyVerifiedAtMs != null && a.revertedAtMs == null && t === a.windowEndMs) cycle = { ...cycle, active: { ...a, revertedAtMs: t } };
    if (a.revertedAtMs != null && a.revertVerifiedAtMs == null && t === a.revertedAtMs + 3 * M) cycle = { ...cycle, active: { ...a, revertVerifiedAtMs: t } };
    const c = cycle.active;
    const live = c.appliedAtMs != null && c.revertVerifiedAtMs == null ? c.targetPct : 30;
    for (const x of opts.healAt ?? []) if (t === x) w.opened = t + 2 * M;
    if (w.opened != null && t - w.opened >= EXPIRY) { stalls.push(t); w.opened = t + 7 * M; }
    if (w.opened != null) maxAge = Math.max(maxAge, t - w.opened);
    w.nightCharge = P.nightChargeHold(cycle, t, live);
    w.tariffWindow = P.tariffWindowNear(model, t);
    w.evening = evening;
    const d = h.tick(t);
    if (d.kind === 'skip') skipReasons.add(d.reason);
  }
  return { rebuilds: h.rebuilds, stalls, skipReasons, maxAge, armed };
}

test('★★★ THE APS WEEKEND, with the legs the evening job really arms: Sunday is not held by Monday\'s armed leg, and no session nears the expiry', () => {
  const zone = PHX;
  // Two weeks from Friday 2026-11-20: every evening arms (a Saturday plan arms Monday 00:00–05:00).
  const r = simulateArmedWeeks(zone, '2026-11-20', 14);
  assert.ok(r.armed >= 12, `${r.armed} legs armed`);
  assert.deepEqual(r.stalls, [], 'no session reaches the expiry');
  assert.equal(r.rebuilds.length, 14, 'a planned rebuild every day, Sunday included');
  for (const t of r.rebuilds) assert.equal(minuteOf(t, zone), 20 * 60, 'at 20:00');
  assert.ok(!r.skipReasons.has('night-charge'), 'no planned hour is held by a leg whose write is hours away');
  assert.ok(r.maxAge <= 24 * H + M, `the oldest session ${(r.maxAge / H).toFixed(2)} h`);
  // Sunday 20:00 with Saturday's leg armed for Monday 00:00: that leg holds nothing.
  const sat = '2026-11-21';
  const win = resolveCheapWindow((x) => rateAt(aps(zone), x).periodId, at(zone, sat, 21, 30), 'overnight', 30)!;
  assert.deepEqual(win, { startMs: at(zone, '2026-11-23', 0, 0), endMs: at(zone, '2026-11-23', 5, 0) }, 'the documented weekend window');
  const leg = asChargeLeg(armFromPlan(emptyActuationState(), sat, { chargeTonight: true, basisComplete: true, buyKwh: 12, setpointSocPct: 45, window: win },
    at(zone, sat, 21, 30), 30, false, nextOnPeakStartMs(aps(zone), win.startMs))!);
  assert.equal(P.nightChargeHold({ ...emptyCycle(), active: leg }, at(zone, '2026-11-22', 20, 0), 30), null);
  assert.notEqual(P.nightChargeHold({ ...emptyCycle(), active: leg }, at(zone, '2026-11-22', 23, 30), 30), null, 'it holds from 30 min before its write');

  // A self-heal on Saturday at 16:30: Saturday's hour finds the session young, Sunday's rebuilds it.
  const healed = simulateArmedWeeks(zone, '2026-11-20', 5, { healAt: [at(zone, sat, 16, 30)] });
  assert.deepEqual(healed.stalls, [], 'the expiry does not reach Monday\'s on-peak');
  assert.ok(healed.rebuilds.includes(at(zone, '2026-11-22', 20, 0)), 'Sunday 20:00');
  assert.ok(!healed.rebuilds.includes(at(zone, sat, 20, 0)), 'Saturday is young');
  assert.ok(healed.maxAge < 30 * H, `the oldest session ${(healed.maxAge / H).toFixed(2)} h`);
});

test('a holiday Monday: Sunday\'s plan arms Tuesday 00:00, and Monday is not held by it', () => {
  const zone = PHX;
  const model = aps(zone);
  assert.ok(model.holidays.includes('2026-09-07'), 'Labor Day is an APS holiday');
  const win = resolveCheapWindow((x) => rateAt(model, x).periodId, at(zone, '2026-09-06', 21, 30), 'overnight', 30)!;
  assert.equal(win.startMs, at(zone, '2026-09-08', 0, 0), 'the Sunday plan resolves Tuesday 00:00');
  const r = simulateArmedWeeks(zone, '2026-09-04', 7);
  assert.deepEqual(r.stalls, []);
  assert.equal(r.rebuilds.length, 7);
  assert.ok(r.rebuilds.includes(at(zone, '2026-09-06', 20, 0)) && r.rebuilds.includes(at(zone, '2026-09-07', 20, 0)), 'Sunday and the holiday');
  assert.ok(r.maxAge <= 24 * H + M);
});

/* ══ (c) accounting: no heal, no incident, no blind episode; a failed planned rebuild is an ordinary outage ══ */

test('★★★ a planned rebuild leaves the heal budget, the cooldown and the onset as they were; its failure is remediated as any outage; with the budget spent it does not run', () => {
  const zone = PHX;
  const T = at(zone, '2026-11-18', 20, 0);
  for (const spent of [false, true]) {
    BR.resetBlindRemediation();
    const state: SelfHealState = { starvedSinceMs: null, lastHealMs: T - 2 * H, healTimesMs: spent ? [1, 2, 3, 4, 5, 6].map((k) => T - k * H) : [T - 20 * H, T - 2 * H] };
    const before = structuredClone(state);
    const w = clearWorld(T - 25 * H);
    w.starved = state.starvedSinceMs;
    w.canRemediate = SH.canRemediateNow(state, T);
    const h = harness(zone, T - 30 * H, w, reopen(w));
    const d = h.tick(T);
    if (!spent) assert.deepEqual(h.rebuilds, [T]);
    else {
      assert.equal((d as { reason?: string }).reason, 'no-remedy', 'no working session is torn down when no remedy is left');
      assert.deepEqual(h.rebuilds, []);
    }
    assert.deepEqual(state, before, 'nothing booked, nothing reset');
    // No data comes back: the blind alert goes active 5 min after the last good data.
    const heals: string[] = [];
    const logs: string[] = [];
    BR.setBlindRemediationHooks({
      canHeal: () => SH.canRemediateNow(state, T + 5 * M),
      heal: (reason) => { SH.recordRemediationHeal(state, T + 5 * M); heals.push(reason); },
    });
    try {
      const step = BR.blindRemediationStep(T + 5 * M, true, (m) => logs.push(m));
      if (!spent) {
        assert.deepEqual(step, { hold: true, phase: 'remediating' });
        assert.equal(heals.length, 1);
        assert.equal(state.healTimesMs.length, before.healTimesMs.length + 1, 'only the remediation is booked');
      } else {
        assert.deepEqual(step, { hold: false, phase: 'unavailable' }, 'budget spent: any outage alarms at once, which is why the planned rebuild stood aside');
        assert.equal(heals.length, 0);
      }
    } finally {
      BR.setBlindRemediationHooks(null);
      BR.resetBlindRemediation();
    }
  }
  // The rate-floor heal's cooldown runs from the last HEAL, not from the planned rebuild.
  const state = SH.freshSelfHealState();
  state.lastHealMs = T - 61 * M;
  state.healTimesMs = [T - 61 * M];
  const cfg = { minStarvedDevices: 2, starvedForMs: 20 * M, cooldownMs: 60 * M, maxPerDay: 6 };
  const w = clearWorld(T - 25 * H);
  assert.equal(harness(zone, T - 30 * H, w, reopen(w)).tick(T).kind, 'rebuild');
  SH.evaluateSelfHeal(T + M, 2, state, cfg);
  assert.equal(SH.evaluateSelfHeal(T + 21 * M, 2, state, cfg).heal, true, 'a starvation after the planned rebuild heals after its dwell');
});

test('the planned lines are never heal, incident or blind lines; index.ts books nothing on the planned path', () => {
  const line = P.plannedRebuildLine(26.04 * H);
  assert.match(line, /^mqtt: planned session rebuild — /);
  assert.ok(line.includes('26.0 h old'));
  const skip = P.plannedSkipLine('a device write is in flight or awaiting its readback');
  assert.match(skip, /^mqtt: planned session rebuild skipped for now — a device write is in flight/);
  for (const l of [line, skip]) {
    assert.ok(!/^(self-heal|telemetry-blind|msg-rate-floor):/.test(l));
    assert.ok(!/heal \d+\/\d+/.test(l), 'no heal count');
  }
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
  const fnAt = src.indexOf('function rebuildMqttSession(): void {');
  const fn = src.slice(fnAt, src.indexOf('\n}\n', fnAt));
  for (const banned of ['selfHealState', 'saveSelfHealState', 'recordRemediationHeal', 'evaluateSelfHeal', 'self-heal:', 'setBlindRemediation']) {
    assert.ok(!fn.includes(banned), `the shared rebuild must not ${banned}`);
  }
  const blkAt = src.indexOf('new PlannedRebuildScheduler({');
  const blk = src.slice(blkAt, src.indexOf('plannedRebuildTick.unref();', blkAt));
  assert.ok(blk.includes('rebuild: () => rebuildMqttSession(),'));
  for (const banned of ['recordRemediationHeal', 'saveSelfHealState', 'healTimesMs', 'lastHealMs', 'evaluateSelfHeal', 'sendNotification', 'announce', 'self-heal:']) {
    assert.ok(!blk.includes(banned), `the planned path must not ${banned}`);
  }
});

/* ══ (d) restarts, clock steps, a tick that misses its minute ═══════════════════════════════════════════ */

test('missed minutes, a missed window, clock steps back and forward, and a restart inside the window', () => {
  const zone = PHX;
  const D = '2026-11-18';
  const mk = (opened: number, armed = at(zone, '2026-11-17', 9, 0)) => { const w = clearWorld(opened); return { w, h: harness(zone, armed, w, reopen(w)) }; };

  // Ticks every 7 minutes from 20:03: the first tick inside the window rebuilds.
  { const { h } = mk(at(zone, D, 0, 0) - 10 * H); for (let t = at(zone, D, 19, 56); t < at(zone, D, 21, 10); t += 7 * M) h.tick(t); assert.deepEqual(h.rebuilds, [at(zone, D, 20, 3)]); }
  // The loop stalls across the whole window: nothing that day, the next day at 20:00.
  { const { h } = mk(at(zone, D, 0, 0) - 10 * H); h.tick(at(zone, D, 19, 59, 59)); h.tick(at(zone, D, 21, 0)); assert.deepEqual(h.rebuilds, []);
    h.tick(at(zone, '2026-11-19', 20, 0)); assert.equal(h.rebuilds.length, 1); }
  // Sub-minute edges: 20:59:59 is inside, 21:00:00 is not.
  { const { h } = mk(at(zone, D, 0, 0) - 10 * H); h.tick(at(zone, D, 21, 0, 0)); h.tick(at(zone, D, 19, 59, 59)); assert.deepEqual(h.rebuilds, []);
    h.tick(at(zone, D, 20, 59, 59)); assert.deepEqual(h.rebuilds, [at(zone, D, 20, 59, 59)]); }
  // Clock steps back inside the same day after the rebuild: no second rebuild.
  { const { h } = mk(at(zone, D, 0, 0) - 10 * H); h.tick(at(zone, D, 20, 5)); h.tick(at(zone, D, 20, 1)); h.tick(at(zone, D, 20, 30)); assert.equal(h.rebuilds.length, 1); }
  // Clock steps back a whole day after the rebuild: the session it just opened reads as from the future, so it is
  // young, and nothing is rebuilt.
  { const { h, w } = mk(at(zone, D, 0, 0) - 10 * H); h.tick(at(zone, D, 20, 5)); const back = h.tick(at(zone, '2026-11-17', 20, 10));
    assert.equal((back as { reason?: string }).reason, 'young'); assert.equal(h.rebuilds.length, 1); assert.ok(w.opened! > at(zone, '2026-11-17', 20, 10)); }
  // Clock steps forward three days: rebuilt at the first window after the step, the age stated.
  { const { h } = mk(at(zone, D, 20, 0)); h.tick(at(zone, D, 20, 30)); const d = h.tick(at(zone, '2026-11-21', 20, 0));
    assert.equal(d.kind, 'rebuild'); assert.ok(h.lines.at(-1)!.includes('72.0 h old')); }
  // A restart inside the window after the day's rebuild: the new process does not rebuild again that day.
  { const { h, w } = mk(at(zone, D, 0, 0) - 10 * H); h.tick(at(zone, D, 20, 0));
    w.opened = at(zone, D, 20, 10, 30);
    const h2 = harness(zone, at(zone, D, 20, 10), w, reopen(w));
    for (let t = at(zone, D, 20, 11); t < at(zone, '2026-11-19', 20, 0); t += M) h2.tick(t);
    assert.deepEqual(h2.rebuilds, []); assert.deepEqual(h2.reads, []);
    h2.tick(at(zone, '2026-11-19', 20, 0)); assert.equal(h2.rebuilds.length, 1); }
});

/* ══ (e) two panels: one session for the account ═══════════════════════════════════════════════════════ */

test('one MQTT session per account: one client, every device\'s topics on it, so one rebuild a day renews every panel', () => {
  const mq = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/ecoflow/mqtt.ts'), 'utf8');
  const body = mq.slice(mq.indexOf('export async function startMqtt('));
  assert.equal((body.match(/mqtt\.connect\(/g) ?? []).length, 1, 'one client per start');
  assert.ok(body.includes("for (const sn of Object.keys(store.get().devices)) subscribeForSn(sn);"), 'every device in the store on that client');
  assert.ok(body.includes('`/open/${username}/${sn}/quota`'), 'per-device topics under the one account');
  // Two panels on the plant: still one rebuild a day.
  const zone = PHX;
  const w = clearWorld(at(zone, '2026-11-17', 20, 0));
  const h = harness(zone, at(zone, '2026-11-17', 9, 0), w, reopen(w));
  for (let t = at(zone, '2026-11-18', 0, 0); t < at(zone, '2026-11-20', 0, 0); t += M) {
    w.forceChargeOn = P.panelForceChargeOn({ A: { projection: { kind: 'shp2', sources: [] } }, B: { projection: { kind: 'shp2', sources: [] } } });
    h.tick(t);
  }
  assert.deepEqual(h.rebuilds, [at(zone, '2026-11-18', 20, 0), at(zone, '2026-11-19', 20, 0)]);
});

/* ══ (f) log volume ═════════════════════════════════════════════════════════════════════════════════════ */

test('at most one line per skip reason per site day, whatever flickers, and one line per rebuild', () => {
  const zone = PHX;
  const w = clearWorld(at(zone, '2026-11-17', 20, 0));
  const h = harness(zone, at(zone, '2026-11-17', 9, 0), w, reopen(w));
  // 20:00–20:39 the holds rotate every minute (four reasons, the tariff with two texts); clear from 20:40.
  for (let t = at(zone, '2026-11-18', 20, 0); t < at(zone, '2026-11-18', 21, 0); t += M) {
    const k = minuteOf(t, zone) - 20 * 60;
    Object.assign(w, clearWorld(w.opened));
    if (k < 40) {
      if (k % 5 === 0) w.inFlight = 1;
      if (k % 5 === 1) w.forceChargeOn = true;
      if (k % 5 === 2) w.tariffWindow = 'the tariff\'s on_peak window is open';
      if (k % 5 === 3) w.tariffWindow = 'the tariff\'s overnight window opens within 30 min';
      if (k % 5 === 4) w.blind = 'remediating';
    }
    h.tick(t);
  }
  const skips = h.lines.filter((l) => l.includes('skipped for now'));
  assert.equal(skips.length, 4, 'write, force-charge, tariff, blind: one each');
  assert.equal(h.lines.filter((l) => l.startsWith('mqtt: planned session rebuild —')).length, 1);
  assert.deepEqual(h.rebuilds, [at(zone, '2026-11-18', 20, 40)]);
  // A week in which one hold covers every window: one line a day, and nothing outside the windows.
  const w2 = clearWorld(at(zone, '2026-11-17', 20, 0));
  w2.nightCharge = 'held';
  const h2 = harness(zone, at(zone, '2026-11-17', 9, 0), w2, reopen(w2));
  for (let t = at(zone, '2026-11-18', 0, 0); t < at(zone, '2026-11-25', 0, 0); t += M) h2.tick(t);
  assert.equal(h2.lines.length, 7);
  assert.deepEqual(h2.rebuilds, []);
  // Readings that cannot be taken hold the rebuild (fail closed), one line a day.
  const w3 = clearWorld(at(zone, '2026-11-17', 20, 0));
  w3.throwOnRead = true;
  const h3 = harness(zone, at(zone, '2026-11-17', 9, 0), w3, reopen(w3));
  for (let t = at(zone, '2026-11-18', 0, 0); t < at(zone, '2026-11-20', 0, 0); t += M) h3.tick(t);
  assert.deepEqual(h3.rebuilds, []);
  assert.equal(h3.lines.length, 2);
  assert.ok(h3.lines.every((l) => l.includes('could not be taken')));
});
