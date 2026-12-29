import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildNightChargeInputs, computeNightChargePlan, nightChargeStateFields, nightChargeRoleFields, chargeLevelPct, statedBuyKwh,
  setLatestNightChargePlan, getLatestNightChargePlan,
  type NightChargeInputDeps, type NightForecastHour, type NightChargePlan,
} from '../src/nightChargeAdvisor.js';
import { nextChargeableOpenMs, nextOnPeakStartMs, OVERNIGHT_CYCLE, type ChargeLegRole } from '../src/chargeWindows.js';
import { pvSurplusFromBand } from '../src/chargeTaper.js';
import { buildApsREvModel, rateAt } from '../src/tariff.js';
import {
  armCycle, emptyCycle, promoteCycle, missedApplyDue, cycleLegsStatus, type ChargeCycleState,
} from '../src/chargeCycle.js';
import { decideActuation, nightChargeSpokenNotice, APPLY_LATE_MS, type NightActuationState } from '../src/nightChargeActuator.js';
import { decideForceCharge } from '../src/nightForceCharge.js';
import { buildNightChargeMessage } from '../src/notify.js';
import { middayShadowView } from '../../web/src/cards/nightChargeText.js';
import {
  runMiddayShadowEvening, shadowCycleConfig, backupLegSizing, costLegSizing, refreshLeg, shadowRefreshDue, standingRefresh,
  refreshFromSized, refreshSizing, middayChargeStateFields, middayShadowLedgerColumns, middayShadowRefreshLedgerColumns,
  middayShadowLogLines, middayShadowRefreshLogLine, coerceMiddayShadowRecord, windowP50Kwh, shadowServed,
  liveOvernightWrote, notComparableRefresh, refreshResized, middayShadowRefreshPreview, NOT_COMPARABLE_REASON, MIDDAY_CHARGE_BASIS,
  notArmedRefresh, shadowCycleRefusal, middayShadowRefreshPreviewLogLine,
  MIDDAY_SHADOW_LOG_TAG, MIDDAY_SHADOW_FRESH_MS, REFRESH_LEAD_MS, REFRESH_DEADLINE_MS,
  heldImportEstimate, heldSpan, OPTION_B_DISPOSITION,
  type MiddayShadowRecord, type ShadowLegSizing, type ShadowSized, type ShadowArmCandidate, type ShadowArmVerdict, type ShadowRefresh,
  setMiddayLegSource,
} from '../src/middayShadow.js';

/**
 * R4 — THE WINTER MID-DAY CYCLE IN SHADOW (plan §8 R4). Both legs are computed at 21:30 on a winter
 * weekday and at the 09:30 refresh, and NOTHING of them is written, armed, pushed or announced: the
 * overnight leg runs exactly as before.
 *
 * The fixture is Wednesday 2026-10-14 21:30 (after the season grace) for Thursday 10-15 10:00–15:00,
 * the 09-30 morning's median PV and load, the 2026-10-12 evening's house load (middayPlan.test.ts),
 * planned by the real engine.
 */

const H = 3_600_000;
const M = 60_000;
const POOL = 92.16;
const MODEL = buildApsREvModel();
const periodIdAt = (ts: number): string => rateAt(MODEL, ts).periodId;
const phx = (mo: number, d: number, h: number, mi = 0): number => Date.UTC(2026, mo - 1, d, h + 7, mi);
const phxHour = (ts: number): number => (new Date(ts).getUTCHours() + 17) % 24;
const NOW = phx(10, 14, 21, 30);
const DAY = '2026-10-14';
const CFG = shadowCycleConfig('cost', 90);

const P50_W = [0, 94, 608, 2647, 4725, 6276, 6635, 6695, 6243, 5274, 3938, 2057, 573, 21];
const LOAD_W = [2188, 1864, 1646, 2068, 1851, 2158, 2202, 2927, 3228, 4020, 3435, 3738, 3205, 2978];
const houseKw = (h: number): number => (h >= 21 || h < 0 ? 2.8 : h < 5 ? 2.2 : h < 17 ? 2.6 : 3.4);
const loadW = (h: number): number => (h >= 5 && h <= 18 ? LOAD_W[h - 5] : houseKw(h) * 1000);
const pvW = (h: number): number => (h >= 5 && h <= 18 ? P50_W[h - 5] : 0);

function band(fromMs: number): NightForecastHour[] {
  const out: NightForecastHour[] = [];
  for (let ts = Math.floor(fromMs / H) * H; ts < phx(10, 15, 23); ts += H) {
    const h = phxHour(ts);
    out.push({ ts, pvP10W: pvW(h) * 0.8, loadP90W: loadW(h) * 1.35, embeddedEvW: 0, loadP50W: loadW(h), pvP50W: pvW(h) });
  }
  return out;
}

/** The deps a live overnight plan (no spec) or a shadow leg (its sizing) is planned with. */
function deps(o: { nowMs?: number; socNowPct?: number; sizing?: ShadowLegSizing; forceCharge?: boolean } = {}): NightChargeInputDeps {
  const nowMs = o.nowMs ?? NOW;
  const hours = band(nowMs);
  const sz = o.sizing;
  const winEnd = sz?.spec.window?.endMs ?? phx(10, 15, 5);
  const loads = new Map(hours.map((x) => [x.ts, x.loadP50W ?? 0]));
  const s = pvSurplusFromBand({
    hours: hours.map((x) => ({ ts: x.ts, p50W: x.pvP50W ?? 0, p90W: (x.pvP50W ?? 0) * 1.3 })),
    loadAt: (ts) => loads.get(ts), fromMs: winEnd, toMs: sz?.surplusEndMs ?? winEnd + 14 * H,
  });
  return {
    nowMs, fullKwh: POOL, socNowPct: o.socNowPct ?? 60, reserveFloorPct: 16, cushionPct: 15, socCoherent: true,
    islandedLoadKw: 2.62, outageCushionHours: 4, islandedLoadSafety: 1.25,
    objectiveMode: 'cost', costMaxSocPct: 90,
    legEff: 0.927, dischargeEff: 0.94, chargeCapKw: 17.8, gridInputCapKw: 17,
    periodIdAt, cheapPeriodId: 'overnight', windowScanHours: 30,
    bandHours: hours, dayRollups: [], realizedDailyErrHalfFrac: 0.1,
    nextRechargeMs: sz ? sz.nextRechargeMs : nextChargeableOpenMs(MODEL, phx(10, 15, 6)),
    ev: { p90SessionKwh: null, chargeStartMs: null, sessionCount: 0 }, evMaxLoadW: 11520,
    confidenceTier: 'forecast', forecastPresent: true, calScoredDays: 30, minCalScoredDays: 14, bandCoverageFrac: 0.85,
    morningPvSurplusP90Kwh: s.p90Kwh, morningPvSurplusP50Kwh: s.p50Kwh, longGapAhead: false, prePeakPvSurplusP10Kwh: null,
    minBuyKwh: 1, buyDebiasFactor: 1, buyDebiasBasis: 'default', buyDebiasSamples: 0,
    forceChargeEligible: o.forceCharge ?? false,
    ...(sz ? { windowSpec: sz.spec } : {}),
  };
}
const livePlan = (o: Parameters<typeof deps>[0] = {}): NightChargePlan => computeNightChargePlan(buildNightChargeInputs(deps(o)));

/** The shadow's planner: the real engine on the leg's sizing, as index.ts sizeShadowLeg does. */
function engineSizer(calls: ShadowLegSizing[], o: { socNowPct?: number; nowMs?: number } = {}) {
  return async (sz: ShadowLegSizing): Promise<ShadowSized> => {
    calls.push(sz);
    const d = deps({ ...o, sizing: sz, forceCharge: sz.spec.role === 'cost' });
    const plan = computeNightChargePlan(buildNightChargeInputs(d));
    return { plan, ...windowP50Kwh(d.bandHours, sz.spec.window!) };
  };
}
/** The shadow's arm probe: armCycle against `cycle`, its result dropped (index.ts shadowArmProbe). */
function probeOn(cycle: ChargeCycleState, calls: ShadowArmCandidate[][] = []) {
  return (cands: ShadowArmCandidate[]): ShadowArmVerdict => {
    calls.push(cands);
    const r = armCycle(cycle, DAY, cands.map((c) => ({ role: c.role, kind: c.kind, plan: c.plan, forceChargeEnabled: c.role === 'cost' })), NOW, 16);
    return { armed: r.legs.map((l) => l.leg), refused: r.refused };
  };
}

/** Tonight's live overnight arm, as the evening job makes it. */
function liveArm(plan: NightChargePlan): ChargeCycleState {
  const r = armCycle(emptyCycle(), DAY, [{ role: 'cost', kind: 'overnight', plan, forceChargeEnabled: false, announcedLevelPct: chargeLevelPct(plan), announcedExpectedKwh: statedBuyKwh(plan) }], NOW, 16);
  assert.ok(r.cycle, 'the overnight leg arms');
  return r.cycle!;
}

/* ══ the evening ═══════════════════════════════════════════════════════════ */

test('★★★ a winter weekday evening sizes both legs: the backup Wed 23:00–Thu 05:00 on option A, then the cost leg from the pool it protects', async () => {
  const live = livePlan();
  const cycle = liveArm(live);
  const sizings: ShadowLegSizing[] = [];
  const probes: ShadowArmCandidate[][] = [];
  const rec = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [100, 100, null],
    sizeLeg: engineSizer(sizings), armProbe: probeOn(cycle, probes),
  });
  assert.notEqual(rec, 'panelStale');
  const r = rec as MiddayShadowRecord;
  assert.equal(r.why, 'midday');
  assert.equal(r.day, DAY);
  assert.deepEqual([r.backup!.windowStartMs, r.backup!.windowEndMs], [phx(10, 14, 23), phx(10, 15, 5)]);
  assert.deepEqual([r.cost!.windowStartMs, r.cost!.windowEndMs], [phx(10, 15, 10), phx(10, 15, 15)]);
  // The backup first, its horizon the next overnight open (option A): Thursday 23:00. Option B is
  // sized last (v1.192.0), for comparison: its walk ends at the mid-day open.
  assert.equal(sizings.length, 3);
  assert.equal(sizings[2].spec.role, 'backup');
  assert.equal(sizings[2].nextRechargeMs, phx(10, 15, 10), 'option B walks to the mid-day open');
  assert.equal(sizings[2].spec.backupHold, undefined, 'option B anchors nothing');
  assert.equal(sizings[0].spec.role, 'backup');
  assert.equal(sizings[0].nextRechargeMs, phx(10, 15, 23));
  assert.equal(sizings[1].spec.role, 'cost');
  assert.equal(sizings[1].nextRechargeMs, phx(10, 15, 23), 'the mid-day leg carries the house to 23:00 the same day');
  assert.equal(sizings[1].surplusEndMs, phx(10, 15, 16), 'its PV surplus runs from the close to the on-peak start');
  assert.equal(sizings[1].spec.curtailFromPct, 90, 'the taper line of a 100% charge ceiling');
  // The backup arms (60% at 21:30 walks under the line before 23:00 the next day) and its 50% hold
  // is the cost leg's anchor.
  assert.equal(r.backup!.chargeTonight, true);
  assert.equal(r.backup!.wouldArm, true, r.backup!.disposition);
  assert.equal(r.backup!.reservePct, 50, 'written 50 (the walk asks for more)');
  assert.deepEqual(sizings[1].spec.backupHold, { pct: 50, untilMs: phx(10, 15, 5) });
  assert.equal(r.cost!.wouldArm, true, r.cost!.disposition);
  assert.equal(r.cost!.reservePct, 50);
  assert.equal(r.cost!.reserveBasis, 'resilience');
  assert.ok(r.cost!.levelPct! > 80, `the force-charge carries the cost fill (${r.cost!.levelPct}%)`);
  assert.ok(r.cost!.windowPvP50Kwh! > 20 && r.cost!.windowLoadP50Kwh! > 10, 'the planned window PV and load are recorded');
  // Probed alone, then both together; the backup first.
  assert.deepEqual(probes.map((p) => p.map((c) => c.role)), [['backup'], ['backup', 'cost']]);
});

test('★★★ Friday and Saturday evenings, summer and the season grace: no mid-day cycle, nothing sized, nothing probed', async () => {
  for (const [nowMs, why] of [
    [phx(10, 16, 21, 30), 'no-run-in-scan'], // Friday
    [phx(10, 17, 21, 30), 'no-run-in-scan'], // Saturday
    [phx(10, 5, 21, 30), 'season-grace'],    // Monday in the first week of October
    [Date.UTC(2026, 6, 14, 4, 30), 'no-run-in-scan'], // a July evening
  ] as const) {
    const sizings: ShadowLegSizing[] = [];
    const probes: ShadowArmCandidate[][] = [];
    const r = await runMiddayShadowEvening({
      nowMs, day: 'x', model: MODEL, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [],
      sizeLeg: engineSizer(sizings), armProbe: probeOn(emptyCycle(), probes),
    }) as MiddayShadowRecord;
    assert.equal(r.why, why, new Date(nowMs).toISOString());
    assert.equal(r.cost, null);
    assert.equal(r.backup, null);
    assert.equal(sizings.length + probes.length, 0);
    assert.match(middayShadowLogLines(r)[0], /no mid-day cycle/);
  }
  // A configuration that does not ask for a mid-day buy is recorded with its reason.
  const res = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: shadowCycleConfig('resilience', 90), mode: 'supervised', chgMaxSocPcts: [],
    sizeLeg: engineSizer([]), armProbe: probeOn(emptyCycle()),
  }) as MiddayShadowRecord;
  assert.equal(res.why, 'not-cost-objective');
});

test('★★★ advisory mode arms nothing: no probe, every leg "not armed", and no backup hold anchors the cost leg', async () => {
  const sizings: ShadowLegSizing[] = [];
  const probes: ShadowArmCandidate[][] = [];
  const r = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: CFG, mode: 'advisory', chgMaxSocPcts: [100],
    sizeLeg: engineSizer(sizings), armProbe: probeOn(emptyCycle(), probes),
  }) as MiddayShadowRecord;
  assert.equal(probes.length, 0);
  assert.equal(r.backup!.wouldArm, false);
  assert.equal(r.cost!.wouldArm, false);
  assert.match(r.cost!.disposition, /advisory/);
  assert.equal(sizings[1].spec.backupHold, null);
});

test('★★ a backup the arm probe refuses gives the cost leg no hold, and says why', async () => {
  const sizings: ShadowLegSizing[] = [];
  const r = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [100],
    sizeLeg: engineSizer(sizings),
    armProbe: (cands) => ({ armed: [], refused: cands.map((c) => ({ role: c.role, reason: 'the 2026-10-13 reserve write is still applied and not yet restored' })) }),
  }) as MiddayShadowRecord;
  assert.equal(r.backup!.wouldArm, false);
  assert.match(r.backup!.disposition, /^would not arm — the 2026-10-13 reserve write/);
  assert.equal(sizings[1].spec.backupHold, null);
  assert.match(r.cost!.disposition, /^would not arm/);
});

test('★★★ a cost leg the re-entry line holds is recorded as held for it — not as "no buy needed" — and a refresh that holds on it says so', async () => {
  // The engine's re-entry hold (nightChargeAdvisor: a write under floor + 25), as the cost leg's sizing.
  const held = { ...livePlan(), chargeTonight: false, middayReentryHold: { arrivalPct: 38, linePct: 41 } } as NightChargePlan;
  const sizer = engineSizer([]);
  const r = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [100],
    sizeLeg: async (sz) => (sz.spec.role === 'cost' ? { plan: held, windowPvP50Kwh: null, windowLoadP50Kwh: null } : sizer(sz)),
    armProbe: probeOn(emptyCycle()),
  }) as MiddayShadowRecord;
  assert.equal(r.cost!.wouldArm, false);
  assert.equal(r.cost!.disposition, 'not armed — the plan holds: the charge would take the pool only to ~38%, under the 41% re-entry line');
  const rf = refreshLeg({ announced: ANN, refreshed: fresh({ chargeTonight: false, reentryHold: { arrivalPct: 38, linePct: 41 } }) });
  assert.equal(rf.disposition, 'cancelled');
  assert.equal(rf.reason, 'the refreshed plan holds: the charge would take the pool only to ~38%, under the 41% re-entry line');
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ chargeTonight: false }) }).reason, 'the refreshed plan holds: no charge is needed');
});

/* ══ v1.192.0 — what each hold sends to the grid, and option B beside A ═════════════ */

const RATED = buildApsREvModel({
  confirmed: true,
  onPeak: { summer: 39.5, winter: 39.5 }, superOffPeak: { summer: null, winter: 8.2 },
  overnight: { summer: 12.59, winter: 12.59 }, offPeak: { summer: 17, winter: 17 },
});
/** The engine sizer with the held import index.ts attaches (recomputeNightChargePlan's extras). */
function heldSizer(calls: ShadowLegSizing[]) {
  const sizer = engineSizer(calls);
  return async (sz: ShadowLegSizing): Promise<ShadowSized> => {
    const r = await sizer(sz);
    const d = deps({ sizing: sz, forceCharge: sz.spec.role === 'cost' });
    const w = sz.spec.window!;
    return {
      ...r,
      heldImport: heldImportEstimate({
        hours: d.bandHours, ...heldSpan(w, nextOnPeakStartMs(RATED, w.startMs)),
        startSocPct: r.plan.expectedStartSocPct ?? null,
        holdPct: r.plan.chargeTonight && r.plan.setpointSocPct != null ? Math.min(50, Math.max(10, Math.round(r.plan.setpointSocPct))) : null,
        floorPct: r.plan.reserveFloorPct, fullKwh: POOL, dischargeEff: 0.94, legEff: 0.927,
        centsAt: (ms) => rateAt(RATED, ms).centsPerKwh, replaceCentsPerKwh: sz.replaceCentsPerKwh ?? null,
      }),
    };
  };
}

test('★★★ the evening records what each hold sends to the grid, and option B beside A — B is never armed and anchors nothing', async () => {
  const sizings: ShadowLegSizing[] = [];
  const probes: ShadowArmCandidate[][] = [];
  const r = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: RATED, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [100, 100, null],
    sizeLeg: heldSizer(sizings), armProbe: probeOn(liveArm(livePlan()), probes),
  }) as MiddayShadowRecord;
  // Every leg is priced against the mid-day window's rate.
  for (const sz of sizings) assert.equal(sz.replaceCentsPerKwh, 8.2);
  // Option A's 50% hold, 23:00–05:00: the house load it turns away goes on the 12.59¢ overnight rate.
  const a = r.backup!.heldImport!;
  assert.equal(r.backup!.reservePct, 50);
  assert.deepEqual([a.fromMs, a.untilMs], [phx(10, 14, 23), phx(10, 15, 5)]);
  // The figures chapter 15 part 2 and the 1.192.0 changelog state: ~9.3 kWh, ~$0.30 a weeknight.
  assert.ok(Math.abs(a.kwh - 9.3) <= 0.1, `option A sends ~${a.kwh} kWh to the grid overnight`);
  assert.ok(Math.abs(a.netUsd! - 0.3) <= 0.02, `and adds ~$${a.netUsd} to the bill`);
  // Option B walks only to the mid-day open: a lower hold, less held import — never armed, never probed.
  const b = r.backupB!;
  assert.equal(b.disposition, OPTION_B_DISPOSITION);
  assert.equal(b.wouldArm, false);
  // Written 40, ~0.6 kWh, ~$0.02 (the stated figures).
  assert.equal(b.chargeTonight, true);
  assert.equal(b.reservePct, 40, `B holds ${b.reservePct}% against A's ${r.backup!.reservePct}%`);
  assert.ok(Math.abs(b.heldImport!.kwh - 0.6) <= 0.1, `B sends ~${b.heldImport!.kwh} kWh`);
  assert.ok(Math.abs(b.heldImport!.netUsd! - 0.02) <= 0.02, `and adds ~$${b.heldImport!.netUsd}`);
  assert.deepEqual(probes.map((p) => p.map((c) => c.role)), [['backup'], ['backup', 'cost']], 'B is never probed');
  // The cost leg's own hold under the fixture's sun sends nothing (the stated figure). Its sign alone
  // proves nothing: at one rate the credit is 1 / (0.94 × 0.927) ≈ 1.15 × the import whenever nothing spills.
  assert.equal(r.cost!.heldImport!.kwh, 0);
  assert.deepEqual([r.cost!.heldImport!.fromMs, r.cost!.heldImport!.untilMs], [phx(10, 15, 10), phx(10, 15, 15)]);
  // The log, the ledger and the restart path carry all of it.
  const lines = middayShadowLogLines(r);
  assert.match(lines[0], /the reserve sends ~[\d.]+ kWh of house load to the grid \(median load and PV\), adding ~\$0\.\d\d to the bill/);
  assert.match(lines[1], /^night-charge\[midday-shadow\]: 2026-10-14 backup option B \(walk to the mid-day open\), for comparison: never armed — .*Shadow only\.$/);
  const cols = middayShadowLedgerColumns(r);
  assert.equal(cols.shadow_backup_held_import_kwh, a.kwh);
  assert.equal(cols.shadow_backup_held_net_usd, a.netUsd);
  assert.equal(cols.shadow_backup_b_setpoint_pct, b.reservePct);
  assert.equal(cols.shadow_backup_b_held_import_kwh, b.heldImport?.kwh ?? null);
  assert.equal(cols.shadow_cost_held_import_kwh, r.cost!.heldImport?.kwh ?? null);
  assert.deepEqual(coerceMiddayShadowRecord(JSON.parse(JSON.stringify(r))), r);
  // A record from before v1.192.0 reads back as it was written: no option B, no held import.
  const old = JSON.parse(JSON.stringify(r));
  delete old.backupB; delete old.backup.heldImport; delete old.cost.heldImport;
  const back = coerceMiddayShadowRecord(old)!;
  assert.equal('backupB' in back, false);
  assert.equal('heldImport' in back.backup!, false);
  assert.equal(middayShadowLedgerColumns(back).shadow_backup_held_import_kwh, null);
});

test('★★ option B that the planner has nothing for is left null; the evening is not deferred for it', async () => {
  const sizer = engineSizer([]);
  let n = 0;
  const r = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [100],
    sizeLeg: async (sz) => (++n === 3 ? 'panelStale' : sizer(sz)), armProbe: probeOn(emptyCycle()),
  });
  assert.notEqual(r, 'panelStale');
  assert.equal((r as MiddayShadowRecord).backupB, null);
  assert.ok((r as MiddayShadowRecord).cost != null);
});

test('★★ a stale panel defers the whole evening (no half record)', async () => {
  let n = 0;
  const r = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [],
    sizeLeg: async () => { n++; return 'panelStale'; }, armProbe: probeOn(emptyCycle()),
  });
  assert.equal(r, 'panelStale');
  assert.equal(n, 1);
});

/* ══ ★★★ NOTHING IS WRITTEN, ARMED, PUSHED OR ANNOUNCED FOR THE MID-DAY LEG ═════════════════ */

interface Effects {
  writes: Array<{ t: number; what: string; leg: ChargeLegRole; kind: string }>;
  pushes: Array<{ t: number; what: string }>;
}

/** The actuator ticks over the cycle, as runNightActuationTick drives them: the cycle step, the
 *  missed-apply push, the reserve decision and the force-charge decision. Every write and push is
 *  counted. The panel reads back what was written. */
function runTicks(cycle0: ChargeCycleState, times: number[], fx: Effects): { cycle: ChargeCycleState; actions: string[] } {
  let cycle = cycle0;
  let reserve = 16;
  const actions: string[] = [];
  for (const t of times) {
    const step = promoteCycle(cycle, t, reserve);
    if (step) cycle = step.cycle;
    for (const leg of [cycle.active, ...cycle.pendingLegs]) {
      if (missedApplyDue(leg, t)) fx.pushes.push({ t, what: `missed apply ${leg.leg}/${leg.windowKind}` });
    }
    const s: NightActuationState = cycle.active;
    const a = decideActuation(s, t, { mode: 'supervised', writeReady: false, currentReservePct: reserve, socCoherent: true, vitalsRed: false, gridPresent: true });
    actions.push(`${new Date(t).toISOString()} ${a.kind}`);
    const leg = cycle.active;
    switch (a.kind) {
      case 'apply':
        fx.writes.push({ t, what: `reserve → ${a.targetPct}`, leg: leg.leg, kind: leg.windowKind });
        cycle = { ...cycle, active: { ...leg, applyAttemptedAtMs: t, attemptBaselinePct: reserve, appliedAtMs: t, priorReservePct: reserve } };
        reserve = a.targetPct;
        break;
      case 'applyVerified':
        cycle = { ...cycle, active: { ...leg, applyVerifiedAtMs: t } };
        break;
      case 'revert':
        fx.writes.push({ t, what: `reserve → ${a.restorePct}`, leg: leg.leg, kind: leg.windowKind });
        cycle = { ...cycle, active: { ...leg, revertedAtMs: t } };
        reserve = a.restorePct;
        break;
      case 'revertVerified':
        cycle = { ...cycle, active: { ...leg, revertVerifiedAtMs: t } };
        break;
      case 'none':
        break;
      default:
        throw new Error(`unexpected action ${a.kind} at ${new Date(t).toISOString()}`);
    }
    // The force-charge decision, after the overnight leg (it rides no overnight write here): from
    // 09:00 on it must find nothing to do.
    if (t >= phx(10, 15, 9)) {
      const f = decideForceCharge(cycle.active, t, {
        enabled: true, gridPresent: true, gridStaLost: false, ceilingReadbackPct: 90, slotsOn: [], connectedSlots: [1, 2, 3],
        vitalsRed: false, socCoherent: true, poolSocPct: 40, fullKwh: POOL, chargeRateKw: 13, nextLegOpenMs: null,
      });
      if (f.kind !== 'none') fx.writes.push({ t, what: `force-charge ${f.kind}`, leg: cycle.active.leg, kind: cycle.active.windowKind });
    }
  }
  return { cycle, actions };
}

const TICKS = [
  phx(10, 14, 22, 59), phx(10, 14, 23), phx(10, 14, 23, 1), phx(10, 15, 2), phx(10, 15, 5), phx(10, 15, 5, 1),
  phx(10, 15, 9, 30), phx(10, 15, 9, 55), phx(10, 15, 10), phx(10, 15, 10, 1), phx(10, 15, 10, 31), phx(10, 15, 12),
  phx(10, 15, 14, 59), phx(10, 15, 15), phx(10, 15, 15, 1), phx(10, 15, 15, 30), phx(10, 15, 16), phx(10, 15, 19),
];

test('★★★ the 21:30 job and the 10:00/15:00 ticks on a winter weekday: zero writes, pushes or announcements for the mid-day leg; the overnight leg exactly as before', async () => {
  // The evening, as the job runs it: the live overnight plan, its push and speech, its arm.
  const live = livePlan();
  setLatestNightChargePlan(live);
  const liveCycle = liveArm(live);
  const frozen = JSON.stringify(liveCycle);
  const ctx = { cancelDeadlineText: 'at 11:00 PM', cancelDeadlineTextEs: 'a las 11:00 PM', targetPct: liveCycle.active.targetPct! };
  const pushBefore = buildNightChargeMessage(live, 'charge', ctx, null, 'supervised');
  const speechBefore = nightChargeSpokenNotice({
    levelPct: chargeLevelPct(live) ?? ctx.targetPct, reservePct: ctx.targetPct, expectedKwh: statedBuyKwh(live), toward: false,
    deadlineText: ctx.cancelDeadlineText, deadlineTextEs: ctx.cancelDeadlineTextEs, cushionShortfall: live.cushionShortfall === true,
  });
  const entitiesBefore = { ...nightChargeStateFields(live, NOW), ...nightChargeRoleFields(live, NOW) };

  // …then the shadow, probing against that very cycle.
  const rec = await runMiddayShadowEvening({
    nowMs: NOW, day: DAY, model: MODEL, cfg: CFG, mode: 'supervised', chgMaxSocPcts: [100],
    sizeLeg: engineSizer([]), armProbe: probeOn(liveCycle),
  }) as MiddayShadowRecord;
  assert.equal(rec.cost!.wouldArm, true, 'the shadow says the mid-day leg would arm');
  assert.equal(rec.backup!.wouldArm, true);

  // Nothing of it reached the live cycle, the plan holder, the push, the speech or the night entities.
  assert.equal(JSON.stringify(liveCycle), frozen, 'the cycle record is untouched');
  assert.equal(liveCycle.pendingLegs.length, 0);
  assert.equal(liveCycle.active.windowKind, 'overnight');
  assert.equal(getLatestNightChargePlan(), live, 'the plan holder is the live plan');
  assert.deepEqual(buildNightChargeMessage(getLatestNightChargePlan(), 'charge', ctx, null, 'supervised'), pushBefore);
  assert.deepEqual(nightChargeSpokenNotice({
    levelPct: chargeLevelPct(live) ?? ctx.targetPct, reservePct: ctx.targetPct, expectedKwh: statedBuyKwh(live), toward: false,
    deadlineText: ctx.cancelDeadlineText, deadlineTextEs: ctx.cancelDeadlineTextEs, cushionShortfall: live.cushionShortfall === true,
  }), speechBefore);
  assert.deepEqual({ ...nightChargeStateFields(getLatestNightChargePlan(), NOW), ...nightChargeRoleFields(getLatestNightChargePlan(), NOW) }, entitiesBefore);
  assert.equal(entitiesBefore.night_charge_role, 'cost');
  assert.equal(middayChargeStateFields(rec, NOW).midday_charge_recommended, false, 'a shadow is never recommended');
  assert.deepEqual(cycleLegsStatus(liveCycle, NOW).map((l) => `${l.leg}/${l.windowKind}`), ['cost/overnight']);

  // The ticks through the night, the 10:00 open and the 15:00 close: with the shadow, and without it.
  const withShadow: Effects = { writes: [], pushes: [] };
  const a = runTicks(liveCycle, TICKS, withShadow);
  const baseline: Effects = { writes: [], pushes: [] };
  const b = runTicks(liveArm(livePlan()), TICKS, baseline);
  assert.deepEqual(a.actions, b.actions, 'the overnight leg behaves exactly as without the shadow');
  assert.deepEqual(withShadow, baseline);
  // The overnight leg writes at 23:00 and restores at 05:00 — and that is every write there is.
  assert.deepEqual(withShadow.writes.map((w) => [new Date(w.t).toISOString(), w.what, w.leg, w.kind]), [
    [new Date(phx(10, 14, 23)).toISOString(), `reserve → ${liveCycle.active.targetPct}`, 'cost', 'overnight'],
    [new Date(phx(10, 15, 5)).toISOString(), 'reserve → 16', 'cost', 'overnight'],
  ]);
  assert.equal(withShadow.writes.filter((w) => w.t >= phx(10, 15, 9)).length, 0, 'nothing at 10:00 or 15:00');
  assert.equal(withShadow.writes.filter((w) => w.kind === 'super_off_peak').length, 0);
  assert.deepEqual(withShadow.pushes, [], 'no missed-apply push: no mid-day leg was ever armed');
  assert.equal(a.cycle.pendingLegs.length, 0);

  // The 09:30 refresh. The live overnight leg wrote at 23:00 (a write mode, the cost objective), so
  // the 09:30 pool is not the one a mid-day cycle would have had: the refresh is recorded as not
  // comparable, never re-sized on it (index.ts runMiddayShadowTickInner, step 2).
  const due = shadowRefreshDue(rec, phx(10, 15, 9, 30));
  assert.equal(due, 'run');
  assert.equal(liveOvernightWrote(rec, a.cycle.active), true, 'the live overnight leg wrote');
  // Re-sized on the post-charge pool it would read the cost leg as nearly done — the defect.
  const sz = refreshSizing(MODEL, rec, CFG, [100])!;
  const postCharge = refreshFromSized(rec, await engineSizer([], { nowMs: phx(10, 15, 9, 30), socNowPct: 70 })(sz), phx(10, 15, 9, 30));
  assert.ok(postCharge.expectedBuyKwh == null || postCharge.expectedBuyKwh < rec.cost!.expectedBuyKwh! / 2,
    `${postCharge.expectedBuyKwh} against the evening's ${rec.cost!.expectedBuyKwh}: not the mid-day cycle's refresh`);
  // A night the live leg wrote nothing (advisory, or a hold): comparable, re-sized on the pool as it is.
  const unwritten = { day: DAY, appliedAtMs: null, forceChargeOnAtMs: null };
  assert.equal(liveOvernightWrote(rec, unwritten), false);
  const refreshed = refreshFromSized(rec, await engineSizer([], { nowMs: phx(10, 15, 9, 30), socNowPct: 30 })(sz), phx(10, 15, 9, 30));
  assert.ok(['unchanged', 'lowered', 'capped', 'cancelled'].includes(refreshed.disposition));
  assert.equal(JSON.stringify(liveCycle), frozen);
});

test('★★★ a shadow refresh after the live overnight charge wrote is not comparable: not re-sized, the evening figures stand, nothing pushed', () => {
  const r = record();
  const at = phx(10, 15, 9, 30);
  assert.equal(liveOvernightWrote(r, { day: DAY, appliedAtMs: phx(10, 14, 23), forceChargeOnAtMs: null }), true, 'the reserve raise');
  assert.equal(liveOvernightWrote(r, { day: DAY, appliedAtMs: null, forceChargeOnAtMs: phx(10, 15, 3) }), true, 'a force-charge alone');
  assert.equal(liveOvernightWrote(r, { day: '2026-10-13', appliedAtMs: phx(10, 13, 23), forceChargeOnAtMs: null }), false, 'another evening\'s leg');
  assert.equal(liveOvernightWrote(r, { day: null, appliedAtMs: null, forceChargeOnAtMs: null }), false);
  const nc = notComparableRefresh(at);
  assert.equal(nc.disposition, 'not-comparable');
  assert.equal(nc.wouldPush, false);
  assert.equal(nc.reason, NOT_COMPARABLE_REASON);
  assert.match(nc.reason, /^the live overnight charge wrote to the panel, so the 09:30 pool is not the one a mid-day cycle would have had/);
  assert.deepEqual([nc.levelPct, nc.reservePct, nc.buyKwh, nc.expectedBuyKwh], [null, null, null, null], 'no re-sized figures');
  assert.equal(refreshResized(nc), false);
  const withNc = { ...r, refresh: nc };
  // The entities keep the evening's figures and say what the refresh was.
  const f = middayChargeStateFields(withNc, at + M);
  assert.equal(f.midday_charge_target_soc_percent, 89.5);
  assert.equal(f.midday_charge_expected_buy_kwh, 34);
  assert.equal(f.midday_charge_refresh, 'not-comparable');
  assert.equal(f.midday_charge_basis, 'shadow');
  // The ledger: the disposition and no refreshed figures; the log line states the basis; no push preview.
  const cols = middayShadowRefreshLedgerColumns(nc);
  assert.equal(cols.shadow_refresh_disposition, 'not-comparable');
  assert.equal(cols.shadow_refreshed_level_pct, null);
  assert.equal(cols.shadow_refreshed_expected_buy_kwh, null);
  assert.match(middayShadowRefreshLogLine(withNc, nc), /refresh — not-comparable: the live overnight charge wrote to the panel/);
  assert.equal(middayShadowRefreshPreview(withNc, nc), null);
  // It round-trips through the file.
  assert.deepEqual(coerceMiddayShadowRecord(JSON.parse(JSON.stringify(withNc))), withNc);
});

/* ══ the morning refresh ════════════════════════════════════════════════════ */

const ANN = { levelPct: 89.5, reservePct: 50, expectedBuyKwh: 34, buyKwh: 47.8 };
const fresh = (o: Partial<NonNullable<Parameters<typeof refreshLeg>[0]['refreshed']>> = {}) => ({
  basisComplete: true, chargeTonight: true, levelPct: 89.5, reservePct: 50, expectedBuyKwh: 34, buyKwh: 47.8, ...o,
});

test('★★★ refreshLeg: lower-only — the announced level is the ceiling; a higher need is "capped", never written', () => {
  assert.deepEqual(refreshLeg({ announced: ANN, refreshed: fresh() }), {
    disposition: 'unchanged', levelPct: 89.5, reservePct: 50, buyKwh: 47.8, expectedBuyKwh: 34, wouldPush: false, reason: 'the evening plan holds as announced',
  });
  const lowered = refreshLeg({ announced: ANN, refreshed: fresh({ levelPct: 80, expectedBuyKwh: 22 }) });
  assert.equal(lowered.disposition, 'lowered');
  assert.equal(lowered.levelPct, 80);
  assert.equal(lowered.wouldPush, true, 'a changed stop pushes');
  const capped = refreshLeg({ announced: ANN, refreshed: fresh({ levelPct: 95, reservePct: 50, expectedBuyKwh: 40 }) });
  assert.equal(capped.disposition, 'capped');
  assert.equal(capped.levelPct, 89.5, 'held at the announced level');
  assert.equal(capped.expectedBuyKwh, null, 'the figure at the capped level is not invented');
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ levelPct: 95, buyKwh: 55 }) }).buyKwh, 47.8, 'the announced worst case, not the capped level\'s');
  assert.equal(capped.wouldPush, true);
  // The reserve never above the announced level, nor 50.
  const lowAnn = { ...ANN, levelPct: 45, reservePct: 45 };
  assert.equal(refreshLeg({ announced: lowAnn, refreshed: fresh({ levelPct: 45, reservePct: 50 }) }).reservePct, 45);
  assert.equal(refreshLeg({ announced: lowAnn, refreshed: fresh({ levelPct: 45, reservePct: 50 }) }).disposition, 'capped');
  // A hold cancels; no plan or an incomplete basis lets the evening plan stand.
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ chargeTonight: false }) }).disposition, 'cancelled');
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ chargeTonight: false }) }).wouldPush, true);
  assert.equal(refreshLeg({ announced: ANN, refreshed: null }).disposition, 'stood');
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ basisComplete: false }) }).disposition, 'stood');
  assert.equal(refreshLeg({ announced: ANN, refreshed: null }).wouldPush, false);
});

test('★★★ refreshLeg: a refreshed reserve above the announced one is "capped", at or under the announced level too — nothing is written, every figure as announced', () => {
  // The 21:30 push named the reserve held from the open: the evening's T_mid (here 30%) caps it as
  // the level caps the stop. A T_mid under 50 is a planner outcome (middayPlan.test.ts: the
  // resilience and pool bases), and the pool term climbs when the 09:30 pool beats the evening's.
  const ann = { levelPct: 70, reservePct: 30, expectedBuyKwh: 10, buyKwh: 20 };
  const held = { disposition: 'capped', levelPct: 70, reservePct: 30, buyKwh: 20, expectedBuyKwh: null, wouldPush: true,
    reason: 'the refreshed reserve (45%) is above the announced 30%: held at it' };
  // The level as announced (it read 'unchanged' with a 45% reserve)…
  assert.deepEqual(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 70, reservePct: 45, expectedBuyKwh: 10, buyKwh: 20 }) }), held);
  // …and the level lowered (it read 'lowered' with a 45% reserve).
  assert.deepEqual(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 60, reservePct: 45, expectedBuyKwh: 8, buyKwh: 20 }) }), held);
  // The worst case stays as announced too: the re-plan's 31 kWh was sized on a 45% reserve (and,
  // on a level cap, a 78% stop) that will not be written. The leg runs on the announced 20.
  assert.deepEqual(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 70, reservePct: 45, expectedBuyKwh: 18, buyKwh: 31 }) }), held);
  assert.equal(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 78, reservePct: 45, expectedBuyKwh: 18, buyKwh: 31 }) }).buyKwh, 20,
    'a level cap keeps the announced worst case');
  assert.equal(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 60, reservePct: 25, expectedBuyKwh: 6, buyKwh: 14 }) }).buyKwh, 14,
    'below a cap the re-plan\'s worst case is the leg\'s');
  // Up to the announced level itself.
  assert.equal(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 60, reservePct: 31 }) }).disposition, 'capped');
  // At or under the announced reserve: a lowering or no change, as before.
  const lower = refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 60, reservePct: 30, expectedBuyKwh: 8 }) });
  assert.equal(lower.disposition, 'lowered');
  assert.equal(lower.reservePct, 30);
  assert.equal(lower.expectedBuyKwh, 8);
  assert.equal(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 70, reservePct: 25, expectedBuyKwh: 10 }) }).reservePct, 25);
  assert.equal(refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 70, reservePct: 30, expectedBuyKwh: 10 }) }).disposition, 'unchanged');
  // A level cap holds the reserve as announced too, never the re-plan's lower one (the live rule).
  const levelCap = refreshLeg({ announced: ann, refreshed: fresh({ levelPct: 80, reservePct: 20 }) });
  assert.equal(levelCap.disposition, 'capped');
  assert.equal(levelCap.reservePct, 30);
  assert.equal(levelCap.levelPct, 70);
  assert.match(levelCap.reason, /refreshed need \(80%\) is above the announced 70%/);
  // No announced reserve: the announced level bounds it.
  assert.equal(refreshLeg({ announced: { ...ann, reservePct: null }, refreshed: fresh({ levelPct: 70, reservePct: 45 }) }).disposition, 'unchanged');
  const noRes = refreshLeg({ announced: { ...ann, levelPct: 45, reservePct: null }, refreshed: fresh({ levelPct: 45, reservePct: 50 }) });
  assert.equal(noRes.disposition, 'capped', 'a reserve above the announced level');
  assert.equal(noRes.reservePct, null);
  // A figure the re-plan does not give stays as announced — never raised to the level or to 50.
  const noFig = refreshLeg({ announced: ann, refreshed: fresh({ levelPct: null, reservePct: null, expectedBuyKwh: 10 }) });
  assert.equal(noFig.disposition, 'unchanged');
  assert.equal(noFig.levelPct, 70);
  assert.equal(noFig.reservePct, 30);
  assert.equal(refreshLeg({ announced: { ...ann, reservePct: null, levelPct: null }, refreshed: fresh({ levelPct: 80, reservePct: 60 }) }).reservePct, 50, 'never above the panel\'s 50');
});

test('★★★ the shadow refresh of a raised reserve: the ledger, the entity and the preview push say what the live refresh would do', () => {
  const r = record({ cost: { ...record().cost!, levelPct: 70, reservePct: 30, expectedBuyKwh: 10, costCeilingSocPct: 70 } });
  const at = phx(10, 15, 9, 31);
  const p = { basisComplete: true, chargeTonight: true, setpointSocPct: 45, expectedWriteLevelPct: 70, costCeilingSocPct: 70,
    expectedForceChargeStartMs: phx(10, 15, 12), expectedBuyKwh: 10, buyKwh: 20 };
  for (const lvl of [70, 60]) {
    const rf = refreshFromSized(r, { plan: { ...p, expectedWriteLevelPct: lvl } as never, windowPvP50Kwh: 27, windowLoadP50Kwh: 15 }, at);
    assert.equal(rf.disposition, 'capped', `level ${lvl}`);
    assert.equal(rf.reservePct, 30);
    assert.equal(rf.levelPct, 70);
    assert.equal(rf.expectedBuyKwh, null);
    assert.equal(rf.buyKwh, 47.8, 'the announced worst case: the re-plan\'s 20 kWh was sized on a 45% reserve');
    assert.equal(rf.neededReservePct, 45);
    const cols = middayShadowRefreshLedgerColumns(rf);
    assert.equal(cols.shadow_refresh_disposition, 'capped');
    assert.equal(cols.shadow_refreshed_reserve_pct, 30, 'the ledger never records a reserve that would not be written');
    assert.equal(cols.shadow_refreshed_expected_buy_kwh, null);
    assert.equal(cols.shadow_refreshed_buy_kwh, 47.8, 'nor a worst case sized on one');
    const f = middayChargeStateFields({ ...r, refresh: rf }, at + M);
    assert.equal(f.midday_charge_refresh, 'capped');
    assert.equal(f.midday_charge_reserve_hold_percent, 30);
    assert.equal(f.midday_charge_target_soc_percent, 70);
    assert.equal(f.midday_charge_buy_kwh, 47.8, 'the entity: the grid energy the plan that runs is sized on');
    const m = middayShadowRefreshPreview(r, rf)!;
    assert.equal(m.title, 'Charge plan updated: held at the announced ~70% today 10am–3pm');
    assert.match(m.body, /^The morning re-plan calls for a higher reserve \(45%\), but a refresh never raises what was announced: today 10am–3pm stays at ~70%, with the reserve held at 30% from the open\. Cancel/);
    assert.doesNotMatch(m.body, /kWh|45% from the open/);
    assert.match(middayShadowRefreshLogLine(r, rf), /refresh — capped: the refreshed reserve \(45%\) is above the announced 30%: held at it; level ~70%, reserve 30%, expected —/);
    // It round-trips through the file with the reserve the re-plan asked for.
    assert.equal(coerceMiddayShadowRecord(JSON.parse(JSON.stringify({ ...r, refresh: rf })))!.refresh!.neededReservePct, 45);
  }
});

test('★★ refreshLeg: an expected-kWh move above 25% either way pushes; 25% or less does not', () => {
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ expectedBuyKwh: 34 * 1.25 }) }).wouldPush, false);
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ expectedBuyKwh: 34 * 1.26 }) }).wouldPush, true);
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ expectedBuyKwh: 34 * 0.75 }) }).wouldPush, false);
  assert.equal(refreshLeg({ announced: ANN, refreshed: fresh({ expectedBuyKwh: 34 * 0.74 }) }).wouldPush, true);
});

function record(o: Partial<MiddayShadowRecord> = {}): MiddayShadowRecord {
  const leg = (role: 'backup' | 'cost', a: number, b: number) => ({
    role, kind: role === 'cost' ? 'super_off_peak' as const : 'overnight' as const, windowStartMs: a, windowEndMs: b,
    basisComplete: true, chargeTonight: true, reservePct: 50, reserveBasis: role === 'cost' ? 'resilience' as const : null,
    levelPct: role === 'cost' ? 89.5 : 50, costCeilingSocPct: role === 'cost' ? 89.5 : null,
    buyKwh: 47.8, expectedBuyKwh: 34, expectedStartSocPct: 48, cushionTroughSocPct: 20, cushionLineSocPct: 31.13,
    wouldArm: true, disposition: 'would arm', windowPvP50Kwh: 27.1, windowLoadP50Kwh: 14.9,
  });
  return {
    version: 1, day: DAY, computedAtMs: NOW, why: 'midday', mode: 'supervised',
    backup: leg('backup', phx(10, 14, 23), phx(10, 15, 5)), cost: leg('cost', phx(10, 15, 10), phx(10, 15, 15)),
    refresh: null, note: null, ...o,
  };
}

test('★★★ the refresh runs once, from 30 to 5 minutes before the open; then the evening plan stands', () => {
  const r = record();
  const open = phx(10, 15, 10);
  assert.equal(REFRESH_LEAD_MS, 30 * M);
  assert.equal(REFRESH_DEADLINE_MS, 5 * M);
  assert.equal(shadowRefreshDue(r, open - 31 * M), null);
  assert.equal(shadowRefreshDue(r, open - 30 * M), 'run');
  assert.equal(shadowRefreshDue(r, open - 5 * M - 1), 'run');
  assert.equal(shadowRefreshDue(r, open - 5 * M), 'stand');
  assert.equal(shadowRefreshDue(r, open + 4 * H), 'stand');
  assert.equal(shadowRefreshDue(r, phx(10, 15, 15)), null, 'the window closed');
  assert.equal(shadowRefreshDue({ ...r, refresh: standingRefresh(r, open - 5 * M) }, open - 20 * M), null, 'once');
  assert.equal(shadowRefreshDue({ ...r, cost: { ...r.cost!, chargeTonight: false } }, open - 20 * M), null, 'a hold has nothing to refresh');
  assert.equal(shadowRefreshDue(null, open - 20 * M), null);
  const st = standingRefresh(r, open - 5 * M);
  assert.equal(st.disposition, 'stood');
  assert.equal(st.levelPct, 89.5);
  assert.equal(st.wouldPush, false);
  // The refresh's sizing: the evening's leg, the backup's (closed) hold.
  const sz = refreshSizing(MODEL, r, CFG, [100])!;
  assert.deepEqual(sz.spec.window, { startMs: open, endMs: phx(10, 15, 15) });
  assert.deepEqual(sz.spec.backupHold, { pct: 50, untilMs: phx(10, 15, 5) });
  assert.equal(refreshSizing(MODEL, { ...r, cost: null }, CFG, []), null);
  // No plan from the planner: the evening plan stands.
  assert.equal(refreshFromSized(r, null, open - 20 * M).disposition, 'stood');
});

/* ══ the surfaces ═══════════════════════════════════════════════════════════ */

test('★★★ the mid-day entities: never recommended; the refreshed figures once refreshed; null outside the record\'s life', () => {
  const r = record();
  const f = middayChargeStateFields(r, NOW + H);
  assert.deepEqual(f, {
    midday_charge_basis: 'shadow',
    midday_charge_recommended: false,
    midday_charge_target_soc_percent: 89.5,
    midday_charge_reserve_hold_percent: 50,
    midday_charge_expected_buy_kwh: 34,
    midday_charge_buy_kwh: 47.8,
    midday_charge_window_start_at: new Date(phx(10, 15, 10)).toISOString(),
    midday_charge_window_end_at: new Date(phx(10, 15, 15)).toISOString(),
    midday_charge_refresh: 'pending',
  });
  const lowered = { ...r, refresh: { atMs: phx(10, 15, 9, 31), disposition: 'lowered' as const, levelPct: 80, reservePct: 50, buyKwh: 40, expectedBuyKwh: 22, wouldPush: true, reason: '' } };
  assert.equal(middayChargeStateFields(lowered, phx(10, 15, 9, 40)).midday_charge_target_soc_percent, 80);
  assert.equal(middayChargeStateFields(lowered, phx(10, 15, 9, 40)).midday_charge_expected_buy_kwh, 22);
  assert.equal(middayChargeStateFields(lowered, phx(10, 15, 9, 40)).midday_charge_refresh, 'lowered');
  const cancelled = { ...r, refresh: { ...lowered.refresh, disposition: 'cancelled' as const } };
  assert.equal(middayChargeStateFields(cancelled, phx(10, 15, 9, 40)).midday_charge_target_soc_percent, null);
  const stood = { ...r, refresh: standingRefresh(r, phx(10, 15, 9, 55)) };
  assert.equal(middayChargeStateFields(stood, phx(10, 15, 9, 56)).midday_charge_target_soc_percent, 89.5);
  // Stale, closed, or no mid-day leg: every figure null, and still never recommended.
  for (const [rec, t] of [[r, phx(10, 15, 15)], [r, NOW + MIDDAY_SHADOW_FRESH_MS], [{ ...r, cost: null }, NOW + H], [null, NOW]] as const) {
    const g = middayChargeStateFields(rec, t);
    assert.equal(g.midday_charge_recommended, false);
    assert.equal(g.midday_charge_target_soc_percent, null);
    assert.equal(g.midday_charge_window_start_at, null);
    assert.equal(g.midday_charge_basis, 'shadow', 'with no current record: a shadow computation');
    assert.equal(shadowServed(rec, t), false);
  }
  // ★ v1.228.0 — a live record recommends while its charge is still to run or running, by the actuator's own record: after a grid loss, a start that
  // never went or a reserve someone else set, it stayed on until three.
  const live = { ...r, live: true as const };
  const g = (stands: boolean) => middayChargeStateFields(live, NOW + H, stands);
  assert.deepEqual([g(true).midday_charge_recommended, g(true).midday_charge_target_soc_percent, g(true).midday_charge_expected_buy_kwh], [true, 89.5, 34]);
  assert.deepEqual([g(false).midday_charge_recommended, g(false).midday_charge_target_soc_percent, g(false).midday_charge_expected_buy_kwh, g(false).midday_charge_basis], [false, null, null, 'live']);
  // The builders ask the record index.ts names, for the evening the charge was planned on.
  const asked: string[] = [];
  setMiddayLegSource((day) => { asked.push(day); return false; });
  assert.equal(middayChargeStateFields(live, NOW + H).midday_charge_recommended, false);
  setMiddayLegSource(() => true);
  assert.equal(middayChargeStateFields(live, NOW + H).midday_charge_recommended, true);
  assert.deepEqual(asked, [live.day]);
  // Even a "would arm" mid-day leg in a write mode is not a recommendation.
  assert.equal(middayChargeStateFields(record({ mode: 'auto' }), NOW + H).midday_charge_recommended, false);
});

test('★★★ the ledger: the shadow fills only shadow_* columns; the refresh its own', () => {
  const cols = middayShadowLedgerColumns(record());
  assert.ok(Object.keys(cols).length >= 20);
  for (const k of Object.keys(cols)) assert.match(k, /^shadow_/, `${k} is a shadow column`);
  assert.equal(cols.shadow_cycle_why, 'midday');
  assert.equal(cols.shadow_backup_arms, 1);
  assert.equal(cols.shadow_cost_window_start_ms, phx(10, 15, 10));
  assert.equal(cols.shadow_cost_reserve_basis, 'resilience');
  assert.equal(cols.shadow_window_pv_p50_kwh, 27.1);
  assert.equal(cols.shadow_arm_disposition, 'backup: would arm; cost: would arm');
  const none = middayShadowLedgerColumns(record({ why: 'no-run-in-scan', backup: null, cost: null }));
  assert.equal(none.shadow_cycle_why, 'no-run-in-scan');
  assert.equal(none.shadow_cost_window_start_ms, null);
  const rc = middayShadowRefreshLedgerColumns(standingRefresh(record(), phx(10, 15, 9, 55)));
  for (const k of Object.keys(rc)) assert.match(k, /^shadow_refresh/, k);
  assert.equal(rc.shadow_refresh_disposition, 'stood');
});

test('★★ every log line carries the shadow tag and says nothing was written', () => {
  const r = record();
  assert.equal(MIDDAY_SHADOW_LOG_TAG, 'night-charge[midday-shadow]:');
  const lines = middayShadowLogLines(r);
  assert.equal(lines.length, 2);
  for (const l of lines) assert.ok(l.startsWith(`${MIDDAY_SHADOW_LOG_TAG} ${DAY} `), l);
  assert.match(lines[1], /Shadow only: nothing is armed, written or announced for it\.$/);
  assert.match(lines[0], /^night-charge\[midday-shadow\]: 2026-10-14 backup .* — would arm: .*Shadow only: nothing is armed, written or announced for it\.$/, 'the backup\'s "would arm" says so too');
  assert.equal(MIDDAY_CHARGE_BASIS, 'shadow');
  assert.match(lines[0], /worst-case sizing 47\.8 kWh/, 'the worst case is labelled as the sizing basis');
  const rl = middayShadowRefreshLogLine(r, standingRefresh(r, phx(10, 15, 9, 55)));
  assert.ok(rl.startsWith(MIDDAY_SHADOW_LOG_TAG));
  assert.match(rl, /Shadow only: nothing is written or pushed\.$/);
});

test('★★ the file round-trips; anything malformed is no record', () => {
  const r = { ...record(), refresh: standingRefresh(record(), phx(10, 15, 9, 55)) };
  assert.deepEqual(coerceMiddayShadowRecord(JSON.parse(JSON.stringify(r))), r);
  assert.equal(coerceMiddayShadowRecord(null), null);
  assert.equal(coerceMiddayShadowRecord({ ...r, version: 2 }), null);
  assert.equal(coerceMiddayShadowRecord({ ...r, day: '10/14' }), null);
  assert.equal(coerceMiddayShadowRecord({ ...r, why: 'because' }), null);
  assert.equal(coerceMiddayShadowRecord({ ...r, cost: { ...r.cost, windowEndMs: 0 } })!.cost, null);
  assert.equal(coerceMiddayShadowRecord({ ...r, mode: 'write-everything' })!.mode, 'advisory', 'an unknown mode reads as advisory');
});

test('★★ windowP50Kwh: the window\'s P50 PV and median load; null unless every hour is covered', () => {
  const hours = band(NOW);
  const w = { startMs: phx(10, 15, 10), endMs: phx(10, 15, 15) };
  const r = windowP50Kwh(hours, w);
  const pv = [10, 11, 12, 13, 14].reduce((a, h) => a + pvW(h) / 1000, 0);
  const load = [10, 11, 12, 13, 14].reduce((a, h) => a + loadW(h) / 1000, 0);
  assert.equal(r.windowPvP50Kwh, Math.round(pv * 100) / 100);
  assert.equal(r.windowLoadP50Kwh, Math.round(load * 100) / 100);
  assert.deepEqual(windowP50Kwh(hours.filter((h) => h.ts !== phx(10, 15, 12)), w), { windowPvP50Kwh: null, windowLoadP50Kwh: null });
});

test('★★ backupLegSizing / costLegSizing: option A for the backup, 23:00 and the on-peak for the cost leg', () => {
  const b = backupLegSizing(MODEL, { role: 'backup', kind: 'overnight', startMs: phx(10, 14, 23), endMs: phx(10, 15, 5) });
  assert.equal(b.spec.role, 'backup');
  assert.equal(b.nextRechargeMs, nextChargeableOpenMs(MODEL, phx(10, 15, 6), OVERNIGHT_CYCLE));
  assert.equal(b.nextRechargeMs, phx(10, 15, 23));
  // Sunday's backup (Monday 00:00–05:00) walks to Monday 23:00.
  const sun = backupLegSizing(MODEL, { role: 'backup', kind: 'overnight', startMs: phx(10, 19, 0), endMs: phx(10, 19, 5) });
  assert.equal(sun.nextRechargeMs, phx(10, 19, 23));
  const c = costLegSizing(MODEL, { role: 'cost', kind: 'super_off_peak', startMs: phx(10, 15, 10), endMs: phx(10, 15, 15) }, CFG, { chgMaxSocPcts: [80, 80], backupHold: null });
  assert.equal(c.spec.curtailFromPct, 70);
  assert.equal(c.nextRechargeMs, phx(10, 15, 23));
  assert.equal(c.surplusEndMs, phx(10, 15, 16));
  assert.equal(c.spec.packAcceptKw, null, 'the default acceptance until it is measured');
});

/* ══ the wiring (index.ts is not importable: its source is checked) ═══════════════════════ */

const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const INDEX = src('../src/index.ts');
const SHADOW = src('../src/middayShadow.ts');

test('★★★ middayShadow.ts has no device, push, speech or persistence path', () => {
  const imports = [...SHADOW.matchAll(/^import [^;]+ from '([^']+)';$/gm)].map((m) => m[1]);
  // R5 — and the words (chargeAnnounce.ts, chargeText.ts: pure builders, checked below) and the
  // NotifyMessage type.
  // v1.194.0 — and the charge leg (physics/chargeLeg.ts: one pure function, imports nothing).
  assert.deepEqual(imports.sort(), [
    './chargeAnnounce.js', './chargeTaper.js', './chargeText.js', './chargeWindows.js', './nightChargeActuator.js',
    './nightChargeAdvisor.js', './notify.js', './panelPvSelection.js', './physics/chargeLeg.js', './recorder.js', './tariff.js',
  ].sort());
  assert.match(SHADOW, /^import \{ chargeLegStep \} from '\.\/physics\/chargeLeg\.js';$/m);
  assert.doesNotMatch(src('../src/physics/chargeLeg.ts'), /^import /m, 'the charge leg imports nothing');
  // Only types and pure helpers from the actuator, the recorder and notify.
  // v1.205.1 — RESERVE_WRITE_MAX_PCT no longer: the backup leg's log names its line by lineOverReserveText (through chargeText.ts).
  assert.match(SHADOW, /^import \{ APPLY_LEAD_MS, clampReserveTarget, MAX_SPOKEN_ADVISORY_CHARS, revertDueMs, type NightChargeMode \} from '\.\/nightChargeActuator\.js';$/m);
  assert.match(SHADOW, /^import type \{ NightLedgerRow \} from '\.\/recorder\.js';$/m);
  assert.match(SHADOW, /^import type \{ NotifyMessage \} from '\.\/notify\.js';$/m);
  assert.match(SHADOW, /^import type \{ PvBasisLatch \} from '\.\/panelPvSelection\.js';$/m); // v1.228.0
  assert.match(SHADOW, /^import \{ eveningAnnouncement \} from '\.\/chargeAnnounce\.js';$/m);
  // The word builders send and speak nothing: they import notify.ts's builders, never its senders.
  for (const f of ['../src/chargeText.ts', '../src/chargeAnnounce.ts']) {
    const t = src(f);
    for (const banned of ['sendNotification', 'broadcast', '.announce(', 'writeFileSync', 'atomicWrite', 'setBackupReserveSoc', 'commands']) {
      assert.ok(!t.includes(banned), `${banned} in ${f}`);
    }
  }
  for (const banned of ['commands', 'sendNotification', 'broadcast', 'announce(', 'writeFileSync', 'atomicWrite', 'persist']) {
    assert.ok(!SHADOW.includes(banned) || banned === 'persist' && !/\bpersist[A-Z(]/.test(SHADOW), `${banned} in middayShadow.ts`);
  }
});

/** The shadow block of index.ts: from its banner to the next function the file had before it. */
function shadowBlock(): string {
  const a = INDEX.indexOf('R4 (v1.189.0) — THE WINTER MID-DAY CYCLE IN SHADOW');
  const b = INDEX.indexOf(' * v1.39.0 one-time-per-boot, idempotent repair', a);
  assert.ok(a > 0 && b > a, 'the shadow block is found');
  return INDEX.slice(a, b);
}

test('★★★ index.ts: the shadow block writes nothing — no panel writer, no cycle persist, no push, no speech, no plan holder', () => {
  const blk = shadowBlock();
  for (const banned of [
    'setBackupReserveSoc', 'setChannelForceCharge', 'setForceChargeCeiling', 'persistCycle(', 'persistNightActuation(',
    'persistTrailing(', 'sendNotification(', 'broadcast.', 'announce(', 'setLatestNightChargePlan(', 'recordNightPlan(',
    'writeNightChargeLatch(', 'NIGHT_CHARGE_PLANSNAP_PATH', 'NIGHT_CHARGE_ACTUATION_PATH', 'stampLegOutcome(',
  ]) {
    assert.ok(!blk.includes(banned), `${banned} in the shadow block`);
  }
  // The arm probe drops armCycle's cycle: only the verdict leaves.
  assert.match(blk, /const verdict = armCycle\(nightCycleView\(\), day, cands\.map/);
  assert.match(blk, /return \{ armed: verdict\.legs\.map\(\(l\) => l\.leg\), refused: verdict\.refused \};/);
  assert.equal(blk.split('verdict.cycle').length - 1, 0);
  // Its own file, its own holder; a ledger stamp only onto a row the evening job recorded.
  assert.match(blk, /atomicWriteFileSync\(NIGHT_CHARGE_MIDDAY_SHADOW_PATH, JSON\.stringify\(r\)\);/);
  assert.match(blk, /if \(!recorder\.readNightLedger\(3\)\.some\(\(r\) => r\.plan_date === day\)\) \{/);
  assert.match(blk, /recorder\.recordNightOutcome\(day, cols\);/);
  // The evening runs only once the live job latched today, inside its window.
  assert.match(blk, /if \(readNightChargeLatch\(\)\.lastNotifyDay === today && cur\?\.day !== today && nowMin >= fireMin && nowMin < sched\.eveningCutoffMin\) \{/);
  // The refresh needs a fresh panel, is re-read after the await, and is persisted before it is logged.
  assert.match(blk, /const sized = await sizeShadowLeg\(sizing, false\);/);
  // A night the live overnight leg wrote is not re-sized (liveOvernightWrote), before any sizing. v1.205.1 — nor a cycle the evening
  // would not arm (shadowRefreshDue 'notArmed'), first, whatever the live leg did.
  assert.match(blk, /let refresh = due === 'notArmed' \? notArmedRefresh\(cur, nowMs\)\n\s+: liveOvernightWrote\(cur, nightActuationMem\) \? notComparableRefresh\(nowMs\)\n\s+: due === 'stand' \? standingRefresh\(cur, nowMs\) : null;/);
  assert.match(blk, /if \(live == null \|\| live\.day !== cur\.day \|\| live\.computedAtMs !== cur\.computedAtMs \|\| live\.refresh != null\) return;/);
  assert.ok(blk.indexOf('persistMiddayShadow(next);') < blk.indexOf('app.log.info(middayShadowRefreshLogLine(next, refresh));'));
  // The tick is registered beside the actuator tick, on its own single-flight.
  assert.match(INDEX, /const nightMiddayShadowTick = setInterval\(\(\) => \{ void runMiddayShadowTick\(\); \}, 60 \* 1000\);/);
  assert.match(blk, /if \(middayShadowInFlight\) return;\n\s+middayShadowInFlight = true;/);
});

test('★★★ index.ts: a shadow leg is returned only — no plan holder, no snapshot, no calibration log', () => {
  const fn = INDEX.slice(INDEX.indexOf('async function recomputeNightChargePlan('), INDEX.indexOf('function armedExpectedBuyKwh('));
  assert.match(fn, /\n\s+const shadowLeg = opts\.shadowLeg \?\? null;\n/);
  assert.match(fn, /const legRole: ChargeLegRole = shadowLeg\?\.spec\.role \?\? opts\.role \?\? 'cost';/);
  assert.match(fn, /\n\s+if \(!shadowLeg\) setLatestNightChargePlan\(lineClosed != null \|\| lineNoReOn != null \|\| lineRunOn != null \? computeNightChargePlan\(\{ \.\.\.inputs, armedLineStartClosed: lineClosed, armedLineNoReOn: lineNoReOn, armedLineRunOnStartMs: lineRunOn \}\) : plan\);\n/);
  assert.equal(fn.split('setLatestNightChargePlan(').length - 1, 1);
  assert.match(fn, /if \(!shadowLeg && plan\.window && nowMs < plan\.window\.startMs\) \{\n\s+try \{\n\s+atomicWriteFileSync\(NIGHT_CHARGE_PLANSNAP_PATH/);
  assert.match(fn, /if \(!shadowLeg && buyDebiasCal\.basis === 'measured'/);
  assert.match(fn, /const buyDebiasUnmeasured = shadowLeg \? null : buyDebiasUnmeasuredLogLine\(buyDebiasCal\);/);
  assert.match(fn, /if \(!shadowLeg && loadBandCal\.basis === 'measured'/);
  assert.match(fn, /if \(costLoadBuilt && !shadowLeg\) \{/);
  // The live snapshot is keyed by the plan date that owns the cycle (an overnight plan: this evening).
  assert.match(fn, /day: planDateOwningCycle\(\{\n\s+nowMs, firstLegStartMs: plan\.window\.startMs, timezone: siteTimeZone\(\),\n\s+notifyMinuteOfDay: nightSched\.notify\.fireMin,\n\s+\}\),/);
  // The evening job runs no shadow, and arms the overnight leg unless the daytime evening handed it its charge (v1.228.0).
  const job = INDEX.slice(INDEX.indexOf('async function runNightChargeEveningJobInner('), INDEX.indexOf('R4 (v1.189.0) — THE WINTER MID-DAY CYCLE IN SHADOW'));
  assert.equal(job.split('runMiddayShadow').length - 1, 0, 'the evening job does not run the shadow');
  assert.match(job, /const arm = armCycle\(nightCycleView\(\), today, \[\{\n\s+role: 'cost', kind: mdArm\?\.kind \?\? 'overnight', plan,/);
  assert.equal(job.split('shadowLeg').length - 1, 0);
});

test('★★★ the entities: the night ones keep the live plan; the mid-day ones the record, recommended only for a leg the evening armed', () => {
  const md = src('../src/mqttDiscovery.ts');
  for (const s of [md, INDEX]) {
    assert.ok(s.includes('...nightChargeStateFields(getLatestNightChargePlan()),'));
    assert.ok(s.includes('...nightChargeRoleFields(getLatestNightChargePlan()),'));
    assert.ok(s.includes('...middayChargeStateFields(getMiddayShadow()),'));
  }
  // The recommended field is the constant false with no current record, and else a live leg's alone (v1.228.0; middayEvening.test.ts M1).
  const fn = SHADOW.slice(SHADOW.indexOf('export function middayChargeStateFields('), SHADOW.indexOf('export function middayShadowLedgerColumns('));
  assert.equal(fn.split('midday_charge_recommended: false,').length - 1, 1);
  assert.equal(fn.split('midday_charge_recommended: live && charges && !cancelled,').length - 1, 1);
  assert.equal(fn.split('midday_charge_recommended:').length - 1, 3, 'declared once, set twice');
  // The status serves the record only while it is current.
  assert.match(INDEX, /middayShadow: shadowServed\(getMiddayShadow\(\), Date\.now\(\)\) \? getMiddayShadow\(\) : null,/);
});

test('★★ nightChargeRoleFields: cost on a fresh plan with a window; null otherwise', () => {
  const p = livePlan();
  assert.deepEqual(nightChargeRoleFields(p, NOW), { night_charge_role: 'cost' });
  assert.deepEqual(nightChargeRoleFields(p, NOW, 'backup'), { night_charge_role: 'backup' });
  assert.deepEqual(nightChargeRoleFields(null, NOW), { night_charge_role: null });
  assert.deepEqual(nightChargeRoleFields({ ...p, window: null }, NOW), { night_charge_role: null });
  assert.deepEqual(nightChargeRoleFields(p, NOW + 13 * H), { night_charge_role: null }, 'stale after 12 h');
  assert.deepEqual(nightChargeRoleFields({ ...p, basisComplete: false }, NOW), { night_charge_role: null });
  assert.ok(APPLY_LATE_MS > 0);
});

/* ══ v1.205.1 — the morning refresh of a cycle the evening would not arm ═══════════════════════════════════ */

const WHY_REFUSED = "a prior night's reserve write is unresolved";
/** The evening's record of a cycle the arm probe would not arm: its cost leg charges, in a write mode, and "would not arm — <why>". */
const refusedRecord = (o: Partial<MiddayShadowRecord> = {}): MiddayShadowRecord => {
  const r = record(o);
  return { ...r, cost: { ...r.cost!, wouldArm: false, disposition: `would not arm — ${WHY_REFUSED}` } };
};
/** (round 3, F3) The reason says why there was nothing to refresh, and no more: never that the evening's figures stand, of a cycle the
 *  add-on will not charge. */
const NOT_ARMED_REASON = `the evening cycle would not arm (${WHY_REFUSED}), so there was nothing to refresh`;
/** (round 4, TM-1..TM-3) A re-sized refresh of each disposition refreshLeg gives, as the record holds it, at 09:31: their log lines and
 *  the card's rows keep their figures, word for word as v1.205.0 and 4f5fcdb8 render them. Only 'not-armed' drops them. */
const RESIZED: Record<'lowered' | 'unchanged' | 'capped' | 'cancelled', ShadowRefresh> = {
  lowered: { atMs: phx(10, 15, 9, 31), disposition: 'lowered', levelPct: 80, reservePct: 50, buyKwh: 20, expectedBuyKwh: 12, wouldPush: true, reason: 'lowered to ~80% (announced 89.5%)' },
  unchanged: { atMs: phx(10, 15, 9, 31), disposition: 'unchanged', levelPct: 89.5, reservePct: 50, buyKwh: 47.8, expectedBuyKwh: 30, wouldPush: false, reason: 'the evening plan holds as announced' },
  capped: { atMs: phx(10, 15, 9, 31), disposition: 'capped', levelPct: 89.5, reservePct: 50, buyKwh: 47.8, expectedBuyKwh: null, wouldPush: true, reason: 'the refreshed need (95%) is above the announced 89.5%: held at it' },
  cancelled: { atMs: phx(10, 15, 9, 31), disposition: 'cancelled', levelPct: null, reservePct: null, buyKwh: 0, expectedBuyKwh: 0, wouldPush: true, reason: 'the refreshed plan holds: no charge is needed' },
};
/** v1.205.0's shadowRefreshDue, for the armed records it must still answer exactly. */
const dueBefore = (rec: MiddayShadowRecord | null, nowMs: number): 'run' | 'stand' | null => {
  const c = rec?.cost;
  if (rec == null || c == null || rec.refresh != null || !c.basisComplete || !c.chargeTonight) return null;
  if (nowMs >= c.windowEndMs) return null;
  if (nowMs >= c.windowStartMs - REFRESH_DEADLINE_MS) return 'stand';
  return nowMs >= c.windowStartMs - REFRESH_LEAD_MS ? 'run' : null;
};

test('★★★ RF-1 a refused cycle (the probe would not arm its cost leg, in a write mode) is never re-sized: from 30 minutes before the open to the close the refresh is due as "notArmed", never "run" or "stand"; an armed or advisory cycle is due exactly as before', () => {
  const open = phx(10, 15, 10);
  const close = phx(10, 15, 15);
  for (const mode of ['supervised', 'auto'] as const) {
    const r = refusedRecord({ mode });
    assert.equal(shadowCycleRefusal(r), WHY_REFUSED, mode);
    assert.equal(shadowRefreshDue(r, open - 31 * M), null, mode);
    for (const t of [open - 30 * M, open - 20 * M, open - 5 * M - 1, open - 5 * M, open, open + 4 * H, close - 1]) {
      assert.equal(shadowRefreshDue(r, t), 'notArmed', `${mode} ${new Date(t).toISOString()}`);
    }
    assert.equal(shadowRefreshDue(r, close), null, `${mode}: the window closed`);
    assert.equal(shadowRefreshDue({ ...r, refresh: notArmedRefresh(r, open - 30 * M) }, open - 20 * M), null, `${mode}: once`);
    // A hold, or an incomplete basis: nothing to refresh, as before.
    assert.equal(shadowRefreshDue({ ...r, cost: { ...r.cost!, chargeTonight: false } }, open - 20 * M), null);
    assert.equal(shadowRefreshDue({ ...r, cost: { ...r.cost!, basisComplete: false } }, open - 20 * M), null);
  }
  // Not refused: an armed cycle in either write mode, an advisory one (it arms nothing, and is not refused: its 21:30 words are
  // "recommended"), a record with no refresh and one with — due exactly as v1.205.0 did, minute by minute.
  const armed = [record(), record({ mode: 'auto' }), record({ mode: 'advisory', cost: { ...record().cost!, wouldArm: false, disposition: 'not armed — the night-charge mode is advisory' } }),
    { ...record(), refresh: standingRefresh(record(), open - 5 * M) }, record({ cost: { ...record().cost!, chargeTonight: false } })];
  for (const r of armed) {
    assert.equal(shadowCycleRefusal(r), null);
    for (let t = open - 40 * M; t <= close + 10 * M; t += M) assert.equal(shadowRefreshDue(r, t), dueBefore(r, t), `${r.mode} ${new Date(t).toISOString()}`);
  }
  assert.equal(shadowCycleRefusal({ ...record(), cost: null }), null);
});

test('★★★ RF-2 the refused cycle\'s refresh is recorded, not silent: disposition "not-armed", no push — the ledger and the entities keep the evening\'s figures, the log line states none and no word says they stand (every other disposition\'s log line as before); never "a live refresh would push this" nor "Lowered to"', async () => {
  const r = refusedRecord();
  const at = phx(10, 15, 9, 30);
  const na = notArmedRefresh(r, at);
  assert.deepEqual(na, {
    atMs: at, disposition: 'not-armed', levelPct: 89.5, reservePct: 50, buyKwh: 47.8, expectedBuyKwh: 34, wouldPush: false, reason: NOT_ARMED_REASON,
  });
  assert.equal(refreshResized(na), false);
  const rec = { ...r, refresh: na };
  // The ledger columns.
  assert.deepEqual(middayShadowRefreshLedgerColumns(na), {
    shadow_refresh_weather_age_s: null, shadow_refreshed_at_ms: at, shadow_refresh_disposition: 'not-armed',
    shadow_refreshed_level_pct: 89.5, shadow_refreshed_reserve_pct: 50, shadow_refreshed_buy_kwh: 47.8, shadow_refreshed_expected_buy_kwh: 34,
  });
  // The entities: the evening's figures, and what the refresh was.
  const f = middayChargeStateFields(rec, at + M);
  assert.deepEqual([f.midday_charge_refresh, f.midday_charge_target_soc_percent, f.midday_charge_expected_buy_kwh, f.midday_charge_recommended], ['not-armed', 89.5, 34, false]);
  // (review, T6) Before the refresh is recorded the entity agrees with the card's "none": a refused cycle reads 'not-armed' from the
  // evening (22:00, 09:00, 09:29), in either write mode, with the evening's figures — never 'pending' for a re-check that is not
  // made. An armed or advisory cycle still reads 'pending' until its refresh.
  for (const mode of ['supervised', 'auto'] as const) {
    for (const t of [phx(10, 14, 22), phx(10, 15, 9), at - M]) {
      const g = middayChargeStateFields(refusedRecord({ mode }), t);
      assert.deepEqual([g.midday_charge_refresh, g.midday_charge_target_soc_percent, g.midday_charge_reserve_hold_percent, g.midday_charge_expected_buy_kwh],
        ['not-armed', 89.5, 50, 34], `${mode} ${new Date(t).toISOString()}`);
    }
  }
  const advisoryRec = record({ mode: 'advisory', cost: { ...record().cost!, wouldArm: false, disposition: 'not armed — the night-charge mode is advisory' } });
  for (const armedRec of [record(), record({ mode: 'auto' }), advisoryRec]) {
    assert.equal(middayChargeStateFields(armedRec, phx(10, 14, 22)).midday_charge_refresh, 'pending', armedRec.mode);
  }
  // A hold (nothing charges): no refresh to name, refused or not.
  assert.equal(middayChargeStateFields({ ...r, cost: { ...r.cost!, chargeTonight: false } }, phx(10, 14, 22)).midday_charge_refresh, null);
  // The log line, word for word; no preview push. (round 3, F3) No figures: the record keeps the unarmed evening plan's (the ledger and
  // the entity above, labelled by the disposition), but "level ~89.5%, reserve 50%, expected 34 kWh" after the reason would read as a
  // charge that stands, for a cycle the add-on will not charge; the evening's own log line states them.
  assert.equal(middayShadowRefreshLogLine(rec, na), `${MIDDAY_SHADOW_LOG_TAG} ${DAY} refresh — not-armed: ${NOT_ARMED_REASON}. Shadow only: nothing is written or pushed.`);
  assert.equal(NOT_ARMED_REASON, "the evening cycle would not arm (a prior night's reserve write is unresolved), so there was nothing to refresh");
  for (const t of [na.reason, middayShadowRefreshLogLine(rec, na)]) assert.doesNotMatch(t, /stand|level ~|reserve \d|expected \d|89\.5|34 kWh/, t);
  // Every other disposition's log line keeps its figures, byte for byte as v1.205.0 renders it (4f5fcdb8): 'stood' the evening's,
  // 'not-comparable' none (dashes), a re-sized one its own.
  const st = standingRefresh(r, phx(10, 15, 9, 55));
  assert.equal(middayShadowRefreshLogLine({ ...r, refresh: st }, st), `${MIDDAY_SHADOW_LOG_TAG} ${DAY} refresh — stood: no refresh completed by 5 minutes before the window; `
    + 'the evening plan stands; level ~89.5%, reserve 50%, expected 34 kWh. Shadow only: nothing is written or pushed.');
  const ncr = notComparableRefresh(at);
  assert.equal(middayShadowRefreshLogLine({ ...r, refresh: ncr }, ncr), `${MIDDAY_SHADOW_LOG_TAG} ${DAY} refresh — not-comparable: ${NOT_COMPARABLE_REASON}; `
    + 'level ~—, reserve —, expected —. Shadow only: nothing is written or pushed.');
  // (round 4, TM-1) And every re-sized disposition, on an armed cycle's record: a lowered, an unchanged, a capped and a cancelled refresh
  // keep their figures after the reason, word for word as v1.205.0 and 4f5fcdb8 render them.
  const armed = record();
  const line = (x: ShadowRefresh): string => middayShadowRefreshLogLine({ ...armed, refresh: x }, x);
  assert.equal(line(RESIZED.lowered), 'night-charge[midday-shadow]: 2026-10-14 refresh — lowered: lowered to ~80% (announced 89.5%); '
    + 'level ~80%, reserve 50%, expected 12 kWh; a live refresh would push this. Shadow only: nothing is written or pushed.');
  assert.equal(line(RESIZED.unchanged), 'night-charge[midday-shadow]: 2026-10-14 refresh — unchanged: the evening plan holds as announced; '
    + 'level ~89.5%, reserve 50%, expected 30 kWh. Shadow only: nothing is written or pushed.');
  assert.equal(line(RESIZED.capped), 'night-charge[midday-shadow]: 2026-10-14 refresh — capped: the refreshed need (95%) is above the announced 89.5%: '
    + 'held at it; level ~89.5%, reserve 50%, expected —; a live refresh would push this. Shadow only: nothing is written or pushed.');
  assert.equal(line(RESIZED.cancelled), 'night-charge[midday-shadow]: 2026-10-14 refresh — cancelled: the refreshed plan holds: no charge is needed; '
    + 'level ~—, reserve —, expected 0 kWh; a live refresh would push this. Shadow only: nothing is written or pushed.');
  // (round 4, TM-2) A refresh sized on aged weather states the figures, then the weather's age, then the push clause — never the age
  // before the figures.
  assert.equal(line({ ...RESIZED.lowered, weatherAgeS: 1500 }), 'night-charge[midday-shadow]: 2026-10-14 refresh — lowered: lowered to ~80% (announced 89.5%); '
    + 'level ~80%, reserve 50%, expected 12 kWh; sized on weather 25 min old; a live refresh would push this. Shadow only: nothing is written or pushed.');
  assert.equal(middayShadowRefreshPreview(rec, na), null);
  assert.equal(middayShadowRefreshPreviewLogLine(rec, na), null);
  // The defect it replaces: the same record re-sized on the 09:30 pool would say a live refresh pushes "Lowered to …" about a
  // cycle whose 21:30 words said the add-on will not charge tomorrow.
  const sz = refreshSizing(MODEL, r, CFG, [100])!;
  const resized = refreshFromSized(r, await engineSizer([], { nowMs: at, socNowPct: 60 })(sz), at);
  const wouldHave = [middayShadowRefreshLogLine({ ...r, refresh: resized }, resized), middayShadowRefreshPreviewLogLine({ ...r, refresh: resized }, resized) ?? ''].join(' ');
  assert.equal(resized.wouldPush, true, wouldHave);
  assert.match(wouldHave, /a live refresh would push this|Lowered to/);
  for (const t of [middayShadowRefreshLogLine(rec, na), middayShadowRefreshPreviewLogLine(rec, na) ?? '']) {
    assert.doesNotMatch(t, /would push|Lowered to|Cancel from the charge card/, t);
  }
});

test('★★★ RF-3 the record across a restart: a refused cycle\'s "not-armed" refresh reads back (and is not made again); a v1.205.0 record — legs with no cushionAskedLinePct, a refresh of every disposition it knew, or none — still coerces; an unknown disposition is no refresh', () => {
  const r = refusedRecord();
  const at = phx(10, 15, 9, 30);
  const withNa = { ...r, refresh: notArmedRefresh(r, at) };
  const back = coerceMiddayShadowRecord(JSON.parse(JSON.stringify(withNa)))!;
  assert.deepEqual(back, withNa);
  assert.equal(shadowRefreshDue(back, at + M), null, 'restored: not made again');
  // A v1.205.0 record: refused, before 09:30 (no refresh): restored, it is recorded "not-armed" at 09:30.
  const v1205 = JSON.parse(JSON.stringify(r));
  assert.equal('cushionAskedLinePct' in v1205.cost, false);
  const old = coerceMiddayShadowRecord(v1205)!;
  assert.deepEqual(old, r);
  assert.equal(shadowRefreshDue(old, at), 'notArmed');
  for (const d of ['unchanged', 'lowered', 'capped', 'cancelled', 'stood', 'not-comparable', 'not-armed'] as const) {
    const x = coerceMiddayShadowRecord(JSON.parse(JSON.stringify({ ...record(), refresh: { ...standingRefresh(record(), at), disposition: d } })))!;
    assert.equal(x.refresh?.disposition, d, d);
  }
  assert.equal(coerceMiddayShadowRecord(JSON.parse(JSON.stringify({ ...record(), refresh: { ...standingRefresh(record(), at), disposition: 'not-sure' } })))!.refresh, null);
});

test('★★ RF-4 the card\'s "Morning refresh" row: a refused cycle is not "due" a refresh, and once recorded reads "none" with the reason (never "not armed — … would not arm", never figures that stand); every other recorded refresh keeps its figures, and an armed or advisory cycle reads as before', () => {
  const hhmm = (ms: number): string => {
    const d = new Date(ms - 7 * H);
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  };
  const view = (rec: MiddayShadowRecord) => middayShadowView(JSON.parse(JSON.stringify(rec)), hhmm)!.lines;
  // (review, T3) In either write mode — the server's test (shadowCycleRefusal: not advisory), not supervised alone: an auto cycle the
  // evening would not arm reads "none" as its refresh is recorded 'not-armed', never "due".
  for (const mode of ['supervised', 'auto'] as const) {
    const r = refusedRecord({ mode });
    assert.equal(shadowRefreshDue(r, phx(10, 15, 9, 30)), 'notArmed', mode);
    assert.equal(view(r)[2], 'Morning refresh: none — the evening cycle would not arm, so there is nothing to refresh', mode);
    // (round 3, F3) Once recorded, "none" as before it — never "not armed — the evening cycle would not arm" twice over, nor the
    // evening's figures said to stand.
    const after = view({ ...r, refresh: notArmedRefresh(r, phx(10, 15, 9, 30)) })[2];
    assert.equal(after, `Morning refresh 09:30: none — the evening cycle would not arm (${WHY_REFUSED}), so there was nothing to refresh`, mode);
    assert.doesNotMatch(after, /not armed|stand|89\.5|34 kWh/, mode);
  }
  // (round 4, TM-3) Every other recorded refresh keeps the figures form, word for word as v1.205.0 and 4f5fcdb8 render it: a stood
  // refresh the evening's figures, an unchanged, a capped (no expected draw) and a lowered one their own. Only 'not-armed' reads "none".
  const armed = record();
  assert.equal(view({ ...armed, refresh: standingRefresh(armed, phx(10, 15, 9, 55)) })[2],
    'Morning refresh 09:55: stood, ~89.5%, ~34 kWh expected — no refresh completed by 5 minutes before the window; the evening plan stands');
  assert.equal(view({ ...armed, refresh: RESIZED.unchanged })[2], 'Morning refresh 09:31: unchanged, ~89.5%, ~30 kWh expected — the evening plan holds as announced');
  assert.equal(view({ ...armed, refresh: RESIZED.capped })[2], 'Morning refresh 09:31: capped, ~89.5% — the refreshed need (95%) is above the announced 89.5%: held at it');
  assert.equal(view({ ...armed, refresh: RESIZED.lowered })[2], 'Morning refresh 09:31: lowered, ~80%, ~12 kWh expected — lowered to ~80% (announced 89.5%)');
  const r = refusedRecord();
  assert.equal(view(record())[2], 'Morning refresh: due 30 minutes before 10:00');
  assert.equal(view(record({ mode: 'advisory', cost: { ...record().cost!, wouldArm: false, disposition: 'not armed — the night-charge mode is advisory' } }))[2],
    'Morning refresh: due 30 minutes before 10:00');
  // A status with no mode (a server before v1.205.1): as before.
  const noMode = JSON.parse(JSON.stringify(r));
  delete noMode.mode;
  assert.equal(middayShadowView(noMode, hhmm)!.lines[2], 'Morning refresh: due 30 minutes before 10:00');
});
