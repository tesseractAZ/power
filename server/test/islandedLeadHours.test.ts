/**
 * v1.212.1 — the islanded walks drain the rest of the hour in progress.
 *
 * The day-ahead forecast begins at the NEXT hour whenever it is built inside the hour in progress, and the planner's islanded
 * walks step whole horizon hours: a plan made at half past drained nothing for the half hour before its first horizon hour, so
 * it stated a pool about half an hour of worst-case load above the one an outage would leave. islandedLeadHours stands in for
 * every hour the horizon lacks before its first one. This file holds:
 *   H  the helper by hand (weights, presence, no sun, standby, the encoded walk hour, the committed EV);
 *   P  the plan on hand arithmetic (pool 100 kWh, 900 W, both efficiencies 0.9: 1 kWh an hour);
 *   Y  the fixture year, each case against the walk as it was ('legacy'), in both the lit and the dark shape;
 *   A  the same clock hour tomorrow as a floor under the stand-in load;
 *   L  the two ledger columns, on a real database, through the column-add pass;
 *   W  the wiring (source pins).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { NightChargeHour, NightChargeInputs, NightChargeInputDeps, NightChargePlan } from '../src/nightChargeAdvisor.js';

// Point the recorder at a throwaway DB BEFORE it (→ config.ts) is imported.
const tmp = mkdtempSync(join(tmpdir(), 'ef-nc-lead-'));
const DB = join(tmp, 'ecoflow.db');
process.env.DB_PATH = DB;
after(() => rmSync(tmp, { recursive: true, force: true }));

const { createRecorder } = await import('../src/recorder.js');
const { SnapshotStore } = await import('../src/snapshot.js');
const { computeNightChargePlan, buildNightChargeInputs, islandedLeadHours, leadStandInLedgerColumns } = await import('../src/nightChargeAdvisor.js');
const { legacyIdentityCases, planDigest } = await import('./fixtures/legacyIdentityFixtures.js');
const { darkDeps } = await import('./fixtures/cushionOnlyFigures.js');

const H = 3_600_000;
const MIN = 60_000;
const B = 1_800_000 * H; // an hour-aligned base
const near = (a: number, b: number, eps = 1e-9, m = ''): void => assert.ok(Math.abs(a - b) <= eps, `${m} ${a} vs ${b}`);
const hz = (startMs: number, n: number, pvW = 0, loadW = 900): NightChargeHour[] =>
  Array.from({ length: n }, (_, i) => ({ ts: startMs + i * H, pvP10W: pvW, loadP90W: loadW }));

/* ══ H — the helper ═══════════════════════════════════════════════════════ */

type LeadArgs = Parameters<typeof islandedLeadHours>[0];
const leadOf = (o: Partial<LeadArgs> = {}) => islandedLeadHours({
  horizon: hz(B + H, 24), nowMs: B + 30 * MIN, lead: undefined, evMarkMs: B + 3 * H, dischargeEff: 0.9, standbyW: 0, ...o,
});
/** The walks' whole-hour step on an hour, W (simulate(): P10 PV less the load at the discharge efficiency less the standby). */
const stepW = (h: NightChargeHour, eff: number, standbyW: number): number => h.pvP10W - h.loadP90W / eff - standbyW;

test('★★★ H1 the weight is the part of the hour in progress still ahead: 0.5 at half past, 59/60 at :01, 1/60 at :59, 1 on the hour', () => {
  const [half, ...rest] = leadOf();
  assert.equal(rest.length, 0);
  assert.deepEqual([half.ts, half.spanH, half.loadW, half.rateLoadW, half.evW], [B, 0.5, 900, 900, 0]);
  near(half.drainKw, 1, 1e-9, '900 W ÷ 0.9');
  // The encoded hour: a whole hour at 450 W drains 450 ÷ 0.9 = 500 Wh, the half hour's.
  assert.deepEqual([half.walk.ts, half.walk.pvP10W], [B, 0]);
  near(half.walk.loadP90W, 450);
  near(leadOf({ nowMs: B + MIN })[0].spanH, 59 / 60);
  near(leadOf({ nowMs: B + 59 * MIN })[0].spanH, 1 / 60);
  assert.equal(leadOf({ nowMs: B })[0].spanH, 1, 'on the hour, with the hour absent: the whole hour');
});

test('★★★ H2 presence is by epoch hour: a horizon that holds the hour in progress, aligned or not, is given nothing', () => {
  assert.deepEqual(leadOf({ horizon: hz(B, 24) }), []);
  assert.deepEqual(leadOf({ horizon: hz(B + 10 * MIN, 24) }), [], 'a first hour inside the hour in progress holds it');
  assert.deepEqual(leadOf({ horizon: hz(B - 5 * H, 3) }), [], 'no hour at or after the hour in progress');
  assert.deepEqual(leadOf({ horizon: [] }), []);
});

test('★★★ H3 every missing hour is stood in: the hour in progress by its remainder, each later one whole', () => {
  const two = leadOf({ horizon: hz(B + 2 * H, 24), nowMs: B + H - 100 });
  assert.deepEqual(two.map((l) => l.ts), [B, B + H]);
  near(two[0].spanH, 100 / H);
  assert.equal(two[1].spanH, 1);
  assert.equal(leadOf({ horizon: hz(B + 4 * H, 24) }).length, 4);
});

test('★★★ H4 the encoded hour steps the walk by exactly −weight × (load ÷ efficiency + standby), on either side of the standby', () => {
  let underStandby = 0;
  for (const eff of [0.9, 0.94]) for (const standbyW of [0, 270]) for (const loadW of [0, 30, 900, 4000]) for (const min of [1, 30, 58, 59.9]) {
    const [l] = leadOf({ horizon: hz(B + H, 24, 0, loadW), nowMs: B + min * MIN, dischargeEff: eff, standbyW });
    const want = -l.spanH * (loadW / eff + standbyW);
    near(stepW(l.walk, eff, standbyW), want, 1e-7, `eff ${eff} standby ${standbyW} load ${loadW} :${min}`);
    near(l.drainKw * 1000, loadW / eff + standbyW, 1e-7);
    assert.ok(l.walk.pvP10W >= 0 && l.walk.loadP90W >= 0 && (l.walk.pvP10W === 0 || l.walk.loadP90W === 0));
    // The step is a drain, never a charge: the walk applies the charge efficiency only to a positive step.
    assert.ok(stepW(l.walk, eff, standbyW) <= 1e-9);
    if (l.walk.pvP10W > 0) underStandby += 1;
  }
  assert.ok(underStandby > 0, 'the grid reaches the branch where the drain is under the standby');
  // By hand: 30 W beside a 270 W standby with 2 min left drains (30 ÷ 0.9 + 270) ÷ 30 = 10.11 Wh, under the 270 Wh a whole
  // hour's standby takes, so the hour is encoded as a 259.89 W PV figure and no load.
  const [tiny] = leadOf({ horizon: hz(B + H, 24, 0, 30), nowMs: B + 58 * MIN, standbyW: 270 });
  assert.equal(tiny.walk.loadP90W, 0);
  near(tiny.walk.pvP10W, 270 - (30 / 0.9 + 270) / 30, 1e-9);
});

test('★★★ H5 no sun is credited to a stood-in hour, whatever the first horizon hour carries', () => {
  const [l] = leadOf({ horizon: hz(B + H, 24, 5000, 900) });
  assert.equal(l.walk.pvP10W, 0);
  near(stepW(l.walk, 0.9, 0), -500);
});

test('★★★ H6 the committed EV is drained only where the placed block reaches past the walk\'s mark; a charge rate reads it either way', () => {
  const lead = (evBlockEndMs: number | null) => ({ hours: [{ ts: B, loadP90W: 1500, evP90W: 2000 }], evBlockEndMs });
  const figs = (o: Partial<LeadArgs>) => { const [l] = leadOf(o); return [l.loadW, l.evW, l.rateLoadW]; };
  assert.deepEqual(figs({ lead: lead(B + 5 * H) }), [3500, 2000, 3500], 'the block runs past the mark (B + 3 h)');
  assert.deepEqual(figs({ lead: lead(B + 3 * H) }), [1500, 0, 3500], 'the block ends at the mark: the horizon already drains it whole');
  assert.deepEqual(figs({ lead: lead(null) }), [1500, 0, 3500], 'no block placed');
  assert.deepEqual(figs({ lead: lead(B + 5 * H), evMarkMs: B + 9 * H }), [1500, 0, 3500], 'a later mark the block does not reach');
  // No figure for the hour: the first horizon hour's load as it is (hand-built inputs).
  assert.deepEqual(figs({ lead: { hours: [], evBlockEndMs: B + 5 * H } }), [900, 0, 900]);
  assert.deepEqual(figs({}), [900, 0, 900]);
});

/* ══ P — the plan, on hand arithmetic ═════════════════════════════════════ */

/** Pool 100 kWh at 30 %, 900 W and no sun for 24 h, both efficiencies 0.9 (1 kWh an hour off the pool), the line at 25 kWh,
 *  the window from B + 3 h to B + 9 h. */
const base = (o: Partial<NightChargeInputs> = {}): NightChargeInputs => ({
  nowMs: B, fullKwh: 100, socNowPct: 30, reserveFloorPct: 10, cushionPct: 15, socCoherent: true, legEff: 0.9, dischargeEff: 0.9,
  chargeCapKw: 100, gridInputCapKw: null, window: { startMs: B + 3 * H, endMs: B + 9 * H }, horizon: hz(B, 24),
  morningPvSurplusP90Kwh: null, confidenceTier: 'forecast', basisComplete: true, minBuyKwh: 1, ...o,
} as NightChargeInputs);
const both = (i: NightChargeInputs): [NightChargePlan, NightChargePlan] => [computeNightChargePlan(i), computeNightChargePlan(i, undefined, 'legacy')];

test('★★★ P1 the islanded start counts the remainder of the hour: 27.5 at half past where the walk from the next hour gave 28.0', () => {
  // 30 kWh, then 0.5 h + 2 h at 1 kWh an hour to the window open: 27.5. The walk from B + 1 h took the 2 h only.
  const [at30, was30] = both(base({ nowMs: B + 30 * MIN, horizon: hz(B + H, 24) }));
  assert.deepEqual([at30.projSocAtWindowStartPct, was30.projSocAtWindowStartPct], [27.5, 28]);
  assert.deepEqual(at30.islandedLead, { hours: 0.5, drainKwh: 0.5, loadKw: 0.9 });
  assert.equal('islandedLead' in was30, false);
  // The line binds (the trough is the last horizon hour): the need rises by the 0.5 kWh, the buy by 0.5 ÷ 0.9.
  assert.deepEqual([was30.requiredExtraKwh, at30.requiredExtraKwh], [18.79, 19.29]);
  assert.deepEqual([was30.buyKwh, at30.buyKwh], [20.88, 21.43]);
  // 59/60 h at :01 (27.02), 1/60 h at :59 (27.98), the whole hour on the hour.
  assert.equal(computeNightChargePlan(base({ nowMs: B + MIN, horizon: hz(B + H, 24) })).projSocAtWindowStartPct, 27);
  assert.equal(computeNightChargePlan(base({ nowMs: B + 59 * MIN, horizon: hz(B + H, 24) })).projSocAtWindowStartPct, 28);
  assert.equal(computeNightChargePlan(base({ nowMs: B, horizon: hz(B + H, 24) })).projSocAtWindowStartPct, 27);
});

test('★★★ P2 a horizon that holds the hour in progress: the plan is the one made before this change, with no marker', () => {
  for (const min of [0, 1, 30, 59]) for (const start of [B, B + 10 * MIN]) {
    const [now, was] = both(base({ nowMs: B + min * MIN, horizon: hz(start, 24) }));
    assert.deepEqual(now, was, `:${min}`);
    assert.equal('islandedLead' in now, false);
  }
  assert.equal(computeNightChargePlan(base({ nowMs: B + 30 * MIN })).projSocAtWindowStartPct, 27, 'the whole hour, as before');
});

test('★★★ P3 a forecast with a gap: both missing hours are drained, and the marker carries more than the hour in progress', () => {
  const [now, was] = both(base({ nowMs: B + H - 100, horizon: hz(B + 2 * H, 24) }));
  // B's last 100 ms, all of B + 1 h, then the horizon's B + 2 h: 30 − 2 = 28. The walk from B + 2 h took one hour: 29.
  assert.deepEqual([now.projSocAtWindowStartPct, was.projSocAtWindowStartPct], [28, 29]);
  assert.deepEqual(now.islandedLead, { hours: 1, drainKwh: 1, loadKw: 0.9 });
});

test('★★★ P4 inside the window the part-hour is drained where it does not charge, and charged for where it does', () => {
  // B + 3 h 30 min, the horizon from B + 4 h, 10 kW (9 kW into the pool). A lift L charges for L ÷ 9 h, which drain nothing:
  // 30 + L − (24.5 − L ÷ 9) = 25 gives L = 19.5 × 0.9 = 17.55. Without the half hour: 19 × 0.9 = 17.1.
  const [now, was] = both(base({ nowMs: B + 3.5 * H, horizon: hz(B + 4 * H, 24), chargeCapKw: 10 }));
  assert.deepEqual([was.requiredExtraKwh, now.requiredExtraKwh], [17.1, 17.55]);
  assert.deepEqual([was.buyKwh, now.buyKwh], [19, 19.5]);
});

test('★★★ P5 the last part-hour of a window can charge 9 kW × 0.5 h = 4.5 kWh and no more', () => {
  // B + 8 h 30 min, the horizon from the close (B + 9 h). The no-buy trough is soc − 24.5, so L = (49.5 − soc) × 0.9.
  const at = (socNowPct: number) => both(base({ nowMs: B + 8.5 * H, horizon: hz(B + 9 * H, 24), chargeCapKw: 10, socNowPct }));
  const [now48, was48] = at(48);
  assert.deepEqual([now48.requiredExtraKwh, now48.buyKwh, now48.chargeTonight, now48.cushionShortfall], [1.35, 1.5, true, false]);
  // The walk from the close had no hour to charge in: nothing bought, and the plan said its line was not met.
  assert.deepEqual([was48.buyKwh, was48.chargeTonight, was48.cushionShortfall], [0, false, true]);
  // 45 % needs 4.05 kWh (met); 44 % needs 4.95 kWh, more than the half hour delivers (not met, and said).
  assert.deepEqual([at(45)[0].requiredExtraKwh, at(45)[0].cushionShortfall], [4.05, false]);
  assert.equal(at(44)[0].cushionShortfall, true);
  // A forecast gap at the close as well (the horizon from B + 10 h): the hour after the close is drained whole, after the
  // window. 48 + L − (0.5 − L ÷ 9) − 1 − 24 = 25 gives L = 2.5 × 0.9 = 2.25; without that hour it was the 1.35 above.
  const gap = computeNightChargePlan(base({ nowMs: B + 8.5 * H, horizon: hz(B + 10 * H, 24), chargeCapKw: 10, socNowPct: 48 }));
  assert.deepEqual([gap.requiredExtraKwh, gap.islandedLead], [2.25, { hours: 1.5, drainKwh: 1.5, loadKw: 0.9 }]);
});

/* ══ Y — the fixture year against the walk as it was ══════════════════════ */

const inWindow = (i: NightChargeInputs): boolean => i.window != null && i.nowMs >= i.window.startMs && i.nowMs < i.window.endMs;

test('★★★ Y1 THE YEAR, lit and dark: no islanded figure rises, no buy or written level falls, no charge is lost; a line stops being short only inside its window', () => {
  const errs: string[] = [];
  const census = { lit: { cases: 0, stoodIn: 0, moved: 0, holdToCharge: 0, newShortfall: 0, shortfallCleared: 0 }, dark: { cases: 0, stoodIn: 0, moved: 0, holdToCharge: 0, newShortfall: 0, shortfallCleared: 0 } };
  for (const shape of ['lit', 'dark'] as const) for (const c of legacyIdentityCases()) {
    const deps = (shape === 'dark' ? darkDeps(c.deps as never, 'held') : c.deps) as NightChargeInputDeps;
    const i = buildNightChargeInputs(deps)!;
    const [now, was] = both(i);
    const n = census[shape];
    const tag = `${shape} ${c.label}`;
    n.cases += 1;
    if (now.islandedLead != null) n.stoodIn += 1;
    // No marker: nothing was stood in, and the plan is the one made before this change.
    else if (JSON.stringify(now) !== JSON.stringify(was)) errs.push(`${tag}: moved with no marker`);
    if (JSON.stringify(now) !== JSON.stringify(was)) n.moved += 1;
    if (now.chargeTonight && !was.chargeTonight) n.holdToCharge += 1;
    if (was.chargeTonight && !now.chargeTonight) errs.push(`${tag}: a charge lost`);
    if (now.projSocAtWindowStartPct != null && was.projSocAtWindowStartPct != null && now.projSocAtWindowStartPct > was.projSocAtWindowStartPct) errs.push(`${tag}: the islanded start rose`);
    if ((now.buyKwh ?? 0) < (was.buyKwh ?? 0) - 0.011) errs.push(`${tag}: the buy fell ${was.buyKwh} → ${now.buyKwh}`);
    // The level WRITTEN never falls. (targetSocPct is a projection, the islanded start and the buy: on a night whose buy the
    // cost ceiling caps it falls with the islanded start, as it should.)
    if (was.chargeTonight && (now.setpointSocPct ?? 0) < (was.setpointSocPct ?? 0) - 0.051) errs.push(`${tag}: the written level fell ${was.setpointSocPct} → ${now.setpointSocPct}`);
    if (now.cushionShortfall && !was.cushionShortfall) n.newShortfall += 1;
    if (was.cushionShortfall && !now.cushionShortfall) {
      // The one way a line stops being short: the plan is inside its window, and the part-hour the walk skipped now charges.
      n.shortfallCleared += 1;
      if (!inWindow(i)) errs.push(`${tag}: a shortfall cleared before the window`);
    } else if (now.requiredExtraKwh != null && was.requiredExtraKwh != null && now.requiredExtraKwh < was.requiredExtraKwh - 0.011) {
      errs.push(`${tag}: the need fell ${was.requiredExtraKwh} → ${now.requiredExtraKwh}`);
    }
  }
  assert.deepEqual(errs.slice(0, 5), [], `${errs.length} error(s)`);
  // As measured. 738 of the 1,104 cases are planned at half past and 1 at :55.
  assert.deepEqual(census.lit, PIN_Y1.lit);
  assert.deepEqual(census.dark, PIN_Y1.dark);
});
const PIN_Y1 = {
  lit: { cases: 1104, stoodIn: 582, moved: 582, holdToCharge: 9, newShortfall: 1, shortfallCleared: 5 },
  dark: { cases: 1104, stoodIn: 522, moved: 522, holdToCharge: 14, newShortfall: 4, shortfallCleared: 5 },
};

test('★★★ Y2 THE YEAR at the builder: the stand-in is set only where the horizon begins after the hour in progress, and its EV never exceeds the session', () => {
  let stoodIn = 0;
  let withEv = 0;
  for (const c of legacyIdentityCases()) {
    const deps = c.deps as NightChargeInputDeps;
    const i = buildNightChargeInputs(deps)!;
    const hourNow = Math.floor(i.nowMs / H) * H;
    const first = i.horizon.find((h) => h.ts >= hourNow);
    if (i.horizonLead == null) continue;
    stoodIn += 1;
    assert.ok(first != null && first.ts > hourNow, `${c.label}: set only with the hour in progress absent`);
    assert.deepEqual(i.horizonLead.hours.map((h) => h.ts), Array.from({ length: Math.floor(first.ts / H) - hourNow / H }, (_, k) => hourNow + k * H), c.label);
    const evKwh = i.horizonLead.hours.reduce((acc, h) => acc + h.evP90W / 1000, 0);
    for (const h of i.horizonLead.hours) assert.ok(h.loadP90W >= 0 && h.evP90W >= 0 && h.evP90W <= (deps.evMaxLoadW ?? 0) + 1e-9, c.label);
    if (evKwh > 0) {
      withEv += 1;
      assert.ok(evKwh <= (deps.ev?.p90SessionKwh ?? 0) + 1e-9, `${c.label}: ${evKwh} kWh of a ${deps.ev?.p90SessionKwh} kWh session`);
      assert.ok(i.horizonLead.evBlockEndMs != null, `${c.label}: an EV figure only beside a placed block`);
    }
  }
  assert.deepEqual([stoodIn, withEv], PIN_Y2);
});
/** As measured: the cases whose inputs carry a stand-in (582 of them sized: Y1), and those with a session's EV in it. */
const PIN_Y2 = [734, 152];

test("★★★ Y3 THE YEAR at the builder, from the band itself: the house load keeps an expected EV unless the committed block replaced it, and a session's EV is predicted only from its start", () => {
  const seen = { blockFromFirstHour: 0, blockLater: 0, sessionInTheHour: 0, noBlock: 0 };
  for (const c of legacyIdentityCases()) {
    const deps = c.deps as NightChargeInputDeps;
    const i = buildNightChargeInputs(deps)!;
    if (i.horizonLead == null) continue;
    const hourNow = Math.floor(i.nowMs / H) * H;
    const band = new Map(deps.bandHours.map((h) => [h.ts, h]));
    const src = band.get(i.horizon.find((h) => h.ts >= hourNow)!.ts);
    if (src == null) continue;
    const lead = i.horizonLead.hours[0];
    const startHour = deps.ev?.chargeStartMs != null ? Math.floor(deps.ev.chargeStartMs / H) * H : null;
    const placed = i.horizonLead.evBlockEndMs != null && startHour != null;
    // A session that starts at or before the first horizon hour is laid from that hour: the block replaced its expected EV.
    const fromFirst = placed && startHour <= src.ts;
    const houseW = fromFirst ? Math.max(0, src.loadP90W - (src.embeddedEvW ?? 0)) : src.loadP90W;
    const tomorrow = band.get(hourNow + 24 * H);
    if (tomorrow != null) assert.equal(lead.loadP90W, Math.max(houseW, Math.max(0, tomorrow.loadP90W - (tomorrow.embeddedEvW ?? 0))), c.label);
    else assert.ok(lead.loadP90W >= houseW, c.label);
    const inTheHour = placed && startHour <= hourNow;
    assert.equal(lead.evP90W > 0, inTheHour, `${c.label}: a session's EV only from its start`);
    if (inTheHour) assert.equal(lead.evP90W, Math.min(deps.evMaxLoadW ?? 0, (deps.ev?.p90SessionKwh ?? 0) * 1000), c.label);
    seen[!placed ? 'noBlock' : inTheHour ? 'sessionInTheHour' : fromFirst ? 'blockFromFirstHour' : 'blockLater'] += 1;
  }
  assert.deepEqual(seen, PIN_Y3);
});
/** As measured over the 734 stood-in cases. */
const PIN_Y3 = { blockFromFirstHour: 39, blockLater: 129, sessionInTheHour: 152, noBlock: 414 };

test('★★★ Y4 THE YEAR on the walk as it runs now: every plan digests to its own golden, which leaves v1.212.0\'s on the stood-in plans and nowhere else', () => {
  const FIX = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const now = (JSON.parse(readFileSync(join(FIX, 'legacyIdentity.v12121.golden.json'), 'utf8')) as { digests: Record<string, string> }).digests;
  const was = (JSON.parse(readFileSync(join(FIX, 'legacyIdentity.golden.json'), 'utf8')) as { digests: Record<string, string> }).digests;
  const cases = legacyIdentityCases();
  assert.deepEqual(Object.keys(now), cases.map((c) => c.label), 'the same cases, in the fixtures\' order');
  const moved: string[] = [];
  let stoodIn = 0;
  for (const c of cases) {
    const p = computeNightChargePlan(buildNightChargeInputs(c.deps as NightChargeInputDeps)!);
    if (planDigest(p) !== now[c.label]) moved.push(c.label);
    // The marker is a key of the plan, so a stood-in plan can never digest to v1.212.0's; a plan with none always does.
    assert.equal(now[c.label] !== was[c.label], p.islandedLead != null, c.label);
    if (p.islandedLead != null) stoodIn += 1;
  }
  assert.deepEqual(moved.slice(0, 5), [], `${moved.length} plan(s) moved`);
  assert.equal(stoodIn, PIN_Y1.lit.stoodIn);
});

/* ══ A — never below the same clock hour tomorrow ═════════════════════════ */

test('★★★ A1 the stand-in house load is the larger of the first horizon hour\'s and the same clock hour tomorrow\'s house part', () => {
  const c = legacyIdentityCases().find((x) => x.label === '2026-09-29 sunny 60%')!;
  const deps = c.deps as NightChargeInputDeps;
  const i = buildNightChargeInputs(deps)!;
  const lead = i.horizonLead!.hours[0];
  const hourNow = Math.floor(i.nowMs / H) * H;
  assert.deepEqual([lead.ts, i.horizon[0].ts, i.nowMs - hourNow], [hourNow, hourNow + H, 30 * MIN], 'planned at half past, the band from the next hour');
  const tomorrow = deps.bandHours.find((h) => h.ts === hourNow + 24 * H)!;
  assert.ok(tomorrow != null, 'the band reaches the same clock hour tomorrow');
  const firstW = i.horizon[0].loadP90W;
  assert.equal(lead.loadP90W, Math.max(firstW, tomorrow.loadP90W - (tomorrow.embeddedEvW ?? 0)));
  // That hour 2 kW heavier, 0.5 kW of it a session's embedded EV: the stand-in takes its house part, 1.5 kW above.
  const heavier = (evW: number): NightChargeInputDeps => ({
    ...deps, bandHours: deps.bandHours.map((h) => (h.ts === tomorrow.ts ? { ...h, loadP90W: tomorrow.loadP90W + 2000, embeddedEvW: (tomorrow.embeddedEvW ?? 0) + evW } : h)),
  });
  const up = buildNightChargeInputs(heavier(500))!;
  assert.equal(up.horizonLead!.hours[0].loadP90W, Math.max(firstW, tomorrow.loadP90W - (tomorrow.embeddedEvW ?? 0) + 1500));
  assert.ok(up.horizonLead!.hours[0].loadP90W > lead.loadP90W, 'the floor binds in this variant');
  assert.equal(up.horizon[0].loadP90W, firstW, 'the horizon\'s own first hour is as it was');
  // All of the added 2 kW an embedded EV: the house part is unchanged, and so is the stand-in.
  assert.equal(buildNightChargeInputs(heavier(2000))!.horizonLead!.hours[0].loadP90W, lead.loadP90W);
  // A lighter hour tomorrow never lowers it.
  const lighter = buildNightChargeInputs({ ...deps, bandHours: deps.bandHours.map((h) => (h.ts === tomorrow.ts ? { ...h, loadP90W: 1 } : h)) })!;
  assert.equal(lighter.horizonLead!.hours[0].loadP90W, firstW);
  // The plan drains what the builder set: half an hour of it at the discharge efficiency.
  const p = computeNightChargePlan(up);
  assert.equal(p.islandedLead!.loadKw, Math.round(up.horizonLead!.hours[0].loadP90W / 10) / 100);
  near(p.islandedLead!.drainKwh, 0.5 * (up.horizonLead!.hours[0].loadP90W / up.dischargeEff + (p.planPool?.standbyW ?? 0)) / 1000, 0.0051);
});

/* ══ L — the ledger ═══════════════════════════════════════════════════════ */

test('★★★ L1 the ledger columns: NULL where nothing was sized or the plan predates the stand-in, 0 where the horizon held the hour', () => {
  const lead = { hours: 0.5, drainKwh: 1.38, loadKw: 2.6 };
  assert.deepEqual(leadStandInLedgerColumns({ requiredExtraKwh: 3, islandedLead: lead }, true), { lead_stand_in_h: 0.5, lead_stand_in_kwh: 1.38 });
  assert.deepEqual(leadStandInLedgerColumns({ requiredExtraKwh: 3 }, true), { lead_stand_in_h: 0, lead_stand_in_kwh: 0 });
  assert.deepEqual(leadStandInLedgerColumns({ requiredExtraKwh: 0 }, true), { lead_stand_in_h: 0, lead_stand_in_kwh: 0 }, 'a sized hold');
  assert.deepEqual(leadStandInLedgerColumns({ requiredExtraKwh: null, islandedLead: lead }, true), { lead_stand_in_h: null, lead_stand_in_kwh: null });
  assert.deepEqual(leadStandInLedgerColumns({ requiredExtraKwh: 3, islandedLead: lead }, false), { lead_stand_in_h: null, lead_stand_in_kwh: null });
  // From plans: half past with the hour absent, and the same minute with the hour held.
  const stood = computeNightChargePlan(base({ nowMs: B + 30 * MIN, horizon: hz(B + H, 24) }));
  assert.deepEqual(leadStandInLedgerColumns(stood, true), { lead_stand_in_h: 0.5, lead_stand_in_kwh: 0.5 });
  assert.deepEqual(leadStandInLedgerColumns(computeNightChargePlan(base({ nowMs: B + 30 * MIN })), true), { lead_stand_in_h: 0, lead_stand_in_kwh: 0 });
  assert.deepEqual(leadStandInLedgerColumns(computeNightChargePlan(base({ basisComplete: false })), true), { lead_stand_in_h: null, lead_stand_in_kwh: null });
});

test('★★★ L2 a database made before this release gains both columns, and they round-trip beside the plan', () => {
  createRecorder(new SnapshotStore(), () => {});
  const raw = new DatabaseSync(DB);
  const cols = (): string[] => (raw.prepare('PRAGMA table_info(night_charge_ledger)').all() as Array<{ name: string }>).map((r) => r.name);
  raw.exec('ALTER TABLE night_charge_ledger DROP COLUMN lead_stand_in_h');
  raw.exec('ALTER TABLE night_charge_ledger DROP COLUMN lead_stand_in_kwh');
  assert.ok(!cols().includes('lead_stand_in_h') && !cols().includes('lead_stand_in_kwh'), 'the table as an earlier release left it');
  const rec = createRecorder(new SnapshotStore(), () => {});
  assert.ok(cols().includes('lead_stand_in_h') && cols().includes('lead_stand_in_kwh'), 'the column-add pass restores both');
  const WS = Date.UTC(2026, 11, 8, 7);
  const row = (plan_date: string, o: Record<string, unknown>): void => rec.recordNightPlan({
    plan_date, issued_at_ms: WS - 150 * MIN, algo_version: 'nc-v1', posture: 'supervised', objective: 'cost_arbitrage', confidence_tier: 'forecast',
    reserve_floor_pct: 16, cushion_pct: 10, window_start_ms: WS, window_end_ms: WS + 5 * H, ...o,
  } as never);
  row('2026-12-07', { lead_stand_in_h: 0.5, lead_stand_in_kwh: 1.38 });
  row('2026-12-08', { lead_stand_in_h: 0, lead_stand_in_kwh: 0 });
  row('2026-12-09', {});
  const by = new Map(rec.readNightLedger(100_000).map((r) => [r.plan_date, [r.lead_stand_in_h, r.lead_stand_in_kwh]]));
  assert.deepEqual([by.get('2026-12-07'), by.get('2026-12-08'), by.get('2026-12-09')], [[0.5, 1.38], [0, 0], [null, null]]);
  raw.close();
});

/* ══ W — the wiring ═══════════════════════════════════════════════════════ */

test('★★★ W1 production plans the fixed walk: no caller asks for the walk as it was, and the plan row records the stand-in', () => {
  const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
  const index = readFileSync(join(SRC, 'index.ts'), 'utf8');
  assert.ok(index.includes('  const inputs = buildNightChargeInputs(deps);\n  const plan = computeNightChargePlan(inputs);\n'), 'the plan of record: no third argument');
  assert.ok(index.includes('    ...leadStandInLedgerColumns(plan, extras.leadStandInRecorded === true),\n'));
  assert.ok(index.includes('  const extras: NightPlanExtras = {\n    leadStandInRecorded: true,\n'));
  // 'legacy' is a test's reference only: outside the planner module no source file names it in a planner call.
  for (const f of readdirSync(SRC).filter((n) => n.endsWith('.ts') && n !== 'nightChargeAdvisor.ts')) {
    const hit = readFileSync(join(SRC, f), 'utf8').split('\n').find((l) => /computeNightChargePlan\(|sizeNightChargePlan\(/.test(l) && l.includes("'legacy'"));
    assert.equal(hit, undefined, f);
  }
  const advisor = readFileSync(join(SRC, 'nightChargeAdvisor.ts'), 'utf8');
  assert.ok(advisor.includes("  leadStandIn: 'count' | 'legacy' = 'count',\n"), 'the fixed walk is the default');
});
