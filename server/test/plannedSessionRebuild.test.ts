import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * v1.210.3 — the planned daily MQTT session rebuild (plannedSessionRebuild.ts). The cloud feed stalled
 * about 48 h after each session opened; the session is renewed once a day inside [20:00, 21:00) site time,
 * only when safe, through the self-heal's own rebuild and with nothing booked against the heal budget.
 *
 * Every instant here is built from a fixed calendar date in an explicit zone: nothing reads the machine's
 * clock or its zone. The site zone (no daylight saving), UTC, and a zone that has daylight saving.
 */

// Point config-derived paths at a throwaway dir BEFORE commands.ts (→ writeLog → config) loads.
const tmp = mkdtempSync(join(tmpdir(), 'ef-planned-rebuild-'));
process.env.DB_PATH = join(tmp, 'ecoflow.db');
process.env.WRITE_LOG_PATH = join(tmp, 'writes.log');
process.env.SELF_HEAL_STATE_PATH = join(tmp, 'self-heal-budget.json');

const P = await import('../src/plannedSessionRebuild.js');
const { zonedWallTimeMs } = await import('../src/siteTime.js');
const { buildApsREvModel } = await import('../src/tariff.js');
const { emptyCycle, emptyLegState } = await import('../src/chargeCycle.js');
const { FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS } = await import('../src/nightForceCharge.js');
const { canRemediateNow } = await import('../src/sessionSelfHeal.js');
const BR = await import('../src/blindRemediation.js');
const { debugSendCommand, deviceWriteActivity } = await import('../src/ecoflow/commands.js');
const { ecoflow } = await import('../src/ecoflow/rest.js');
type PlannedRebuildInputs = import('../src/plannedSessionRebuild.js').PlannedRebuildInputs;
type PlannedRebuildReadings = import('../src/plannedSessionRebuild.js').PlannedRebuildReadings;
type TariffModel = import('../src/tariff.js').TariffModel;
type ChargeLegState = import('../src/chargeCycle.js').ChargeLegState;
type SelfHealState = import('../src/sessionSelfHeal.js').SelfHealState;

const M = 60_000;
const H = 3_600_000;
const PHX = 'America/Phoenix';
const UTC = 'UTC';
const NYC = 'America/New_York';
const SUITE_ZONES = [PHX, UTC];
const DAY = '2026-11-18'; // a Wednesday, winter on the APS preset
const NEXT = '2026-11-19';

const at = (zone: string, ymd: string, h: number, m: number, s = 0): number => zonedWallTimeMs(ymd, h, m, zone) + s * 1000;

function inputs(zone: string, nowMs: number, over: Partial<PlannedRebuildInputs> = {}): PlannedRebuildInputs {
  return {
    nowMs, zone, armedAtMs: nowMs - 48 * H, lastRebuildDay: null, sessionOpenedAtMs: nowMs - 24 * H,
    selfHeal: { blindPhase: 'idle', starvedSinceMs: null, canRemediate: true },
    writes: { inFlight: 0, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false },
    forceChargeOn: false, nightCharge: null, tariffWindow: null,
    evening: { fireMin: 21 * 60 + 30, cutoffMin: 23 * 60 },
    ...over,
  };
}
const decide = (zone: string, nowMs: number, over: Partial<PlannedRebuildInputs> = {}) => P.decidePlannedRebuild(inputs(zone, nowMs, over));
const outcome = (zone: string, nowMs: number, over: Partial<PlannedRebuildInputs> = {}): string => {
  const d = decide(zone, nowMs, over);
  return d.kind === 'skip' ? d.reason : d.kind;
};

/* ══ when ═════════════════════════════════════════════════════════════════ */

for (const zone of [...SUITE_ZONES, NYC]) {
  test(`the window is [20:00, 21:00) on the site clock, once a site day (${zone})`, () => {
    assert.equal(outcome(zone, at(zone, DAY, 19, 59, 59)), 'notYet');
    assert.equal(outcome(zone, at(zone, DAY, 20, 0, 0)), 'rebuild');
    assert.equal(outcome(zone, at(zone, DAY, 20, 59, 59)), 'rebuild');
    assert.equal(outcome(zone, at(zone, DAY, 21, 0, 0)), 'notYet');
    assert.equal(outcome(zone, at(zone, DAY, 4, 22)), 'notYet', 'never inside the night');
    const d = decide(zone, at(zone, DAY, 20, 10));
    assert.equal(d.kind === 'rebuild' && d.day, DAY, 'the day is the site day');
    assert.equal(outcome(zone, at(zone, DAY, 20, 10), { lastRebuildDay: DAY }), 'notYet', 'one a day');
    assert.equal(outcome(zone, at(zone, DAY, 20, 10), { lastRebuildDay: '2026-11-17' }), 'rebuild');
    // The day's planned hour elsewhere (plannedHourStart): [08:30, 09:30).
    const moved = { windowStartMin: 8 * 60 + 30 };
    assert.equal(outcome(zone, at(zone, DAY, 8, 29, 59), moved), 'notYet');
    assert.equal(outcome(zone, at(zone, DAY, 8, 30), moved), 'rebuild');
    assert.equal(outcome(zone, at(zone, DAY, 9, 29, 59), moved), 'rebuild');
    assert.equal(outcome(zone, at(zone, DAY, 9, 30), moved), 'notYet');
    assert.equal(outcome(zone, at(zone, DAY, 20, 10), moved), 'notYet', 'not at 20:00 that day');
    assert.equal(outcome(zone, at(zone, DAY, 9, 0), { ...moved, armedAtMs: at(zone, DAY, 8, 30) }), 'notYet', 'started at its start');
    assert.equal(outcome(zone, at(zone, DAY, 9, 0), { ...moved, armedAtMs: at(zone, DAY, 8, 29) }), 'rebuild', 'started before it');
  });

  test(`nothing before the first planned time after start-up (${zone})`, () => {
    const t = at(zone, DAY, 20, 30);
    assert.equal(outcome(zone, t, { armedAtMs: at(zone, DAY, 20, 0, 0) }), 'notYet', 'started as the window opened');
    assert.equal(outcome(zone, t, { armedAtMs: at(zone, DAY, 20, 29) }), 'notYet', 'started inside the window');
    assert.equal(outcome(zone, t, { armedAtMs: at(zone, DAY, 19, 59, 59) }), 'rebuild', 'started before it');
    assert.equal(outcome(zone, at(zone, NEXT, 20, 0), { armedAtMs: at(zone, DAY, 20, 29) }), 'rebuild', 'the next day counts');
  });
}

test('a zone with daylight saving keeps 20:00 local across both changes', () => {
  for (const [before, day] of [['2026-03-07', '2026-03-08'], ['2026-10-31', '2026-11-01']] as const) {
    assert.equal(outcome(NYC, at(NYC, day, 19, 59)), 'notYet');
    assert.equal(outcome(NYC, at(NYC, day, 20, 0)), 'rebuild');
    assert.equal(outcome(NYC, at(NYC, day, 21, 0)), 'notYet');
    const gap = at(NYC, day, 20, 0) - at(NYC, before, 20, 0);
    assert.equal(gap, day === '2026-03-08' ? 23 * H : 25 * H, 'the instants are a 23 h or 25 h day apart');
    assert.equal(at(PHX, day, 20, 0) - at(PHX, before, 20, 0), 24 * H, 'the site zone has none');
  }
});

/* ══ only when safe ═══════════════════════════════════════════════════════ */

for (const zone of SUITE_ZONES) {
  test(`each guard holds the rebuild on its own, and only its own (${zone})`, () => {
    const t = at(zone, DAY, 20, 30);
    const o = (over: Partial<PlannedRebuildInputs>) => outcome(zone, t, over);
    const writes = (w: Partial<PlannedRebuildInputs['writes']>) =>
      ({ writes: { inFlight: 0, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false, ...w } });
    assert.equal(o({}), 'rebuild', 'all clear');
    assert.equal(o({ sessionOpenedAtMs: null }), 'no-session');
    for (const blindPhase of ['remediating', 'failed', 'unavailable'] as const) {
      assert.equal(o({ selfHeal: { blindPhase, starvedSinceMs: null, canRemediate: true } }), 'blind', blindPhase);
    }
    assert.equal(o({ selfHeal: { blindPhase: 'idle', starvedSinceMs: t - 5 * M, canRemediate: true } }), 'starved');
    assert.equal(o({ selfHeal: { blindPhase: 'idle', starvedSinceMs: null, canRemediate: false } }), 'no-remedy', 'no remedy left for a rebuild that fails');
    assert.equal(o(writes({ inFlight: 1 })), 'write', 'a write call outstanding');
    assert.equal(o(writes({ actuationTick: true })), 'write', 'the actuation tick running');
    assert.equal(o(writes({ chargeNowVerify: true })), 'write', 'a Charge Now readback pending');
    assert.equal(o(writes({ lastEndedAtMs: t - 5 * M + 1 })), 'write', 'a write returned under 5 min ago');
    assert.equal(o(writes({ lastEndedAtMs: t - 5 * M })), 'rebuild', '5 min after: settled');
    assert.equal(o({ forceChargeOn: true }), 'force-charge');
    assert.equal(o({ nightCharge: 'the leg is armed' }), 'night-charge');
    assert.equal(o({ tariffWindow: "the tariff's x window is open" }), 'tariff');
    assert.equal(o({ evening: null }), 'rebuild', 'no evening job');
  });

  test(`the evening plan: 30 min before its fire time, up to its cut-off (${zone})`, () => {
    const ev = (fireMin: number, cutoffMin: number) => ({ evening: { fireMin, cutoffMin } });
    assert.equal(outcome(zone, at(zone, DAY, 20, 10), ev(20 * 60 + 40, 23 * 60)), 'evening', '30 min before 20:40');
    assert.equal(outcome(zone, at(zone, DAY, 20, 9), ev(20 * 60 + 40, 23 * 60)), 'rebuild', '31 min before');
    assert.equal(outcome(zone, at(zone, DAY, 20, 29), ev(19 * 60, 20 * 60 + 30)), 'evening', 'inside its catch-up');
    assert.equal(outcome(zone, at(zone, DAY, 20, 30), ev(19 * 60, 20 * 60 + 30)), 'rebuild', 'at its cut-off');
    assert.equal(outcome(zone, at(zone, DAY, 20, 59), ev(21 * 60 + 30, 23 * 60)), 'rebuild', 'the default 21:30 never holds the window');
    const d = decide(zone, at(zone, DAY, 20, 10), ev(20 * 60 + 40, 23 * 60));
    assert.equal(d.kind === 'skip' && d.text, 'the evening plan runs at 20:40, within 30 min');
  });

  test(`a session younger than 6 h is not rebuilt (${zone})`, () => {
    const t = at(zone, DAY, 20, 30);
    assert.equal(outcome(zone, t, { sessionOpenedAtMs: t - 6 * H }), 'rebuild');
    assert.equal(outcome(zone, t, { sessionOpenedAtMs: t - 6 * H + 1 }), 'young');
    const d = decide(zone, t, { sessionOpenedAtMs: t - 6 * H + 1 });
    assert.equal(d.kind === 'skip' && d.text, 'the session is only 5.9 h old (under 6 h)');
    const r = decide(zone, t, { sessionOpenedAtMs: t - 26 * H - 30 * M });
    assert.equal(r.kind === 'rebuild' && r.ageMs, 26 * H + 30 * M);
  });
}

/* ══ the night-charge record ══════════════════════════════════════════════ */

test('nightChargeHold: an armed leg, an unrestored write, a force-charge, a pending or trailing leg, a ceiling owed', () => {
  const NOW = at(PHX, DAY, 20, 15);
  const leg = (over: Partial<ChargeLegState>): ChargeLegState => ({ ...emptyLegState(), ...over });
  const cyc = (active: ChargeLegState, pendingLegs: ChargeLegState[] = [], trailing: ChargeLegState | null = null) =>
    ({ active, pendingLegs, trailing });
  const win = { windowStartMs: at(PHX, '2026-11-17', 23, 0), windowEndMs: at(PHX, DAY, 5, 0) };
  assert.equal(P.nightChargeHold(emptyCycle(), NOW, 20), null, 'nothing armed');

  const armed = leg({ day: DAY, targetPct: 40, windowStartMs: at(PHX, DAY, 23, 0), windowEndMs: at(PHX, NEXT, 5, 0) });
  assert.equal(P.nightChargeHold(cyc(armed), NOW, 20), null, 'armed, nothing written, its write over 30 min away (legDormant)');
  const soon = at(PHX, DAY, 22, 30);
  assert.equal(P.nightChargeHold(cyc(armed), soon, 20), `the ${DAY} night-charge leg writes within 30 min, or holds a write not yet restored and read back`);
  assert.equal(P.nightChargeHold(cyc(armed), soon - 1, 20), null, 'a millisecond more than 30 min before its write');
  const applied = leg({ day: '2026-11-17', targetPct: 40, priorReservePct: 20, ...win,
    applyAttemptedAtMs: win.windowStartMs, appliedAtMs: win.windowStartMs, applyVerifiedAtMs: win.windowStartMs + 5 * M });
  assert.match(P.nightChargeHold(cyc(applied), NOW, 40) ?? '', /writes within 30 min, or holds a write not yet restored/, 'applied, not restored');
  const done = { ...applied, revertedAtMs: win.windowEndMs, revertVerifiedAtMs: win.windowEndMs + 5 * M };
  assert.equal(P.nightChargeHold(cyc(done), NOW, 20), null, 'restored and read back');

  const fc = { ...done, forceChargeOnAtMs: win.windowStartMs, forceChargeSlots: [1] };
  assert.equal(P.nightChargeHold(cyc(fc), NOW, 20), 'a night-charge force-charge is ON or its OFF has not verified');
  const fcOff = { ...fc, forceChargeOffAtMs: win.windowEndMs, forceChargeOffVerifiedAtMs: win.windowEndMs + M };
  assert.equal(P.nightChargeHold(cyc(fcOff), NOW, 20), null, 'its OFF read back');

  assert.equal(P.nightChargeHold(cyc(done, [armed]), soon, 20), 'a night-charge leg armed behind the active one writes within 30 min');
  assert.equal(P.nightChargeHold(cyc(done, [armed]), NOW, 20), null, 'a pending leg whose write is over 30 min away');
  assert.equal(P.nightChargeHold(cyc(done, [armed, { ...armed, windowStartMs: at(PHX, DAY, 20, 40) }]), NOW, 20),
    'a night-charge leg armed behind the active one writes within 30 min', 'any pending leg due');
  assert.equal(P.nightChargeHold(cyc(done, [], fc), NOW, 20), 'a previous night-charge leg is still confirming its force-charge OFF');
  assert.equal(P.nightChargeHold(cyc(done, [], fcOff), NOW, 20), null, 'a trailing leg that is done');

  const ceil = { ...done, forceChargeCeilingPriorPct: 100, forceChargeCeilingRestoredAtMs: null, forceChargeCeilingRestoreAttempts: 0 };
  assert.equal(P.nightChargeHold(cyc(ceil), NOW, 20), 'the panel\'s force-charge ceiling is still to be restored');
  assert.equal(P.nightChargeHold(cyc({ ...ceil, forceChargeCeilingRestoreAttempts: FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS - 1 }), NOW, 20),
    'the panel\'s force-charge ceiling is still to be restored');
  assert.equal(P.nightChargeHold(cyc({ ...ceil, forceChargeCeilingRestoreAttempts: FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS }), NOW, 20), null,
    'its attempts spent: it travels on with the next leg, and holds nothing now');
  assert.equal(P.nightChargeHold(cyc({ ...ceil, forceChargeCeilingRestoredAtMs: NOW - H }), NOW, 20), null, 'restored');
});

test('legDormant: an armed leg with nothing written and its write over 30 min away holds nothing; any write, or no window, holds', () => {
  const open = at(PHX, '2026-11-23', 0, 0); // Monday 00:00, armed by Saturday's plan
  const leg = (over: Partial<ChargeLegState> = {}): ChargeLegState =>
    ({ ...emptyLegState(), day: '2026-11-21', targetPct: 45, windowStartMs: open, windowEndMs: open + 5 * H, ...over });
  const sunday = at(PHX, '2026-11-22', 20, 0);
  assert.equal(P.legDormant(leg(), sunday), true);
  assert.equal(P.legDormant(leg(), open - 30 * M - 1), true, 'just over 30 min before its write');
  assert.equal(P.legDormant(leg(), open - 30 * M), false, '30 min before its write');
  assert.equal(P.legDormant(leg(), open + M), false, 'its window open');
  assert.equal(P.legDormant(leg({ windowStartMs: null }), sunday), false, 'no window');
  assert.equal(P.legDormant(leg({ applyAttemptedAtMs: sunday - H }), sunday), false, 'a reserve write attempted');
  assert.equal(P.legDormant(leg({ appliedAtMs: sunday - H }), sunday), false, 'a reserve write applied');
  assert.equal(P.legDormant(leg({ forceChargeOnAtMs: sunday - H }), sunday), false, 'a force-charge ON');
  assert.equal(P.legDormant(leg({ forceChargeCeilingAttemptedAtMs: sunday - H }), sunday), false, 'a ceiling sync');
  // Through nightChargeHold: the dormant active leg holds nothing; a ceiling it carries still does.
  assert.equal(P.nightChargeHold({ ...emptyCycle(), active: leg() }, sunday, 30), null);
  assert.equal(P.nightChargeHold({ ...emptyCycle(), active: leg({ forceChargeCeilingPriorPct: 100 }) }, sunday, 30),
    'the panel\'s force-charge ceiling is still to be restored', 'a carried ceiling restore still holds it');
});

/* ══ the tariff windows, read from the model ══════════════════════════════ */

const NULL_SEASON = { summer: null, winter: null };
function offPeakCheapModel(zone: string, periods: TariffModel['periods'], cheapPeriodId: string | null = 'off_peak'): TariffModel {
  return {
    planId: 'two_tier', timezone: zone, periods,
    offPeak: { id: 'off_peak', label: 'Off-Peak', centsBySeason: NULL_SEASON },
    summerMonths: [4, 5, 6, 7, 8, 9], holidays: [], ratesConfirmed: false, cheapPeriodId,
  };
}
const period = (id: string, startHour: number, endHour: number) =>
  ({ id, label: id, startHour, endHour, weekdays: null, seasons: null, centsBySeason: NULL_SEASON });

for (const zone of SUITE_ZONES) {
  test(`tariffWindowAt / tariffWindowNear on the APS preset and on an off-peak charge window (${zone})`, () => {
    const aps = { ...buildApsREvModel(), timezone: zone };
    assert.equal(P.tariffWindowNear(aps, at(zone, DAY, 20, 0)), null, '20:00 on a weekday is quiet');
    assert.equal(P.tariffWindowNear(aps, at(zone, DAY, 20, 59)), null);
    assert.equal(P.tariffWindowAt(aps, at(zone, DAY, 18, 0)), 'on_peak');
    assert.equal(P.tariffWindowNear(aps, at(zone, DAY, 18, 0)), "the tariff's on_peak window is open");
    assert.equal(P.tariffWindowAt(aps, at(zone, DAY, 12, 0)), 'super_off_peak', 'the winter mid-day window');
    assert.equal(P.tariffWindowAt(aps, at(zone, '2026-07-15', 12, 0)), null, 'no mid-day window in summer');
    assert.equal(P.tariffWindowNear(aps, at(zone, DAY, 22, 30)), "the tariff's overnight window opens within 30 min");
    assert.equal(P.tariffWindowNear(aps, at(zone, DAY, 22, 29)), null, '31 min before');
    assert.equal(P.tariffWindowAt(aps, at(zone, '2026-11-21', 23, 30)), null, 'a Saturday night is off-peak: no charge window');

    const twoTier = offPeakCheapModel(zone, [period('on_peak', 14, 19)]);
    assert.equal(P.tariffWindowAt(twoTier, at(zone, DAY, 20, 0)), 'off_peak charge', 'charging off-peak from 19:00');
    assert.equal(P.tariffWindowAt(offPeakCheapModel(zone, [period('on_peak', 14, 19)], null), at(zone, DAY, 20, 0)), null, 'no cheap period');
    const split = offPeakCheapModel(zone, [period('on_peak', 16, 19), period('mid', 10, 15)]);
    assert.equal(P.tariffWindowAt(split, at(zone, DAY, 15, 30)), null, 'an off-peak hour outside the charge run');
    assert.equal(P.tariffWindowAt(split, at(zone, DAY, 20, 0)), 'off_peak charge');
    assert.equal(P.tariffWindowAt(split, at(zone, DAY, 12, 0)), 'mid', 'any other period');
  });
}

/* ══ the planned hour, read from the tariff and the evening plan ═══════════ */

const DEFAULT_EVENING = { fireMin: 21 * 60 + 30, cutoffMin: 23 * 60 };
for (const zone of [...SUITE_ZONES, NYC]) {
  test(`plannedHourStart: 20:00 on the APS preset at its 21:30 evening time, every kind of day (${zone})`, () => {
    const aps = { ...buildApsREvModel(), timezone: zone };
    for (const ymd of [DAY, '2026-11-21', '2026-11-22', '2026-07-15', '2026-11-26', '2026-03-08', '2026-11-01']) {
      assert.equal(P.plannedHourStart(ymd, zone, aps, DEFAULT_EVENING), 20 * 60, ymd);
    }
    assert.equal(P.plannedHourStart(DAY, zone, aps, null), 20 * 60, 'no evening job');
  });
}

test('plannedHourStart: the evening plan keeps its margin and its catch-up; the latest clear hour at or before 20:00 is taken', () => {
  const aps = { ...buildApsREvModel(), timezone: PHX };
  const ev = (fireMin: number, cutoffMin = 23 * 60) => ({ fireMin, cutoffMin });
  assert.equal(P.plannedHourStart(DAY, PHX, aps, ev(21 * 60 + 29)), 19 * 60 + 59, 'fire 21:29: 20:59 is within 30 min of it');
  assert.equal(P.plannedHourStart(DAY, PHX, aps, ev(21 * 60)), 19 * 60 + 30, 'fire 21:00');
  assert.equal(P.plannedHourStart(DAY, PHX, aps, ev(20 * 60 + 30)), 19 * 60, 'fire 20:30: the hour after on-peak');
  assert.equal(P.plannedHourStart(DAY, PHX, aps, ev(20 * 60 + 29)), 8 * 60 + 30, 'fire 20:29: 59 clear minutes are not an hour; the winter morning');
  assert.equal(P.plannedHourStart('2026-07-15', PHX, aps, ev(20 * 60)), 14 * 60 + 30, 'fire 20:00 in summer: the afternoon');
  assert.equal(P.plannedHourStart('2026-11-21', PHX, aps, ev(20 * 60)), 18 * 60 + 30, 'fire 20:00 on a Saturday (no on-peak)');
  assert.equal(P.plannedHourStart(DAY, PHX, aps, ev(19 * 60, 20 * 60)), 20 * 60, 'from its cut-off on, clear again');
  assert.equal(P.plannedHourStart(DAY, PHX, aps, ev(19 * 60, 20 * 60 + 1)), 8 * 60 + 30, 'the cut-off minute itself is the plan\'s');
});

test('plannedHourStart: read from the tariff in effect; the earliest clear hour after 20:00 when none is before; null when none', () => {
  const zone = PHX;
  const onPeak = (startHour: number, endHour: number, weekdays: number[] | null = null) =>
    ({ id: 'on_peak', label: 'on', startHour, endHour, weekdays, seasons: null, centsBySeason: NULL_SEASON, onPeak: true });
  const late = offPeakCheapModel(zone, [onPeak(16, 21), period('overnight', 0, 6)], 'overnight');
  assert.equal(P.plannedHourStart(DAY, zone, late, null), 14 * 60 + 30, 'on-peak 16–21: the hour that ends 30 min before it');
  const allDay = offPeakCheapModel(zone, [onPeak(0, 21)], null);
  assert.equal(P.plannedHourStart(DAY, zone, allDay, null), 21 * 60, 'nothing clear before 20:00: the first clear hour after it');
  const toEleven = offPeakCheapModel(zone, [onPeak(1, 23)], null); // clear 00:00–00:30 and 23:00–24:00
  assert.equal(P.plannedHourStart(DAY, zone, toEleven, null), 23 * 60, 'the day\'s last hour counts');
  assert.equal(P.plannedHourStart(DAY, zone, offPeakCheapModel(zone, [], null), null), 20 * 60, 'a plan with nothing but off-peak');
  assert.equal(P.plannedHourStart(DAY, zone, offPeakCheapModel(zone, [onPeak(0, 0)], null), null), null, 'on-peak all day: none');
  // A two-tier plan charging off-peak from 20:00 (on-peak 15–20 on weekdays): no weekday hour; the weekend afternoon.
  const twoTier = offPeakCheapModel(zone, [onPeak(15, 20, [1, 2, 3, 4, 5])]);
  const ev = { fireMin: 19 * 60 + 30, cutoffMin: 20 * 60 };
  assert.equal(P.plannedHourStart(DAY, zone, twoTier, ev), null, 'a weekday');
  assert.equal(P.plannedHourStart('2026-11-21', zone, twoTier, ev), 18 * 60, 'a Saturday');
});

/* ══ the panels ═══════════════════════════════════════════════════════════ */

test('panelForceChargeOn reads every smart panel, and only smart panels', () => {
  const panel = (...fc: Array<string | null>) => ({ projection: { kind: 'shp2', sources: fc.map((forceCharge) => ({ forceCharge })) } });
  assert.equal(P.panelForceChargeOn({}), false);
  assert.equal(P.panelForceChargeOn({ a: panel('FORCE_CHARGE_OFF', null) }), false);
  assert.equal(P.panelForceChargeOn({ a: panel('FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON') }), true);
  assert.equal(P.panelForceChargeOn({ a: panel('FORCE_CHARGE_OFF'), b: panel('FORCE_CHARGE_ON') }), true, 'the second panel');
  assert.equal(P.panelForceChargeOn({ a: { projection: { kind: 'dpu', sources: [{ forceCharge: 'FORCE_CHARGE_ON' }] } } }), false, 'not a panel');
  assert.equal(P.panelForceChargeOn({ a: { projection: { kind: 'shp2' } }, b: undefined }), false, 'no sources');
});

/* ══ the log ══════════════════════════════════════════════════════════════ */

test('skipLogDue: once per reason per site day, and other days are forgotten', () => {
  const logged = new Set<string>();
  assert.equal(P.skipLogDue(logged, DAY, 'write'), true);
  assert.equal(P.skipLogDue(logged, DAY, 'write'), false);
  assert.equal(P.skipLogDue(logged, DAY, 'young'), true, 'another reason');
  assert.equal(P.skipLogDue(logged, NEXT, 'write'), true, 'the next day');
  assert.deepEqual([...logged], [`${NEXT}|write`], 'the earlier day is dropped');
});

/* ══ the scheduler ════════════════════════════════════════════════════════ */

interface World {
  openedAt: number | null;
  blocked: Partial<PlannedRebuildReadings>;
}
function makeScheduler(zone: string, armedAtMs: number, world: World, hourOf?: (ymd: string) => number | null) {
  const logs: string[] = [];
  let rebuilds = 0;
  let reads = 0;
  let throwOnRebuild = false;
  let throwOnRead = false;
  const s = new P.PlannedRebuildScheduler({
    armedAtMs, zone, hourOf,
    read: () => {
      reads++;
      if (throwOnRead) throw new Error('store unavailable');
      return {
      sessionOpenedAtMs: world.openedAt,
      selfHeal: { blindPhase: 'idle', starvedSinceMs: null, canRemediate: true },
      writes: { inFlight: 0, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false },
      forceChargeOn: false, nightCharge: null, tariffWindow: null,
      evening: { fireMin: 21 * 60 + 30, cutoffMin: 23 * 60 },
      ...world.blocked,
      };
    },
    rebuild: () => { rebuilds++; if (throwOnRebuild) throw new Error('boom'); },
    log: (m) => logs.push(m),
  });
  return {
    s, logs, rebuilds: () => rebuilds, reads: () => reads,
    failNext: () => { throwOnRebuild = true; }, failReads: (on: boolean) => { throwOnRead = on; },
  };
}

test('the scheduler: one line and one rebuild a day; a skip logged once per reason per day; a whole day held goes to the next', () => {
  const zone = PHX;
  const world: World = { openedAt: at(zone, '2026-11-17', 20, 0), blocked: {} };
  const h = makeScheduler(zone, at(zone, '2026-11-17', 12, 0), world);
  // The first planned time after start-up: nothing before it — no reading taken, no line, no rebuild.
  for (let t = at(zone, '2026-11-17', 12, 0); t < at(zone, '2026-11-17', 20, 0); t += M) h.s.tick(t);
  assert.deepEqual(h.logs, []);
  assert.equal(h.reads(), 0, 'outside the window nothing is read');

  // 2026-11-17: the session opened at 20:00 that day, so it is young for the whole window.
  for (let t = at(zone, '2026-11-17', 20, 0); t < at(zone, '2026-11-17', 21, 0); t += M) h.s.tick(t);
  assert.equal(h.rebuilds(), 0);
  assert.equal(h.reads(), 60, 'one reading a minute inside the window');
  assert.deepEqual(h.logs, [
    'mqtt: planned session rebuild skipped for now — the session is only 0.0 h old (under 6 h) (checked again each minute until 21:00; otherwise the next try is tomorrow)',
  ]);
  for (let t = at(zone, '2026-11-17', 21, 0); t < at(zone, DAY, 20, 0); t += M) h.s.tick(t);
  assert.equal(h.reads(), 60, 'nor after it');

  // DAY: a write in flight until 20:30, then the rebuild.
  h.logs.length = 0;
  world.blocked = { writes: { inFlight: 1, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false } };
  for (let t = at(zone, DAY, 20, 0); t < at(zone, DAY, 21, 0); t += M) {
    if (t === at(zone, DAY, 20, 30)) world.blocked = {};
    const d = h.s.tick(t);
    if (d.kind === 'rebuild') world.openedAt = t; // the rebuild opens the next session
  }
  assert.equal(h.rebuilds(), 1, 'one rebuild');
  assert.deepEqual(h.logs, [
    'mqtt: planned session rebuild skipped for now — a device write is in flight or awaiting its readback (checked again each minute until 21:00; otherwise the next try is tomorrow)',
    'mqtt: planned session rebuild — the EcoFlow MQTT session is 24.5 h old; it is renewed once a day at a quiet hour because the cloud feed has stalled about 48 h after a session opened. Not a heal: the self-heal budget is not spent.',
  ]);
  assert.equal(world.openedAt, at(zone, DAY, 20, 30));

  // NEXT: held the whole window by the night-charge record: one line, no rebuild.
  h.logs.length = 0;
  world.blocked = { nightCharge: 'the 2026-11-19 night-charge leg is armed, or holds a write not yet restored and read back' };
  for (let t = at(zone, NEXT, 20, 0); t < at(zone, NEXT, 21, 0); t += M) h.s.tick(t);
  assert.equal(h.rebuilds(), 1);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /skipped for now — the 2026-11-19 night-charge leg is armed/);

  // The day after: the next try, and it runs at 20:00.
  h.logs.length = 0;
  world.blocked = {};
  for (let t = at(zone, '2026-11-20', 20, 0); t < at(zone, '2026-11-20', 21, 0); t += M) {
    if (h.s.tick(t).kind === 'rebuild') world.openedAt = t;
  }
  assert.equal(h.rebuilds(), 2);
  assert.equal(world.openedAt, at(zone, '2026-11-20', 20, 0));
  assert.match(h.logs[0], /session is 47\.5 h old/);
});

test('the scheduler: started inside the window, it reads nothing until the next day', () => {
  const zone = UTC;
  const world: World = { openedAt: at(zone, '2026-11-16', 1, 0), blocked: {} };
  const h = makeScheduler(zone, at(zone, DAY, 20, 10), world);
  for (let t = at(zone, DAY, 20, 10); t < at(zone, NEXT, 20, 0); t += M) h.s.tick(t);
  assert.equal(h.reads(), 0);
  assert.deepEqual(h.logs, []);
  assert.equal(h.s.tick(at(zone, NEXT, 20, 0)).kind, 'rebuild');
});

test('the scheduler: readings that cannot be taken hold the rebuild, logged once a day', () => {
  const zone = PHX;
  const world: World = { openedAt: at(zone, '2026-11-16', 1, 0), blocked: {} };
  const h = makeScheduler(zone, at(zone, '2026-11-17', 1, 0), world);
  h.failReads(true);
  for (let t = at(zone, DAY, 20, 0); t < at(zone, DAY, 21, 0); t += M) {
    const d = h.s.tick(t);
    assert.equal(d.kind === 'skip' && d.reason, 'unreadable');
  }
  assert.equal(h.rebuilds(), 0);
  assert.deepEqual(h.logs, [
    'mqtt: planned session rebuild skipped for now — the readings could not be taken (store unavailable) (checked again each minute until 21:00; otherwise the next try is tomorrow)',
  ]);
  h.failReads(false);
  assert.equal(h.s.tick(at(zone, NEXT, 20, 0)).kind, 'rebuild');
});

test('the scheduler: a rebuild that throws spends the day and is not retried each minute', () => {
  const zone = UTC;
  const world: World = { openedAt: at(zone, '2026-11-17', 1, 0), blocked: {} };
  const h = makeScheduler(zone, at(zone, '2026-11-17', 1, 0), world);
  h.failNext();
  for (let t = at(zone, DAY, 20, 0); t < at(zone, DAY, 21, 0); t += M) h.s.tick(t);
  assert.equal(h.rebuilds(), 1);
  assert.equal(h.logs.length, 2);
  assert.equal(h.logs[1], 'mqtt: planned session rebuild failed to start (boom)');
});

test('the scheduler: the planned hour is worked out once a site day and used for the window, the reads and the line', () => {
  const zone = PHX;
  const asked: string[] = [];
  const world: World = { openedAt: at(zone, '2026-11-16', 1, 0), blocked: { forceChargeOn: true } };
  const h = makeScheduler(zone, at(zone, '2026-11-17', 1, 0), world, (ymd) => { asked.push(ymd); return 8 * 60 + 30; });
  for (let t = at(zone, DAY, 0, 0); t < at(zone, DAY, 9, 0); t += M) h.s.tick(t);
  assert.deepEqual(asked, [DAY], 'asked once for the day');
  assert.equal(h.reads(), 30, 'read only from 08:30');
  assert.deepEqual(h.logs, ['mqtt: planned session rebuild skipped for now — a smart-panel slot reads force-charge ON (checked again each minute until 09:30; otherwise the next try is tomorrow)']);
  world.blocked = {};
  assert.equal(h.s.tick(at(zone, DAY, 9, 0)).kind, 'rebuild');
  for (let t = at(zone, DAY, 9, 1); t < at(zone, NEXT, 0, 0); t += M) assert.equal(h.s.tick(t).kind, 'notYet', 'not at 20:00 as well');
  assert.equal(h.rebuilds(), 1);
  assert.deepEqual(asked, [DAY]);
  h.s.tick(at(zone, NEXT, 0, 0));
  assert.deepEqual(asked, [DAY, NEXT], 'the next site day asks again');
});

test('the scheduler: a day with no planned hour reads nothing and logs one line in the preferred hour; one it cannot work out holds the day', () => {
  const zone = UTC;
  const world: World = { openedAt: at(zone, '2026-11-16', 1, 0), blocked: {} };
  let hour: () => number | null = () => null;
  const h = makeScheduler(zone, at(zone, '2026-11-17', 1, 0), world, () => hour());
  for (let t = at(zone, DAY, 0, 0); t < at(zone, NEXT, 0, 0); t += M) {
    const d = h.s.tick(t);
    const min = Math.round((t - at(zone, DAY, 0, 0)) / M);
    assert.equal(d.kind === 'skip' ? d.reason : d.kind, min >= 20 * 60 && min < 21 * 60 ? 'no-quiet-hour' : 'notYet');
  }
  assert.equal(h.reads(), 0, 'nothing read');
  assert.equal(h.rebuilds(), 0);
  assert.deepEqual(h.logs, [`mqtt: planned session rebuild skipped today — ${P.NO_QUIET_HOUR_TEXT}; the next try is tomorrow`]);
  assert.equal(P.NO_QUIET_HOUR_TEXT, 'no hour of the site day is clear of the tariff\'s windows (and 30 min before each) and of the evening plan');
  hour = () => { throw new Error('no tariff'); };
  h.logs.length = 0;
  for (let t = at(zone, NEXT, 0, 0); t < at(zone, '2026-11-20', 0, 0); t += M) h.s.tick(t);
  assert.equal(h.reads(), 0);
  assert.equal(h.rebuilds(), 0);
  assert.deepEqual(h.logs, ['mqtt: planned session rebuild skipped today — the planned hour could not be worked out (no tariff); the next try is tomorrow']);
  hour = () => 20 * 60;
  assert.equal(h.s.tick(at(zone, '2026-11-20', 20, 0)).kind, 'rebuild', 'the next day it can');
  // Started after the preferred hour began: the day with no planned hour logs nothing.
  const late = makeScheduler(zone, at(zone, DAY, 20, 0), world, () => null);
  for (let t = at(zone, DAY, 20, 0); t < at(zone, NEXT, 0, 0); t += M) late.s.tick(t);
  assert.deepEqual(late.logs, []);
});

/* ══ the age bound, over a simulated month ════════════════════════════════ */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A month of minute ticks: random self-heal rebuilds (about 1.5 a day), random restarts (about one in ten
 *  days), a device write in flight on a random fifth of the minutes. Returns the oldest session seen and the
 *  planned rebuilds' local times. */
function simulateMonth(zone: string, startYmd: string, seed: number) {
  const rnd = mulberry32(seed);
  const start = at(zone, startYmd, 0, 0) + Math.floor(rnd() * 24 * H);
  const end = start + 30 * 24 * H;
  let openedAt = start;
  const world: World = { openedAt, blocked: {} };
  let h = makeScheduler(zone, start, world);
  let maxAge = 0;
  let planned = 0;
  const plannedMinutes: number[] = [];
  for (let t = start + 17_000; t < end; t += M) {
    if (rnd() < 1.5 / 1440) openedAt = t; // a self-heal rebuild (booked elsewhere; it opens a session)
    if (rnd() < 0.1 / 1440) { openedAt = t; h = makeScheduler(zone, t, world); } // a restart
    world.openedAt = openedAt;
    world.blocked = rnd() < 0.2 ? { writes: { inFlight: 1, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false } } : {};
    maxAge = Math.max(maxAge, t - openedAt);
    const d = h.s.tick(t);
    if (d.kind === 'rebuild') {
      planned++;
      const lp = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t));
      plannedMinutes.push(Number(lp.find((x) => x.type === 'hour')!.value) * 60 + Number(lp.find((x) => x.type === 'minute')!.value));
      openedAt = t;
    }
  }
  return { maxAge, planned, plannedMinutes };
}

test('THE AGE BOUND: over simulated months, no session outlives 24 h + 6 h (+1 h across a daylight-saving change)', () => {
  const BOUND = 30 * H; // the documented bound, written out: it is what the release text states
  assert.equal(P.PLANNED_REBUILD_AGE_BOUND_MS, BOUND);
  const runs: Array<[string, string, number]> = [
    [PHX, '2026-11-01', 1], [PHX, '2026-06-01', 2], [UTC, '2026-11-01', 3], [UTC, '2026-02-01', 4],
    [NYC, '2026-10-20', 5], [NYC, '2026-02-25', 6],
  ];
  for (const [zone, ymd, seed] of runs) {
    const r = simulateMonth(zone, ymd, seed);
    const allowance = zone === NYC ? H : 0;
    assert.ok(r.maxAge <= BOUND + M + allowance, `${zone} from ${ymd}: a session reached ${(r.maxAge / H).toFixed(2)} h`);
    assert.ok(r.maxAge < 48 * H - 16 * H, 'well under the ~48 h the stalls came at');
    assert.ok(r.planned >= 10, `${zone}: ${r.planned} planned rebuilds in the month`);
    for (const m of r.plannedMinutes) assert.ok(m >= 20 * 60 && m < 21 * 60, `a planned rebuild at minute ${m}`);
  }
});

test('the worst case is a session opened just after 15:00: under 6 h for the whole window, rebuilt the next day', () => {
  const zone = PHX;
  const world: World = { openedAt: at(zone, DAY, 15, 0, 30), blocked: {} };
  const h = makeScheduler(zone, at(zone, '2026-11-17', 9, 0), world);
  let rebuiltAt: number | null = null;
  for (let t = at(zone, DAY, 15, 1); t < at(zone, NEXT, 21, 0) && rebuiltAt == null; t += M) {
    // held by writes until the last minute of the next day's window: the longest a session can wait
    world.blocked = t < at(zone, NEXT, 20, 59) ? { writes: { inFlight: 1, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false } } : {};
    if (h.s.tick(t).kind === 'rebuild') rebuiltAt = t;
  }
  assert.equal(rebuiltAt, at(zone, NEXT, 20, 59));
  const age = rebuiltAt! - world.openedAt!;
  assert.ok(age < P.PLANNED_REBUILD_AGE_BOUND_MS && age > 29.9 * H, `${(age / H).toFixed(2)} h`);
});

/* ══ accounting: the heal budget is untouched, and a failed planned rebuild is an ordinary outage ═════ */

test('★★★ a planned rebuild spends nothing of the heal budget, and a rebuild that brings no data back is remediated as any outage', () => {
  BR.resetBlindRemediation();
  const zone = PHX;
  const T = at(zone, DAY, 20, 0, 5);
  const state: SelfHealState = { starvedSinceMs: null, lastHealMs: T - 3 * H, healTimesMs: [T - 20 * H, T - 3 * H] };
  const before = structuredClone(state);
  let rebuilds = 0;
  const s = new P.PlannedRebuildScheduler({
    armedAtMs: T - 30 * H, zone,
    read: () => ({
      sessionOpenedAtMs: T - 26 * H,
      selfHeal: { blindPhase: BR.blindRemediationPhase(), starvedSinceMs: state.starvedSinceMs, canRemediate: canRemediateNow(state, T) },
      writes: { inFlight: 0, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false },
      forceChargeOn: false, nightCharge: null, tariffWindow: null, evening: null,
    }),
    rebuild: () => { rebuilds++; },
    log: () => {},
  });
  assert.equal(s.tick(T).kind, 'rebuild');
  assert.equal(rebuilds, 1);
  assert.deepEqual(state, before, 'the budget, the cooldown and the onset are as they were');

  // No data comes back: 5 min later the telemetry-blind alert goes active, and the remedy is available.
  const heals: string[] = [];
  const logs: string[] = [];
  BR.setBlindRemediationHooks({ canHeal: () => canRemediateNow(state, T + 5 * M), heal: (r) => heals.push(r) });
  try {
    const step = BR.blindRemediationStep(T + 5 * M, true, (m) => logs.push(m));
    assert.deepEqual(step, { hold: true, phase: 'remediating' }, 'remediate first, as for any outage');
    assert.equal(heals.length, 1);
    assert.equal(BR.blindRemediationPhase(), 'remediating');
    // The planned path stands aside while the blind path owns the session (the next day, still blind).
    assert.equal(P.decidePlannedRebuild(inputs(zone, at(zone, NEXT, 20, 0), {
      selfHeal: { blindPhase: BR.blindRemediationPhase(), starvedSinceMs: null, canRemediate: true },
    })).kind, 'skip');
  } finally {
    BR.setBlindRemediationHooks(null);
    BR.resetBlindRemediation();
  }
  assert.equal(BR.blindRemediationPhase(), 'idle');
});

/* ══ the write counter (ecoflow/commands.ts runCommand) ═══════════════════ */

test('deviceWriteActivity counts a write while its call is outstanding, and stamps when it returned, success or failure', async () => {
  const original = ecoflow.sendCommand;
  try {
    let release!: () => void;
    ecoflow.sendCommand = () => new Promise((res) => { release = () => res({}); });
    assert.equal(deviceWriteActivity().inFlight, 0);
    const before = Date.now();
    const p = debugSendCommand({ sn: 'TESTSN', body: { x: 1 }, source: {} });
    assert.equal(deviceWriteActivity().inFlight, 1, 'outstanding');
    release();
    assert.equal((await p).outcome, 'success');
    assert.equal(deviceWriteActivity().inFlight, 0);
    assert.ok((deviceWriteActivity().lastEndedAtMs ?? 0) >= before, 'stamped');
    ecoflow.sendCommand = () => Promise.reject(new Error('EcoFlow API error 8521: signature is wrong'));
    assert.equal((await debugSendCommand({ sn: 'TESTSN', body: {}, source: {} })).outcome, 'failure');
    assert.equal(deviceWriteActivity().inFlight, 0, 'a failed write is not left counted');
  } finally {
    ecoflow.sendCommand = original;
  }
});

/* ══ integration pins (index.ts has no seam a unit test can drive) ════════ */

const INDEX = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8')
  .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('★★ the session is stamped where it opens and cleared where it is torn down', () => {
  assert.ok(INDEX.includes('    stopMqtt = mqttHandle.stop;\n    mqttSessionOpenedAtMs = Date.now();\n    mqttSessionClient = mqttHandle.client;\n'));
  const fn = INDEX.slice(INDEX.indexOf('function rebuildMqttSession(): void {'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.ok(body.includes('  mqttSessionOpenedAtMs = null;') && body.includes('  mqttSessionClient = null;'));
  assert.ok(body.indexOf('mqttSessionOpenedAtMs = null;') < body.indexOf('void startMqttWithRetry();'));
});

test('★★★ the planned rebuild reads every guard, books nothing, and is registered after the state it reads', () => {
  const at0 = INDEX.indexOf('const plannedRebuild = new PlannedRebuildScheduler({');
  assert.ok(at0 > 0);
  const block = INDEX.slice(at0, INDEX.indexOf('plannedRebuildTick.unref();', at0));
  for (const s of [
    'sessionOpenedAtMs: mqttSessionClient?.connected === true ? mqttSessionOpenedAtMs : null,',
    'selfHeal: { blindPhase: blindRemediationPhase(), starvedSinceMs: selfHealState.starvedSinceMs, canRemediate: canRemediateNow(selfHealState, nowMs) },',
    'writes: { ...deviceWriteActivity(), actuationTick: nightActuationInFlight, chargeNowVerify: chargeNowState.pendingVerify != null },',
    'forceChargeOn: panelForceChargeOn(store.get().devices),',
    'nightCharge: nightChargeHold(nightCycleView(), nowMs, liveReserveSocPct()),',
    'try { tariffWindow = tariffWindowNear(tariffModelFromEnv(), nowMs); } catch { tariffWindow = \'the tariff could not be read\'; }',
    'try { evening = plannedEveningSpan(); } catch { tariffWindow ??= \'the night-charge schedule could not be read\'; }',
    'hourOf: (ymd) => plannedHourStart(ymd, siteTimeZone(), tariffModelFromEnv(), plannedEveningSpan()),',
    'rebuild: () => rebuildMqttSession(),',
    'zone: siteTimeZone(),',
  ]) assert.ok(block.includes(s), s);
  for (const banned of ['recordRemediationHeal', 'saveSelfHealState', 'healTimesMs', 'lastHealMs', 'evaluateSelfHeal']) {
    assert.ok(!block.includes(banned), `the planned rebuild must not touch ${banned}`);
  }
  const span = INDEX.slice(INDEX.indexOf('const plannedEveningSpan = (): EveningSpan | null => {'), at0);
  assert.ok(span.includes('  if (!nightChargeEnabled) return null;\n  const sched = nightScheduleNow();\n  return { fireMin: sched.notify.fireMin, cutoffMin: sched.eveningCutoffMin };'),
    'the evening span: the live schedule, none with night charge off');
  for (const decl of ['let nightActuationInFlight', 'const chargeNowState', 'let nightCycleTrailing', 'const selfHealState']) {
    assert.ok(INDEX.indexOf(decl) > 0 && INDEX.indexOf(decl) < at0, `${decl} exists before the scheduler`);
  }
  assert.match(block, /setInterval\(\(\) => \{\n  try \{ plannedRebuild\.tick\(Date\.now\(\)\); \}/);
});
