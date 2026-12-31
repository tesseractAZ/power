/**
 * middayEvening.ts — v1.228.0: does an evening arm tomorrow's 10:00–15:00 charge in place of tonight's? PURE: every clock, plan and
 * record is an argument; nothing here sizes, arms, sends or reads a file.
 *
 * THE SWITCH. With ARB_COST_WINDOW=super_off_peak the 21:30 job arms ONE charge: tomorrow's super off-peak charge, when every
 * condition below holds, else tonight's overnight charge exactly as without the option. It never arms two. An evening the rule turns
 * down is therefore never worse off than one with the option unset; it costs the day's saving, and one sentence says why.
 * "The mid-day switch" in the comments of other files is this option.
 *
 * WHY A NIGHT WITHOUT A CHARGE IS NO RISK HERE. The planner sizes an outage-backup leg for tonight first, alone, with its islanded
 * walk to the next overnight open and before any daytime charge is counted. Only a night on which that leg needs no charge passes
 * (condition 5): the pool then stays above the outage line with nothing bought at all, so a daytime charge that is cancelled, missed
 * or refused leaves the house no lower than the planner's own line.
 *
 * ★★★ v1.229.0 — WITH THE OUTAGE CUSHION AT 0 HOURS (`cfg.floorOnly`) nothing above the backup reserve is kept for an outage, at the owner's word. No backup leg is sized
 * then, condition 5 is not asked, and every evening before a day with that window waits for it. What such a night lacks for an outage is no news either, so the warning
 * below is not given; the notice and the card say that nothing is held.
 *
 * THE CONDITIONS, in order; the first that fails is the reason:
 *  1. the calendar and the options ask for it, and the rates are there to compare;
 *  2. no earlier attempt of this evening failed after it had passed;
 *  3. tonight's own plan is sound: a panel read lately, a window, a complete basis that is not the cushion-only kind, no outage line it cannot hold;
 *  4. no earlier charge is still to run or still open (an earlier evening's for tonight's own window is neither: this evening's plan
 *     replaces or cancels it, whichever charge it makes);
 *  5. tonight needs nothing for an outage: the backup leg was sized, asks for nothing (not even less than the smallest buy), and its lowest point clears
 *     its line;
 *  6. tomorrow's leg was sized, charges (a kWh or more expected), would arm, and holds its own line;
 *  7. both legs stand on this evening's solar figures;
 *  8. the notice can be spoken in full;
 *  9. a charge of ours has been measured lately (the way to the panel works);
 * 10. armCycle takes this very candidate.
 */
import { chooseChargeCycle, middayConfigGate, type ChargeCycleConfig } from './chargeWindows.js';
import { legFinished, legResolved, priorArmSuperseded, type ChargeCycleState } from './chargeCycle.js';
import { eveningAnnouncement } from './chargeAnnounce.js';
import { phxParts, weekdayWindowText, type MiddayAnnounceInput } from './chargeText.js';
import { DELIVERED_BASIS, type NightChargePlan, type NightEvCommit } from './nightChargeAdvisor.js';
import { BACKUP_NOT_NEEDED_DISPOSITION } from './nightChargeGate.js';
import { MAX_SPOKEN_ADVISORY_CHARS, servedStandDown, type ArmRefusalRecord, type NightChargeMode } from './nightChargeActuator.js';
import { desiredForceChargeCeilingPct } from './nightForceCharge.js';
import { middayShadowAnnounceInput, shadowCycleRefusal, type MiddayShadowRecord, type ShadowLegSummary } from './middayShadow.js';
import type { NotifyMessage } from './notify.js';
import type { PvBasisLatch } from './panelPvSelection.js';
import type { LiveEvSession } from './analytics.js';
import type { NightLedgerRow } from './recorder.js';
import { APS_PERIOD, rateAt, type TariffModel } from './tariff.js';
import { siteDayStartOf, siteYmd, windowBeyondTonight } from './siteTime.js';

/** Condition 9: a measured charge of at least this much, half an hour at the 18 kW the home takes from the grid. */
export const MIDDAY_PROOF_KWH = 9;
/** …on one of the last this many evenings. */
export const MIDDAY_PROOF_DAYS = 21;
/** Condition 6: a daytime charge expected to draw less than this is not worth a raised reserve. */
export const MIDDAY_MIN_EXPECTED_KWH = 1;
/** A night left without a charge is short for an outage, and that is said (standDownNeedDue), from this many points under its outage line on: the lowest level
 *  its plan projects without the grid moves by one or two from one half hour to the next. */
export const STAND_DOWN_LOW_PTS = 3;
/** …or where its plan would charge this much, this night, for an outage at the window's close. */
export const STAND_DOWN_NEED_KWH = 1;
const HOUR_MS = 3_600_000;

/** The rule's answer. `line`: the sentence for that evening's push and card, null when nothing is said (the next day has no
 *  super off-peak window, so there is nothing to miss). `why`: the log's words. */
export type MiddayEvening = { midday: true } | { midday: false; line: string | null; why: string };
type No = Extract<MiddayEvening, { midday: false }>;

/** What is known before anything is sized. */
export interface MiddayEveningGateInput {
  nowMs: number;
  model: TariffModel;
  /** The chooser's configuration with the option on (middayShadow.shadowCycleConfig). */
  cfg: ChargeCycleConfig;
  mode: NightChargeMode;
  /** NIGHT_CHARGE_CHEAP_PERIOD is set: the overnight planner's own window may then be the daytime one. */
  cheapPeriodPinned: boolean;
  /** Why an earlier attempt of this evening failed after the rule had passed it; null when none did. */
  failed: string | null;
  /** The evening's last resort plans tonight on the last reading of the panel, however old: no night is left without a charge on that. */
  panelUnread?: boolean;
}

/** The ledger columns condition 9 reads. */
export interface MiddayProofRow {
  plan_date: string;
  actuated?: number | null;
  delivered_kwh?: number | null;
  delivered_basis?: string | null;
}

export interface MiddayEveningInput extends MiddayEveningGateInput {
  /** The evening's plan date. */
  day: string;
  /** Tonight's overnight plan, as the job holds it; null when its inputs were missing. */
  overnight: NightChargePlan | null;
  /** The solar basis that plan was made on, for the record (standDownPv); absent: none is known. */
  tonightBasis?: PvBasisLatch['basis'] | null;
  /** The sizer's record (middayShadow.runMiddayShadowEvening) and the plans it sized; null where it has none. */
  rec: MiddayShadowRecord | null;
  backupPlan: NightChargePlan | null;
  costPlan: NightChargePlan | null;
  /** The cycle in place, and the reserve the panel reads. */
  cycle: ChargeCycleState;
  liveReservePct: number | null;
  /** What would be spoken; null when nothing would be. */
  spoken: { en: string; es: string } | null;
  ledger: readonly MiddayProofRow[];
  /** armCycle's refusal of this very candidate, probed in the same step as the arm; null when it arms. */
  armRefusal: string | null;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The chooser asked as if the options wanted a daytime charge: the calendar's own answer. */
const calendarOf = (i: Pick<MiddayEveningGateInput, 'model' | 'nowMs'>) =>
  chooseChargeCycle(i.model, i.nowMs, { costWindow: 'super_off_peak', objective: 'cost', costMaxSocPct: 100 });

/** Conditions 1 and 2: null when the evening may be sized. PURE. */
export function middayEveningGate(i: MiddayEveningGateInput): No | null {
  const cal = calendarOf(i);
  if (cal.why === 'no-run-in-scan') return { midday: false, line: null, why: 'no super off-peak window opens tomorrow' };
  const no = noFor(i);
  const cfg = middayConfigGate(i.cfg);
  if (cfg === 'overnight-configured') return { midday: false, line: null, why: 'the option does not ask for a daytime charge' };
  if (cfg === 'not-cost-objective') return no('the night charge is not set to save cost (ARB_OBJECTIVE)');
  if (cfg != null) return no('the level to charge to (ARB_COST_MAX_SOC_PCT) is not above 50%');
  if (i.mode === 'advisory') return no('the night charge only advises, so nothing is written to the panel');
  if (i.cheapPeriodPinned) return no('another cheap period is set (NIGHT_CHARGE_CHEAP_PERIOD)');
  if (!i.model.ratesConfirmed) return no('the rates in the options are not confirmed');
  if (cal.why === 'season-grace') return no('the utility still bills these days at the summer rates');
  if (cal.why === 'rate-veto') return no('the daytime rate is not below the overnight rate');
  // The veto lets a missing rate through (it compares only what is there): here it is no cheap rate.
  const daytime = rateAt(i.model, cal.cost!.startMs);
  const overnight = i.model.periods.find((p) => p.id === APS_PERIOD.OVERNIGHT)?.centsBySeason[daytime.season];
  if (!fin(daytime.centsPerKwh) || !fin(overnight)) return no('the options hold no rate for the daytime or the overnight window');
  if (i.failed != null) return no('the first attempt this evening failed', i.failed);
  return null;
}

/** The refusal of this evening, its sentence naming the day the window opens on: by its weekday, for the card is still read on that day. */
function noFor(i: Pick<MiddayEveningGateInput, 'model' | 'nowMs'>): (say: string, detail?: string | null) => No {
  const cost = calendarOf(i).cost;
  const day = phxParts(cost?.kind === 'super_off_peak' ? cost.startMs : i.nowMs + 86_400_000).weekday;
  return (say, detail) => ({
    midday: false, line: `No daytime charge is planned for ${day}: ${say}.`, why: detail != null && detail !== '' ? `${say} (${detail})` : say,
  });
}

/** A leg that asks for, or cannot hold, an outage line: more than the 50% reserve and the pool can give. */
const lineOpen = (l: Pick<ShadowLegSummary, 'cushionShortfall' | 'cushionShortfallCause' | 'lineAskPct' | 'lineNotHeld'>): boolean =>
  l.cushionShortfall === true || l.cushionShortfallCause != null || l.lineAskPct != null || l.lineNotHeld != null;

/** The leg's lowest point clears its outage line, both read: the planner's own figures, beside its flags. */
const clearsLine = (l: Pick<ShadowLegSummary, 'cushionTroughSocPct' | 'cushionLineSocPct'>): boolean =>
  fin(l.cushionTroughSocPct) && fin(l.cushionLineSocPct) && l.cushionTroughSocPct >= l.cushionLineSocPct;

/** Condition 9. PURE. */
export function chargeMeasuredLately(rows: readonly MiddayProofRow[], day: string): boolean {
  const [y, m, d] = day.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, d - MIDDAY_PROOF_DAYS)).toISOString().slice(0, 10);
  return rows.some((r) => r.plan_date >= from && r.actuated === 1 && r.delivered_basis === DELIVERED_BASIS
    && fin(r.delivered_kwh) && r.delivered_kwh >= MIDDAY_PROOF_KWH);
}

/** Tonight's plan asks only that an outage at the window's close is covered, and says so beside this ("Resilience needs no buy tonight"); the
 *  backup leg asks it through the next day, to the overnight window after it. */
const NEEDS_CHARGE_TONIGHT = 'an outage is covered through the day only with a charge tonight';
const NOT_WORKED_OUT = 'it could not be worked out';

/** The whole rule. PURE. */
export function middayEveningRule(i: MiddayEveningInput): MiddayEvening {
  const gate = middayEveningGate(i);
  if (gate != null) return gate;
  const no = noFor(i);
  // 3. Tonight's own plan.
  if (i.panelUnread) return no('the panel has not been read lately');
  const n = i.overnight;
  if (n == null || n.window == null || !n.basisComplete) return no("the figures for tonight's plan are incomplete", n?.basisBlockedBy ?? (n == null ? 'no overnight plan' : null));
  if (n.cushionOnly != null) return no("tonight's plan has no solar forecast it can rely on", 'the overnight plan is cushion-only');
  if (n.forceChargeLine != null || n.cushionShortfall || n.cushionShortfallCause != null) return no(NEEDS_CHARGE_TONIGHT, 'the overnight plan asks for an outage line, or falls short of it');
  // 4. The cycle in place. Saturday's evening and Sunday's share one window: what Saturday armed for it, and nothing has written yet, Sunday's plan
  // replaces or cancels in any case (index.ts: the supersede, cancelStalePriorArm), so it is not in the way.
  const a = i.cycle.active;
  const alone = i.cycle.pendingLegs.length === 0 && i.cycle.trailing == null;
  const replaced = alone && a.windowStartMs === n.window.startMs && priorArmSuperseded(a, i.day);
  if (!replaced && (!alone || !legResolved(a, i.nowMs, i.liveReservePct))) {
    const toRun = i.cycle.pendingLegs.length > 0 || (!legFinished(a, i.nowMs) && a.appliedAtMs == null && a.applyAttemptedAtMs == null);
    return no(toRun ? 'an earlier charge has still to run' : 'an earlier charge is not finished yet', `the leg of ${a.day ?? '?'}`);
  }
  const { backup: b, cost: c } = i.rec ?? { backup: null, cost: null };
  const floorOnly = i.cfg.floorOnly === true;
  if (i.rec?.why !== 'midday' || (b == null && !floorOnly) || c == null) return no(NOT_WORKED_OUT, i.rec == null ? 'no record' : `the sizer chose ${i.rec.why}`);
  if (b != null && (b.windowStartMs !== n.window.startMs || b.windowEndMs !== n.window.endMs)) return no(NOT_WORKED_OUT, "the backup leg and tonight's plan name different windows");
  // 5. Tonight needs nothing. Not asked where nothing is kept for an outage: then there is no backup leg.
  if (b != null) {
    if (!b.basisComplete || i.backupPlan == null) return no('the outage backup for tonight could not be worked out', `backup: ${b.disposition}`);
    // With nothing bought at all: a need under the smallest buy (ARB_MIN_BUY_KWH) is no charge either, and the lowest point stated beside it is the one WITH that buy.
    const nothingBought = i.backupPlan.requiredExtraKwh === 0;
    if (b.chargeTonight || !nothingBought || lineOpen(b) || i.backupPlan.cushionOnly != null || !clearsLine(b)) {
      const short = i.backupPlan.requiredExtraKwh; // the leg's own words for it are "no buy needed"
      return no(NEEDS_CHARGE_TONIGHT, !b.chargeTonight && fin(short) && short > 0 ? `the backup is ${short} kWh short, less than the smallest buy` : `backup: ${b.disposition}`);
    }
  }
  // 6. Tomorrow's leg.
  const p = i.costPlan;
  if (!c.basisComplete || p == null || p.window?.startMs !== c.windowStartMs || p.window.endMs !== c.windowEndMs) return no(NOT_WORKED_OUT, `cost: ${c.disposition}`);
  if (!c.chargeTonight) return no(p.middayReentryHold != null ? 'it would not fill the battery far enough' : 'the plan for it finds nothing to buy', `cost: ${c.disposition}`);
  if (!fin(c.expectedBuyKwh) || c.expectedBuyKwh < MIDDAY_MIN_EXPECTED_KWH) return no('the plan for it expects next to nothing to buy', `cost: expected ${c.expectedBuyKwh ?? 'unknown'} kWh`);
  if (lineOpen(c) || p.cushionOnly != null) return no('the daytime charge could not hold the outage reserve', `cost: ${c.disposition}`);
  if (!c.wouldArm) return no(shadowCycleRefusal(i.rec) ?? c.disposition);
  // 7. This evening's solar figures.
  const other = [b, c].map((l) => l?.panelPvAsOfDay).find((d) => d != null && d !== i.day);
  if (other != null) return no('its solar figures are from an earlier day', `as of ${other}`);
  // 8. The notice.
  if (i.spoken == null || i.spoken.en.length + i.spoken.es.length > MAX_SPOKEN_ADVISORY_CHARS) return no('it could not be announced in full');
  // 9. The way to the panel.
  if (!chargeMeasuredLately(i.ledger, i.day)) return no(`no charge of ${MIDDAY_PROOF_KWH} kWh or more was measured in the last ${MIDDAY_PROOF_DAYS} days`);
  // 10. The arm itself.
  if (i.armRefusal != null) return no(i.armRefusal);
  return { midday: true };
}

/* ── the evenings before that evening ─────────────────────────────────────── */

/** An evening that arms nothing, because the night it plans is given up on its own evening (middayWaitsFor). */
export interface MiddayWait {
  /** The night's window, which stands down. */
  windowStartMs: number;
  windowEndMs: number;
  /** After "No overnight charge tonight — ", on the card. */
  reason: string;
  push: NotifyMessage;
}

/**
 * ★★★ v1.229.1 — A NIGHT A DAY OR MORE OFF THAT ITS OWN EVENING WILL GIVE UP. On a Saturday (or the day before a Monday holiday) the evening's plan is for the
 * cheap night after the next one, and it was armed and announced: "charging Monday 12am–5am". Where nothing above the reserve is held for an outage, the
 * evening just before that night takes the daytime window after it instead, so what was announced would not be done. Such an evening arms nothing; it
 * says when the lowest rate comes and when that charge is decided. The calendar, the options and the proof (conditions 1, 2 and 9) are asked as
 * that later evening finds them. The rest it asks itself, and plans the night where one of them fails. null: this evening is as any other. PURE.
 */
export function middayWaitsFor(i: MiddayEveningGateInput & {
  overnight: NightChargePlan | null; ledger: () => readonly MiddayProofRow[]; reserveNowPct: number | null;
}): MiddayWait | null {
  const w = i.overnight?.window;
  if (i.cfg.floorOnly !== true || w == null || !windowBeyondTonight(w.startMs, i.nowMs)) return null;
  const eve = siteDayStartOf(w.startMs - 1) + (i.nowMs - siteDayStartOf(i.nowMs));
  if (middayEveningGate({ ...i, nowMs: eve, failed: null }) != null) return null;
  const c = chooseChargeCycle(i.model, eve, i.cfg).cost;
  if (c?.kind !== 'super_off_peak' || !chargeMeasuredLately(i.ledger(), siteYmd(eve))) return null;
  const when = weekdayWindowText(c.startMs, c.endMs);
  const decided = `${phxParts(eve).weekday} evening`;
  const reserve = fin(i.reserveNowPct) ? `stays at ${Math.round(i.reserveNowPct * 10) / 10}%` : 'stays as it is';
  return {
    windowStartMs: w.startMs, windowEndMs: w.endMs,
    reason: `it waits for ${when}, which is decided on ${decided}`,
    push: {
      severity: 'info', dedupId: 'night_charge_plan',
      title: `Charge plan: nothing tonight, next ${when}`,
      body: `No charge tonight. The lowest rate comes next on ${when} (super off-peak), and the add-on decides on that charge on ${decided}. The backup reserve ${reserve}; `
        + 'if the pool runs down to it before then, the house runs on the grid. Nothing above that reserve is held for an outage (Outage Cushion Hours is 0).',
    },
  };
}

/* ── what the evening job arms and says ───────────────────────────────────── */

/** The notice's inputs for a cost leg the evening arms, alone: the shadow's own, with no backup leg and no morning refresh to promise,
 *  the limit Charge Now is given for it and the reserve that stands until then. null with no mid-day leg. PURE. */
export function middayLiveAnnounceInput(rec: MiddayShadowRecord, model: TariffModel, reserveNowPct: number | null): MiddayAnnounceInput | null {
  const i = middayShadowAnnounceInput(rec, model);
  const stop = rec.cost?.costCeilingSocPct;
  return i == null ? null : {
    ...i, backup: null, backupApplyAtMs: null, refreshAtMs: null,
    live: { chargeNowLimitPct: stop != null ? desiredForceChargeCeilingPct(stop) : null, reserveNowPct, outageLowPct: rec.backup?.cushionTroughSocPct ?? null, nothingForOutage: rec.backup == null },
  };
}

/** The push that announced the charge on record (`rec`), said again; null where the record does not hold one. PURE. */
export function middayPlanPush(rec: MiddayShadowRecord, model: TariffModel, reserveNowPct: number | null): NotifyMessage | null {
  const midday = middayLiveAnnounceInput(rec, model, reserveNowPct);
  return midday == null ? null : eveningAnnouncement({ cycle: 'midday', midday }).push;
}

/** Tomorrow's daytime charge, as the evening job arms, announces and records it. */
export interface MiddayArm {
  kind: 'super_off_peak';
  plan: NightChargePlan;
  push: NotifyMessage;
  spoken: { en: string; es: string };
  /** The record the card and the entities read, `live`. */
  rec: MiddayShadowRecord;
  /** Tonight's overnight window, left without a charge, and why (the card's lead). */
  tonight: { windowStartMs: number; windowEndMs: number };
  standDownReason: string;
  /** The window in words: "Tuesday 10am–3pm". */
  when: string;
}

/** One evening: the daytime charge to arm, or (null) tonight's as always, with the sentence that says why and the log's words. */
export interface MiddayEveningDecision {
  arm: MiddayArm | null;
  line: string | null;
  why: string | null;
}

/** The rule on what was sized, with the announcement it is asked about (condition 8) built from the very record it judges. PURE. */
export function middayEveningDecision(i: Omit<MiddayEveningInput, 'spoken'>): MiddayEveningDecision {
  const input = i.rec == null ? null : middayLiveAnnounceInput(i.rec, i.model, i.liveReservePct);
  const said = input == null ? null : eveningAnnouncement({ cycle: 'midday', midday: input });
  const r = middayEveningRule({ ...i, spoken: said?.spoken ?? null });
  if (!r.midday) return { arm: null, line: r.line, why: r.why };
  const { windowStartMs, windowEndMs } = i.rec!.cost!;
  const tonight = { windowStartMs: i.overnight!.window!.startMs, windowEndMs: i.overnight!.window!.endMs };
  const when = weekdayWindowText(windowStartMs, windowEndMs);
  return {
    arm: {
      kind: 'super_off_peak', plan: i.costPlan!, push: said!.push, spoken: said!.spoken!,
      rec: { ...i.rec!, live: true, stoodDown: { ...tonight, ...(i.tonightBasis != null ? { basis: i.tonightBasis } : {}) } },
      tonight, standDownReason: standDownReason(when), when,
    },
    line: null, why: null,
  };
}

/** Why tonight's window is left without a charge, for the card and the evening latch. PURE. */
export const standDownReason = (when: string): string => `the ${when} charge is planned in its place`;
/** …and once that charge is called off: tonight has none either way. PURE. */
export const standDownCancelledReason = (when: string): string => `the ${when} charge planned in its place is cancelled`;

/** The evening latch's record of tonight's window: stood down; or, when no channel delivered the announcement (`notArmed`), the
 *  refusal it is, since then nothing is armed at all. PURE. */
export function middayLatchRecord(arm: Pick<MiddayArm, 'tonight' | 'standDownReason'>, notArmed: string | null): ArmRefusalRecord {
  const { windowStartMs, windowEndMs } = arm.tonight;
  return { reason: notArmed ?? arm.standDownReason, windowStartMs, windowEndMs, ...(notArmed == null ? { standDown: true as const } : {}) };
}
/** The solar basis of that evening for its latch, from the daytime charge's record: for a latch written without the evening's plan at hand (a cancel while it was
 *  announced, a restart before the latch). Without it the night is planned as if the evening had not used the panel's readings: where no Core reports, with no
 *  forecast at all, and the watch over the outage backup asks a smaller question. PURE. */
export function standDownPv(day: string, t: NonNullable<MiddayShadowRecord['stoodDown']>): PvBasisLatch | null {
  return t.basis == null ? null : { basis: t.basis, asOfDay: day, windowStartMs: t.windowStartMs, windowEndMs: t.windowEndMs };
}

/** v1.229.0 — such a row passed the night on no line at all, so none is scored (nightChargeGate reads the words of the other). */
export const NOTHING_KEPT_DISPOSITION = 'not asked: nothing above the reserve is kept for an outage (outage cushion 0 hours)';
/** What the evening's ledger row says beside the daytime plan's own columns: its window kind and the next window after it (the span
 *  the scorer grades to), and tonight's window with the outage walk that needed nothing there (the span the pool is watched over). PURE. */
export function middayRowColumns(rec: MiddayShadowRecord, nextRechargeMs: number | null): Partial<NightLedgerRow> {
  const b = rec.backup;
  return {
    window_kind: 'super_off_peak', next_recharge_ms: nextRechargeMs,
    backup_window_start_ms: b?.windowStartMs ?? null, backup_window_end_ms: b?.windowEndMs ?? null,
    backup_cushion_trough_soc_pct: b?.cushionTroughSocPct ?? null, backup_cushion_line_soc_pct: b?.cushionLineSocPct ?? null,
    backup_arm_disposition: b == null ? NOTHING_KEPT_DISPOSITION : `${BACKUP_NOT_NEEDED_DISPOSITION}: the outage backup for the night held with nothing bought`,
  };
}
/** Those columns emptied, for an evening planned again as an overnight one. */
export const MIDDAY_ROW_CLEARED: Partial<NightLedgerRow> = {
  window_kind: 'overnight', next_recharge_ms: null, backup_window_start_ms: null, backup_window_end_ms: null,
  backup_cushion_trough_soc_pct: null, backup_cushion_line_soc_pct: null, backup_arm_disposition: null,
};

/**
 * ★★★ What a night without a charge lacks for an outage, by its plan as it reads now; null: nothing. The evening left it without one because the whole house, with
 * nothing bought, would stay at or above the outage line until the next overnight window (condition 5), and its notice says so. That is asked first, on the plan's
 * own walk with nothing bought (`baselineMinSocPct`) and its line. A plan with no solar forecast walks the next day without any sun and is not asked; it answers,
 * as every plan does, only for an outage of a few hours at the window's close. The card goes by the same rule (web nightChargeText.standDownShort). PURE.
 */
export function standDownShort(
  plan: Pick<NightChargePlan, 'requiredExtraKwh' | 'cushionShortfall' | 'baselineMinSocPct' | 'cushionLineSocPct' | 'cushionOnly' | 'cushionBasis'>,
): { lowPct: number | null; linePct: number | null } | null {
  const { baselineMinSocPct: low, cushionLineSocPct: line } = plan;
  if (plan.cushionBasis === 'disabled') return null; // v1.229.0 — nothing was to be kept
  if (plan.cushionOnly == null && fin(low) && fin(line) && low <= line - STAND_DOWN_LOW_PTS) return { lowPct: low, linePct: line };
  return plan.cushionShortfall === true || (fin(plan.requiredExtraKwh) && plan.requiredExtraKwh >= STAND_DOWN_NEED_KWH) ? { lowPct: null, linePct: null } : null;
}

/**
 * ★★★ The night the evening left without a charge, as its plan reads now (worked out again every half hour, never on an old reading of the panel). It passed
 * the rule because an outage needed nothing; the pool can fall further than the evening expected (a car on the charger: the forecast knows of few of them), and
 * nothing charges it before the daytime window. What the warning says of it, or null: nothing is short, no such night, its window closed, or said once already.
 * Nothing is armed for it: that would be a second charge of the evening. PURE.
 */
export function standDownNeedDue(
  rec: ArmRefusalRecord | null | undefined,
  plan: (Parameters<typeof standDownShort>[0] & Pick<NightChargePlan, 'window' | 'basisComplete'>) | null,
  mode: NightChargeMode,
  nowMs: number,
): { reason: string; windowStartMs: number; windowEndMs: number; untilDay: string; lowPct: number | null; linePct: number | null } | null {
  const reason = servedStandDown(rec, plan, mode, nowMs);
  if (reason == null || rec?.needSaid === true || !plan!.basisComplete) return null;
  const short = standDownShort(plan!);
  const { startMs, endMs } = plan!.window!;
  // The walk runs to the overnight window after this one: the night of the day this one closes on, as the evening's notice names it.
  return short == null ? null : { reason, windowStartMs: startMs, windowEndMs: endMs, untilDay: phxParts(endMs).weekday, ...short };
}

/** ★★ That warning was given, or could not be sent, and by the plan as it reads now the night needs nothing again: the car took less than the forecast lays down
 *  for one. Only on what the evening itself asked, with both figures read and the low back at the line, which is `STAND_DOWN_LOW_PTS` over where the warning
 *  begins: its card does not come and go with a point. Said again when the night falls short again. PURE. */
export function standDownNeedOver(
  rec: ArmRefusalRecord | null | undefined, plan: Parameters<typeof standDownNeedDue>[1], mode: NightChargeMode, nowMs: number,
): boolean {
  if (rec?.needSaid == null || servedStandDown(rec, plan, mode, nowMs) == null || !plan!.basisComplete || plan!.cushionOnly != null) return false;
  const { baselineMinSocPct: low, cushionLineSocPct: line } = plan!;
  return plan!.cushionBasis === 'disabled' || (fin(low) && fin(line) && low >= line && standDownShort(plan!) == null);
}

/**
 * ★★ Of a car that is charging, what it is still expected to take, in place of a whole session of the 90th percentile: the usual one less what it has had, and past that
 * the large one (analytics.detectLiveEvSession). The battery has given the rest already, and that rest was counted a second time: half an hour into an ordinary charge "the
 * outage backup has run short" went to the phone, and at its end the night was in order. The plan is worked out again every half hour, and sees by then what the car has
 * taken after all. Where a large charge would go on past the last of them before the window closes, nothing would see it: there the large one counts at once. PURE.
 */
export function restOfCarSession(
  ev: NightEvCommit, live: Pick<LiveEvSession, 'watts' | 'consumedKwh' | 'projectedRemainingHours'> | null | undefined, nowMs: number, windowEndMs: number,
): NightEvCommit {
  if (live == null || ev.p90SessionKwh == null) return ev;
  const usual = (live.watts * live.projectedRemainingHours) / 1000;
  const large = ev.p90SessionKwh - live.consumedKwh;
  const unseen = nowMs + (large / live.watts) * 1000 * HOUR_MS > windowEndMs - HOUR_MS / 2;
  return { ...ev, p90SessionKwh: Math.min(ev.p90SessionKwh, unseen ? Math.max(usual, large) : usual), rest: true };
}

/** The push for a daytime charge the options no longer ask for: they were changed after it was announced. `again`: this evening is
 *  planned again. `orderedPriorPct`: its raise was ordered already and is not confirmed, from this reserve. PURE. */
export function middayDroppedMessage(o: { when: string; again: boolean; orderedPriorPct?: number | null }): NotifyMessage {
  return {
    severity: 'info', dedupId: 'night_charge_plan',
    title: `Night-charge: the ${o.when} charge is cancelled`,
    body: `The options no longer ask for a daytime charge (ARB_COST_WINDOW, ARB_OBJECTIVE, ARB_COST_MAX_SOC_PCT, NIGHT_CHARGE_MODE), so the ${o.when} charge does not run${o.orderedPriorPct != null ? `. The raise of its reserve was ordered already and the EcoFlow cloud has not confirmed it: if the panel took it, the reserve goes back to ${o.orderedPriorPct}%` : ' and the reserve is unchanged'}. `
      + (o.again ? "This evening's plan is made again." : 'No charge is armed before the next evening plan.'),
  };
}
