/**
 * chargeText.ts — the day-aware words of a charge cycle (plan §5, R5). PURE: every clock is an
 * argument; nothing here sends, speaks or reads a file.
 *
 * THE FORMATTER. Every time a mid-day text states is read from the leg's resolved window — the
 * tariff's, never a literal — and named from the moment the text is written: "tonight" for a window
 * that opens this evening or in the small hours after it, "today" and "tomorrow" by the site
 * calendar, the weekday beyond. The on-peak period is named by its span ("4–7pm"), from the tariff.
 *
 * THE TEXTS. The winter mid-day cycle's 21:30 push and spoken notice (one or two legs), its morning
 * refresh push, its summary at the restore, and its critical page for a restore that did not read
 * back. The overnight cycle's words are notify.ts's and nightChargeActuator.ts's, unchanged: an
 * overnight-only cycle never reaches a builder here (chargeAnnounce.ts routes by the leg's window
 * kind, and the golden test holds the overnight words byte-identical).
 * notify.ts's overnight texts do take helpers from this file, and those are live: clocks (phxParts,
 * phxShortClock), a refused night's line note (refusedCushionLineNote, v1.205.1) and, v1.206.0, the names
 * of a window that opens a day or more after its plan (farWindowWords, farNoteWords; farWindowText.test.ts).
 *
 * Every text states the charge the plan EXPECTS (statedBuyKwh) and the level the write drives the
 * pool to; the islanded worst case the plan is sized on appears only on the push's labelled
 * sizing-basis line, never in a title, a headline or speech. The spoken notice (English, then the
 * Spanish second pass) stays within MAX_SPOKEN_ADVISORY_CHARS in every shape (middaySpokenNotice
 * drops the least-needed words first, never the level, the cancel time or the cushion clause).
 *
 * v1.228.0 — with ARB_COST_WINDOW=super_off_peak the evening job arms a mid-day leg on some evenings (middayEvening.ts), and its
 * texts then come from here. With the option unset none of them is sent or spoken: the shadow (middayShadow.ts) logs what the
 * evening and the refresh would say, and the live paths are routed here only for a super off-peak leg, which nothing then arms.
 */
import type { NotifyMessage } from './notify.js';
import type { ChargeWindowKind } from './chargeWindows.js';
import type { ForceChargeNightOutcome } from './nightForceCharge.js';
// v1.205.0 (review) — what a 'lateStart' leg's line is too close to allow for (the switch-on at the open, or the window's charge).
import { lateStartAllowanceWords, lineOverReserveText } from './nightForceCharge.js';
// v1.205.1 — the shadow's log names the backup leg's line by the same words (middayShadow.middayShadowLogLines).
export { lineOverReserveText };
import type { LineNotHeld } from './nightChargeAdvisor.js';
import { MAX_SPOKEN_ADVISORY_CHARS, NO_CHARGE_EXPECTED_KWH, RESERVE_WRITE_MAX_PCT, revertRetryText, type RevertResendOnReport, type RestoreSummaryKind } from './nightChargeActuator.js';

// v1.191.0 (lane A, T18) — the site zone (siteTime.ts), read at call time; it was a literal here.
import { siteTimeZone } from './siteTime.js';
// v1.206.0 — the rule a window a day or more out is worded by (siteTime.windowBeyondTonight, fmtSiteDayHm's own).
import { windowBeyondTonight } from './siteTime.js';

/* ── the formatter ────────────────────────────────────────────────────────── */

interface PhxParts {
  ymd: string;
  weekday: string;
  weekdayShort: string;
  hour: number;
  minute: number;
}

/** The site calendar date, weekday and clock of an instant. PURE. */
export function phxParts(ms: number): PhxParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: siteTimeZone(), year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  const weekday = get('weekday');
  return {
    ymd: `${get('year')}-${get('month')}-${get('day')}`,
    weekday, weekdayShort: weekday.slice(0, 3), hour: Number(get('hour')), minute: Number(get('minute')),
  };
}

/** "10am", "3pm", "12am", "9:30am" — the push's compact clock. PURE. */
export function phxShortClock(ms: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: siteTimeZone(), hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(new Date(ms));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  const minute = get('minute');
  return `${get('hour')}${minute === '' || minute === '00' ? '' : `:${minute}`}${get('dayPeriod').toLowerCase()}`;
}

/** "10:00 AM", "9:30 AM" — the push's full clock (a deadline, a restore time). PURE. */
export function phxClock(ms: number): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: siteTimeZone(), hour: 'numeric', minute: '2-digit' }).formatToParts(new Date(ms));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  const dp = get('dayPeriod');
  return `${get('hour')}:${get('minute')}${dp ? ' ' + dp : ''}`;
}

/** "10 AM", "9:30 AM" — the spoken clock (no ":00"). PURE. */
export function phxSpokenClock(ms: number): string {
  const p = phxParts(ms);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12}${p.minute === 0 ? '' : `:${String(p.minute).padStart(2, '0')}`} ${p.hour < 12 ? 'AM' : 'PM'}`;
}

/** "10am–3pm", "11pm–5am". PURE. */
export function spanText(startMs: number, endMs: number): string {
  return `${phxShortClock(startMs)}–${phxShortClock(endMs)}`;
}

/** The on-peak span, its meridiem said once when both ends share it: "4–7pm". PURE. */
export function onPeakSpanText(startMs: number, endMs: number): string {
  const a = phxShortClock(startMs);
  const b = phxShortClock(endMs);
  const am = (s: string): string => s.slice(-2);
  return am(a) === am(b) ? `${a.slice(0, -2)}–${b}` : `${a}–${b}`;
}

/** Which day a window is, named from `nowMs`. */
export type DayWord = 'tonight' | 'today' | 'tomorrow' | { weekday: string };

const ymdNext = (ymd: string): string => {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
};

/**
 * The day an instant falls on, as a text written at `nowMs` names it (site calendar). PURE.
 *  - the same date: 'tonight' from 6 PM, else 'today';
 *  - the next date: 'tonight' before 6 AM when written in the evening or the afternoon (the small
 *    hours after this evening: the overnight window that opens at midnight), else 'tomorrow';
 *  - any other date: its weekday.
 */
export function dayWord(ms: number, nowMs: number): DayWord {
  const t = phxParts(ms);
  const n = phxParts(nowMs);
  if (t.ymd === n.ymd) return t.hour >= 18 ? 'tonight' : 'today';
  if (t.ymd === ymdNext(n.ymd)) return t.hour < 6 && n.hour >= 12 ? 'tonight' : 'tomorrow';
  return { weekday: t.weekday };
}

const WEEKDAY_ES: Readonly<Record<string, string>> = Object.freeze({
  Sunday: 'domingo', Monday: 'lunes', Tuesday: 'martes', Wednesday: 'miércoles',
  Thursday: 'jueves', Friday: 'viernes', Saturday: 'sábado',
});

/** The English day word, lower case ("tomorrow", "Monday"). */
export function dayText(w: DayWord): string {
  return typeof w === 'string' ? w : w.weekday;
}
/** The English day word, capitalised to open a sentence. */
export function dayTextCap(w: DayWord): string {
  const s = dayText(w);
  return s.charAt(0).toUpperCase() + s.slice(1);
}
/** The Spanish day word ("esta noche", "hoy", "mañana", "el lunes"). */
export function dayTextEs(w: DayWord): string {
  if (w === 'tonight') return 'esta noche';
  if (w === 'today') return 'hoy';
  if (w === 'tomorrow') return 'mañana';
  return `el ${WEEKDAY_ES[w.weekday] ?? w.weekday}`;
}
/** "de mañana", "de hoy", "de esta noche", "del lunes" — the day after a Spanish clock. */
export function deDayEs(w: DayWord): string {
  return typeof w === 'string' ? `de ${dayTextEs(w)}` : `del ${WEEKDAY_ES[w.weekday] ?? w.weekday}`;
}
/** The Spanish day word, capitalised. */
export function dayTextEsCap(w: DayWord): string {
  const s = dayTextEs(w);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * The day an on-peak start is named by in a text written at `nowMs`, when it is not that text's own
 * (site calendar): its weekday, "on Monday" / "el lunes"; null on the same date, where the bare
 * clock is the next one. A Friday window's revert-deadline page, at 12:30 AM Saturday, is about
 * Monday's on-peak, and a holiday eve's about the day after the holiday: a bare "starts at 4:00 PM"
 * read as that afternoon. Never "tomorrow": said in the small hours, as these pages are, it is
 * heard as the day that has just begun. PURE.
 */
export function onPeakDayWords(onPeakStartMs: number, nowMs: number): { en: string; es: string } | null {
  if (phxParts(onPeakStartMs).ymd === phxParts(nowMs).ymd) return null;
  const w: DayWord = { weekday: phxParts(onPeakStartMs).weekday };
  return { en: `on ${dayText(w)}`, es: dayTextEs(w) };
}

/** "tomorrow 10am–3pm" — a window named from `nowMs`. PURE. */
export function windowText(startMs: number, endMs: number, nowMs: number): string {
  return `${dayText(dayWord(startMs, nowMs))} ${spanText(startMs, endMs)}`;
}

/** v1.228.0 — "Tuesday 10am–3pm": a daytime window by its weekday, whatever the day the words are read on. PURE. */
export function weekdayWindowText(startMs: number, endMs: number): string {
  return `${phxParts(startMs).weekday} ${spanText(startMs, endMs)}`;
}

/* ── a window that opens a day or more out (v1.206.0) ─────────────────────── */

/**
 * ★★★ v1.206.0 — the words of an OVERNIGHT plan whose window opens a day or more after the text is written (a Saturday evening's
 * plan for Monday 00:00; the Sunday before a Monday holiday, for Tuesday 00:00). The 21:30 push said "charging to ~90% tonight" of
 * such a window while its own cancel deadline, the spoken notice and the window entities named the day. `when` is the window as
 * the mid-day texts name one (windowText: "Monday 12am–5am", "tomorrow 10pm–4am"); `opens` its open ("Monday at 12:00 AM").
 * null inside 24 h (siteTime.windowBeyondTonight, fmtSiteDayHm's rule) and with no window: the overnight words then stand as
 * they are, byte for byte. PURE.
 */
export interface FarWindowWords { when: string; opens: string }
export function farWindowWords(window: { startMs: number; endMs: number } | null | undefined, nowMs: number): FarWindowWords | null {
  if (window == null || !Number.isFinite(window.endMs) || !windowBeyondTonight(window.startMs, nowMs)) return null;
  return {
    when: windowText(window.startMs, window.endMs, nowMs),
    opens: `${dayText(dayWord(window.startMs, nowMs))} at ${phxClock(window.startMs)}`,
  };
}

/**
 * v1.206.0 — a NOTE sentence or the supervised tail of the overnight push (notify.buildNightChargeMessage), in the words of a
 * window a day or more out. Only text that builder composes from its own fixed words, figures and clocks is passed here (the
 * caps, envelope, over-buy, economic and EV notes; the SUPERVISED tail), never a refusal reason or a basis sentence, so each
 * phrase below can only be the builder's own. PURE.
 */
export function farNoteWords(s: string): string {
  return s
    .replaceAll("tonight's ", "that window's ")
    .replaceAll('Resilience needs no buy tonight', 'Resilience needs no buy in that window')
    .replaceAll('tomorrow morning’s PV headroom', 'the PV headroom of the morning after that window')
    .replaceAll('if the car charges overnight', 'if the car charges in that window');
}

/** The Spanish article for a spoken hour: "la 1 PM", "las 10 AM". */
const esHourArticle = (ms: number): string => (phxParts(ms).hour % 12 === 1 ? 'la' : 'las');
/** "de las 10 AM a las 3 PM". */
const spanSpokenEs = (a: number, b: number): string =>
  `de ${esHourArticle(a)} ${phxSpokenClock(a)} a ${esHourArticle(b)} ${phxSpokenClock(b)}`;

/** A whole kWh figure as a push states an expected charge: "about 34 kWh", "under 1 kWh". */
function kwhPhrase(kwh: number): string {
  const r = Math.round(kwh);
  return kwh < 1 ? 'under 1 kWh' : `about ${r} kWh`;
}

/** A whole percentage, "~90%". */
const pctText = (v: number): string => `~${Math.round(v * 10) / 10}%`;

/**
 * ★★★ v1.205.1 — the note of a REFUSED arm on a plan, or a mid-day leg, whose cushion asked for energy (requiredExtraKwh above 0)
 * and that carries no other line note (no line force-charge, no envelope note): nothing is armed to hold its floor+cushion line.
 * The line is named as the armed push of such a night names it ("the floor+cushion line is 31.3%": floorCushionLinePct, one
 * decimal); with no figure, unnumbered. `whose`: "tonight's" (notify.buildNightChargeMessage), "this leg's" (the mid-day push).
 * Nothing in it says the line is above anything, so a line in (49, 50] needs no other words.
 * ★★ On a CUSHION-ONLY plan (plan.cushionOnly: the solar basis refused, as with the Cores dark) the armed push calls the same figure
 * "the 33.3% line" — but it defines it in that sentence ("the 33.3% line is the 16% reserve floor plus 4 h of islanded backup load
 * at the window close": cushionOnlyPushText's 'charge' form). The refused push states only the short basis ("Outage cushion only;
 * no solar basis (…).", the 'short' form), which does not define the line, so this note keeps "floor+cushion line" there too, by
 * design: it names what the line is (the reserve floor plus the outage cushion, as the card's stat sub "floor+cushion 33.3%" does),
 * and the figure is the same one, rounded alike. It follows the basis sentence there, as the armed push's notes do. PURE.
 */
export function refusedCushionLineNote(whose: string, linePct: number | null | undefined): string {
  const n = linePct != null && Number.isFinite(linePct) ? `${Math.round(linePct * 10) / 10}% ` : '';
  return ` NOTE: nothing is armed to hold ${whose} ${n}floor+cushion line — residual risk remains.`;
}

/* ── the legs a mid-day text names ────────────────────────────────────────── */

/** The 10:00–15:00 cost leg as the evening announces it. */
export interface MiddayCostText {
  windowStartMs: number;
  windowEndMs: number;
  /** The level the write drives the pool to (nightChargeAdvisor.chargeLevelPct). */
  levelPct: number | null;
  /** The reserve the 10:00 write sets (T_mid). */
  reservePct: number | null;
  /** The expected draw (statedBuyKwh); null ⇒ no energy figure. */
  expectedKwh: number | null;
  /** The worst case the plan is sized on — the labelled sizing basis only. */
  buyKwh: number | null;
  /** The window closes before the level is reached (chargeIsWindowBound). */
  toward: boolean;
  /** Charge Now rides the leg: switched on just in time to reach `levelPct`, or (v1.200.0, A5) for the outage line the
   *  leg's force-charge is armed for (`lineAskPct`), whatever the stated level. (A5 final 2) A leg expected to draw nothing
   *  (the reserve-hold shape) names it by `lineAskPct` alone: armed for the line (`linePct`), not expected to start. */
  forceCharge: boolean;
  /** The plan calls for a charge (its worst case reaches the minimum buy). */
  charges: boolean;
  basisComplete: boolean;
  /** v1.196.0 — on an incomplete basis, the gate that refused the plan (plan.basisBlockedBy), as the
   *  overnight "no plan tonight" push states it. null/omitted ⇒ the basis sentence alone. */
  basisBlockedBy?: string | null;
  cushionShortfall: boolean;
  /** v1.200.0 — the plan's cushionShortfallCause (the 50% reserve envelope); absent ⇒ the caps alone. */
  cushionShortfallCause?: 'envelope' | 'envelope+caps';
  /** v1.200.0 (A5) — the outage line's ask the leg's force-charge is armed for (the plan's forceChargeLine.askPct), and
   *  what its own walk cannot hold (nightChargeAdvisor.lineNotHeldOf). Absent ⇒ nothing armed / held. */
  lineAskPct?: number;
  lineNotHeld?: LineNotHeld;
  /** v1.205.0 (review) — beside `lineNotHeld` 'lateStart': the leg's own start is inside the at-open allowance (the plan's
   *  cushionLateStartAtOpen). Absent ⇒ the words name the window's charge (nightForceCharge.lateStartAllowanceWords). */
  lateStartAtOpen?: true;
  /** v1.200.0 (Fix7 review 1) — beside `lineAskPct`: the outage line itself (the plan's forceChargeLine.linePct, its
   *  cushionLineSocPct), the number the words give the line, round1 as the overnight clause gives it — never the ask ⌈L⌉.
   *  v1.205.1 — and, on a leg with no ask, beside an envelope cause: the line its "no force-charge carries it on this leg" note is
   *  worded by (lineOverReserveText: a line at or below 50 is above the 49% the panel holds). Absent ⇒ the 50% form, as before. */
  linePct?: number;
  /** ★★★ v1.205.1 — the leg's floor+cushion line where its cushion asked for energy (the record's ShadowLegSummary
   *  cushionAskedLinePct): what a refused cycle's push says nothing is armed to hold (refusedCushionLineNote). Absent ⇒ none said. */
  cushionAskedLinePct?: number;
}

/** The overnight outage-backup leg as the evening announces it (reserve only). */
export interface MiddayBackupText {
  windowStartMs: number;
  windowEndMs: number;
  reservePct: number | null;
  expectedKwh: number | null;
  buyKwh: number | null;
  cushionShortfall: boolean;
  /** v1.200.0 — the plan's cushionShortfallCause (the 50% reserve envelope); absent ⇒ the caps alone. */
  cushionShortfallCause?: 'envelope' | 'envelope+caps';
  /** v1.200.0 (A5) — as MiddayCostText's (a backup leg is never armed: absent). */
  lineAskPct?: number;
  lineNotHeld?: LineNotHeld;
  /** ★★ v1.205.1 — beside an envelope cause: the backup leg's outage line (the record's cushionLineSocPct), which its "no force-charge
   *  carries it on the backup leg" note is worded by, as the overnight envelope note is (lineOverReserveText: a line at or below 50 is above
   *  the 49% the panel holds, not the 50% it accepts). Absent ⇒ the 50% form, as before. */
  linePct?: number;
}

/** What the evening's mid-day notice is told. */
export interface MiddayAnnounceInput {
  /** When the notice is written (the evening job, ~21:30). */
  nowMs: number;
  /** The write mode: 'advisory' writes nothing; 'supervised' and 'auto' arm. */
  mode: 'advisory' | 'supervised' | 'auto';
  cost: MiddayCostText;
  /** The backup leg, when it ARMS (or would, in advisory mode); null otherwise. */
  backup: MiddayBackupText | null;
  /** The on-peak period after the cost window (its start and end), null when the tariff has none. */
  onPeak: { startMs: number; endMs: number | null } | null;
  /** When the cost leg is refreshed (its window open − 30 min); v1.228.0 — null on a leg that gets no refresh: none is then promised. */
  refreshAtMs: number | null;
  /** When each leg's write fires — the cancel deadline (the window open − APPLY_LEAD_MS). */
  costApplyAtMs: number;
  backupApplyAtMs: number | null;
  /** When the cost leg's restore falls due (min(window close, on-peak − 1 h)). */
  costRestoreAtMs: number;
  /** A write mode refused the cycle: why (armCycle's words). The push then names no write. */
  refused: string | null;
  /** ★★★ v1.228.0 — THE CHARGE RUNS: the evening job armed this cost leg, alone. The push then names the weekday (it is still read on
   *  the day itself, when "tomorrow" is another day), the limit written to the panel's Charge Now, and what the add-on does tonight.
   *  Absent on the shadow's preview, whose words are as they were. */
  live?: {
    /** The limit Charge Now is given for this charge (nightForceCharge.desiredForceChargeCeilingPct); null: none is named. */
    chargeNowLimitPct: number | null;
    /** The reserve the panel reads now, which stands until the window opens; null: unknown. */
    reserveNowPct: number | null;
    /** The lowest level of the night's own walk without the grid, up to the next night (the backup leg's, sized alone); null: none is named. */
    outageLowPct?: number | null;
    /** v1.229.0 — the outage cushion is 0 hours: nothing above that reserve is kept for an outage, and that is said in place of the level. */
    nothingForOutage?: boolean;
  };
}

const isHeld = (kwh: number | null): boolean => kwh != null && Number.isFinite(kwh) && kwh < NO_CHARGE_EXPECTED_KWH;

/** The backup's push line: "Tonight 11pm–5am, outage backup: reserve held at 50%, about 2 kWh
 *  expected; cancel it separately on the card before 11:00 PM." */
function backupPushLine(b: MiddayBackupText, applyAtMs: number | null, nowMs: number, armed: boolean): string {
  const what = isHeld(b.expectedKwh) ? ', no charge expected'
    : b.expectedKwh != null && Number.isFinite(b.expectedKwh) ? `, ${kwhPhrase(b.expectedKwh)} expected` : '';
  const reserve = b.reservePct != null ? `${Math.round(b.reservePct)}%` : '—';
  const cancel = armed && applyAtMs != null ? `; cancel it separately on the card before ${phxClock(applyAtMs)}` : '';
  return `${dayTextCap(dayWord(b.windowStartMs, nowMs))} ${spanText(b.windowStartMs, b.windowEndMs)}, outage backup: `
    + `reserve ${armed ? 'held' : 'hold recommended'} at ${reserve}${what}${cancel}.`;
}

/** The labelled sizing-basis line: the islanded worst case each leg is sized on. */
function sizingBasisLine(cost: MiddayCostText, backup: MiddayBackupText | null): string {
  const parts: string[] = [];
  if (cost.buyKwh != null && Number.isFinite(cost.buyKwh) && cost.charges) parts.push(`~${Math.round(cost.buyKwh * 10) / 10} kWh for the daytime charge`);
  if (backup?.buyKwh != null && Number.isFinite(backup.buyKwh)) parts.push(`~${Math.round(backup.buyKwh * 10) / 10} kWh for the outage backup`);
  return parts.length === 0 ? ''
    : ` Sizing basis (the islanded worst case the plan is sized on, not the expected charge): ${parts.join(', ')}.`;
}

/**
 * The 21:30 push for a winter mid-day cycle (plan §5). PURE.
 *   Title: "Charge plan: charging to ~90% tomorrow 10am–3pm, about 34 kWh"
 *   Body:  "Tomorrow (Thu) 10am–3pm, APS super off-peak: charging the backup pool to ~90%, about
 *           34 kWh of grid energy expected. The plan is refreshed with the morning solar forecast at
 *           9:30 AM; it can only lower or cancel this charge. SUPERVISED: at 10:00 AM the backup
 *           reserve is held at 50% and Charge Now switches on just in time; both are restored at
 *           3:00 PM, before the 4–7pm on-peak. Cancel from the charge card before 10:00 AM tomorrow."
 *   then the backup line (when it arms), the cushion note, and the labelled sizing-basis line.
 * Shapes: a charge; a reserve held with no charge expected; advisory (recommended, nothing armed);
 * refused (nothing armed, and why — and no outage backup tonight); a daytime hold (the backup line
 * alone, or nothing); no plan (an incomplete basis).
 */
export function buildMiddayPlanMessage(i: MiddayAnnounceInput): NotifyMessage {
  const base = { severity: 'info' as const, dedupId: 'night_charge_plan' };
  const c = i.cost;
  const now = i.nowMs;
  const span = spanText(c.windowStartMs, c.windowEndMs);
  const day = dayWord(c.windowStartMs, now);
  const weekday = phxParts(c.windowStartMs).weekday;
  const when = `${i.live != null ? weekday : dayText(day)} ${span}`;
  const lead = i.live == null && typeof day === 'string'
    ? `${dayTextCap(day)} (${phxParts(c.windowStartMs).weekdayShort}) ${span}, APS super off-peak`
    : i.live != null ? `${weekday} ${span}, super off-peak` : `${dayTextCap(day)} ${span}, APS super off-peak`;
  const supervised = i.mode !== 'advisory' && i.refused == null;
  // v1.200.0 — keyed on the cause: the caps note where a leg's SIZING fell short, the envelope note where a
  // leg's line is above the 50% the panel accepts as a reserve and no force-charge carries it. (A5) A cost leg with a
  // line ask is ARMED: its note says what its own walk cannot hold (lineNotHeld), never "no force-charge carries it" —
  // and, the kind lost (a record from before it), that it runs and the line is not claimed (keyed on the ask, not the
  // reason, L4). A leg with no ask reads as before, byte for byte.
  const capsShort = (l: { cushionShortfall: boolean; cushionShortfallCause?: string } | null | undefined): boolean =>
    l != null && l.cushionShortfall && l.cushionShortfallCause !== 'envelope';
  // ★★ v1.205.1 — worded by the named leg's own line (lineOverReserveText), as the overnight envelope note is: a line at or below 50 is
  // above the 49% the panel holds the pool at, never the 50% it accepts (49.00-50.00 on the fixture year: refusedNotesArmedYear.test.ts);
  // above 50, or with no figure (a record from before it), word for word. Each leg by its OWN line, never the other leg's.
  const notCarried = (which: 'this leg' | 'the backup leg'): string =>
    ` NOTE: the outage line is above ${lineOverReserveText((which === 'this leg' ? c.linePct : i.backup?.linePct) ?? Infinity, 'accepts')} and no force-charge carries it on ${which} — residual risk remains.`;
  // ★★★ v1.205.0 (review) — a REFUSED cycle arms nothing: a leg with a line ask then says once that nothing is armed to carry its
  // line (beside the 49% the panel holds for a line in (49, 50], as the overnight refusedEnvelopeNote names it) — never what an armed
  // leg's walk cannot hold, which states a close its unarmed charge does not make.
  const armedNote = (l: { cushionShortfallCause?: string; lineNotHeld?: LineNotHeld; lateStartAtOpen?: true; linePct?: number }): string =>
    i.refused != null ? ` NOTE: this leg's outage line is above ${lineOverReserveText(l.linePct ?? Infinity, 'accepts')}, and nothing is armed to carry it — residual risk remains.`
    : l.lineNotHeld === 'closeUnder' ? " NOTE: on the median load this leg's pool is expected to close under its outage line — residual risk remains."
      : l.lineNotHeld === 'aboveFull' ? " NOTE: this leg's outage line is above a full pool, so no charge can hold it — residual risk remains."
        : l.lineNotHeld === 'nearFull' ? " NOTE: this leg's outage line is within 10 points of a full pool, so the force-charge cannot hold it with its usual margin — residual risk remains."
        // v1.205.0 — held on the median walk, not with the at-open allowance.
        : l.lineNotHeld === 'lateStart' ? ` NOTE: on the median load this leg's pool is expected to close too close to its outage line to allow for ${lateStartAllowanceWords(l.lateStartAtOpen)} — residual risk remains.`
          : l.cushionShortfallCause != null
            ? ` NOTE: this leg's outage line is above the ${RESERVE_WRITE_MAX_PCT}% the panel accepts as a reserve; its force-charge runs, but the plan does not claim the line — residual risk remains.`
            : '';
  // ★★★ v1.205.1 — refused, a cost leg with no line ask and no envelope note of its own, whose cushion asked for energy
  // (cushionAskedLinePct), says once that nothing is armed to hold its floor+cushion line, as the overnight refused push does: before
  // the backup leg's note, as an armed leg's note is. Never on a cycle that arms.
  const unheldCushion = i.refused != null && c.lineAskPct == null && c.cushionShortfallCause == null && c.cushionAskedLinePct != null
    ? refusedCushionLineNote("this leg's", c.cushionAskedLinePct) : '';
  const shortNote = (capsShort(c) || capsShort(i.backup)
    ? ' NOTE: charge/pool limits prevent fully meeting the cushion — residual risk remains.' : '')
    + (c.lineAskPct != null
      ? armedNote(c) + (i.backup?.cushionShortfallCause != null ? notCarried('the backup leg') : '')
      : unheldCushion + (c.cushionShortfallCause != null || i.backup?.cushionShortfallCause != null
        ? notCarried(c.cushionShortfallCause != null ? 'this leg' : 'the backup leg') : ''));
  const backupLine = i.backup != null ? ` ${backupPushLine(i.backup, i.backupApplyAtMs, now, supervised)}` : '';
  if (!c.basisComplete) {
    // v1.196.0 — what refused the plan, as the overnight push says it (notify.buildNightChargeMessage).
    const blocked = c.basisBlockedBy ? `: ${c.basisBlockedBy}` : '';
    return {
      ...base,
      title: `Charge plan: no plan for ${when}`,
      body: `No charge plan for ${when} — the forecast/telemetry basis is incomplete${blocked}, so nothing will be charged. `
        + '(This confirms the evening job ran; the reserve floor is unchanged.)',
    };
  }
  if (i.refused != null) {
    const write = i.mode === 'auto' ? 'the write' : 'the supervised write';
    return {
      ...base,
      title: `Charge plan: ${dayText(day)}'s ${span} charge NOT armed`,
      body: `The plan for ${when} calls for a ${isHeld(c.expectedKwh) ? 'reserve hold' : 'charge'}, but ${write} was not armed — ${i.refused}. `
        + `The add-on will not charge ${dayText(day)}${i.backup != null ? `, and there is no outage backup ${dayText(dayWord(i.backup.windowStartMs, now))} because ${i.refused}` : ''}.${shortNote}`,
    };
  }
  if (!c.charges) {
    if (i.backup == null) {
      return {
        ...base,
        title: `Charge plan: hold — no charge ${when}`,
        body: `No daytime charge is needed ${when}, and the outage backup is not needed tonight. Nothing will be charged.${shortNote}`,
      };
    }
    return {
      ...base,
      title: `Charge plan: outage backup ${windowText(i.backup.windowStartMs, i.backup.windowEndMs, now)}; no charge ${when}`,
      body: `No daytime charge is needed ${when}.${backupLine}${shortNote}${sizingBasisLine(c, i.backup)}`,
    };
  }
  const reserve = c.reservePct != null ? `${Math.round(c.reservePct)}%` : '—';
  const refresh = i.refreshAtMs != null
    ? ` The plan is refreshed with the morning solar forecast at ${phxClock(i.refreshAtMs)}; it can only lower or cancel this charge.` : '';
  // v1.228.0 — a charge that runs: what the add-on does until then, said beside it.
  const tonight = i.live == null ? ''
    : ` On ${phxParts(now).weekday} night the add-on charges nothing and leaves the backup reserve ${i.live.reserveNowPct != null ? `at ${Math.round(i.live.reserveNowPct)}%` : 'as it is'}.`
      + (i.live.outageLowPct != null ? ` Even if the grid were lost overnight, the battery is projected to stay at or above ~${Math.floor(i.live.outageLowPct)}% until ${weekday} night; an unplanned car charge would lower that.`
        : i.live.nothingForOutage === true ? ' Nothing above that reserve is held for an outage (Outage Cushion Hours is 0).' : '');
  const restore = `${phxClock(i.costRestoreAtMs)}${i.onPeak != null && i.onPeak.endMs != null ? `, before the ${onPeakSpanText(i.onPeak.startMs, i.onPeak.endMs)} on-peak` : ''}`;
  const cancel = ` Cancel from the ${i.live != null ? 'night-charge card on the panel' : 'charge card'} before ${phxClock(i.costApplyAtMs)} ${i.live != null ? `on ${phxParts(i.costApplyAtMs).weekday}` : dayText(dayWord(i.costApplyAtMs, now))}.`;
  if (isHeld(c.expectedKwh)) {
    // v1.200.0 (A5 final 2) — a leg the line force-charge is armed on (lineAskPct) is armed here too (armFromPlan's
    // lineRides, whatever the expected draw), and the actuator switches Charge Now on if the sun falls short: named, armed and
    // not expected to start, as the overnight held line clause says it (notify.buildNightChargeMessage). No ask: as before.
    // (Fix7 review 1) The line's number is the line's (linePct, round1), as that clause and the rationale give it, not the
    // ask ⌈L⌉ (up to a point higher); a record without it names the line unnumbered.
    const armedLine = c.lineAskPct != null
      ? `, and Charge Now is armed for the ${c.linePct != null ? `${Math.round(c.linePct * 10) / 10}% ` : ''}outage line (not expected to start); both are restored at ${restore}`
      : `; it is restored at ${restore}`;
    const tail = supervised
      ? ` SUPERVISED: at ${phxClock(i.costApplyAtMs)} the backup reserve is held at ${reserve}${armedLine}.${cancel}`
      : ' Advisory only — the add-on will NOT charge.';
    return {
      ...base,
      title: `Charge plan: ${supervised ? 'reserve held' : 'reserve hold recommended'} at ${reserve} ${when} — no charge expected`,
      body: `${lead}: ${supervised ? 'holding' : 'recommended: hold'} the backup reserve at ${reserve} as a floor; no charge is expected.`
        + `${refresh}${tail}${backupLine}${shortNote}${sizingBasisLine(c, i.backup)}`,
    };
  }
  const to = c.toward ? 'toward' : 'to';
  const level = c.levelPct != null ? pctText(c.levelPct) : '—';
  const figure = c.expectedKwh != null && Number.isFinite(c.expectedKwh) ? kwhPhrase(c.expectedKwh) : null;
  const fc = c.forceCharge
    ? i.live?.chargeNowLimitPct != null
      ? `, and Charge Now, with its limit at ${Math.round(i.live.chargeNowLimitPct)}%, switches on just in time; all of it is set back at ${restore}.`
      : ` and Charge Now switches on just in time; both are restored at ${restore}.`
    : `; it is restored at ${restore}.`;
  const tail = supervised
    ? ` SUPERVISED: at ${phxClock(i.costApplyAtMs)} the backup reserve is held at ${reserve}${fc}${cancel}`
    : ' Advisory only — the add-on will NOT charge.';
  return {
    ...base,
    title: `Charge plan: ${supervised ? `charging ${to} ${level}` : `charge ${to} ${level} recommended`} ${when}${figure ? `, ${figure}` : ''}`,
    body: `${lead}: ${supervised ? 'charging' : 'recommended: charge'} the backup pool ${to} ${level}`
      + (c.toward ? ', as far as the window can deliver' : '')
      + (figure ? `, ${figure} of grid energy expected.` : '.')
      + `${tonight}${refresh}${tail}${backupLine}${shortNote}${sizingBasisLine(c, i.backup)}`,
  };
}

/** ★★★ v1.228.0 — the evening's push with the sentence that says why no daytime charge was planned (middayEvening.ts); with none, the
 *  very message it was given. PURE. */
export function fallbackNoted(msg: NotifyMessage, line: string | null | undefined): NotifyMessage {
  return line == null || line === '' ? msg : { ...msg, body: `${msg.body} ${line}` };
}

/** v1.228.0 — the name of a daytime charge on the status route ("Tuesday 10am–3pm"), as its push has it: the card's banner says it. Absent for an
 *  overnight one. PURE. */
export function daytimeLegStatus(leg: { windowKind?: ChargeWindowKind | null; windowStartMs: number | null; windowEndMs: number | null }): { daytimeWhen?: string } {
  return leg.windowKind === 'super_off_peak' && leg.windowStartMs != null && leg.windowEndMs != null ? { daytimeWhen: weekdayWindowText(leg.windowStartMs, leg.windowEndMs) } : {};
}

/**
 * v1.228.0 — A NIGHT'S TEXT, SAID OF A DAYTIME CHARGE. The pushes for what goes wrong with a charge are written for a night: "Tonight's planned
 * charge", "The night-charge for 2026-12-28", which is the evening it was planned on. Of a daytime charge the same text names it by its window
 * ("The Tuesday 10am–3pm charge") and speaks of today. An overnight charge's message is handed back untouched. PURE.
 */
export function noticeOfLeg(
  leg: { windowKind?: ChargeWindowKind | null; day: string | null; windowStartMs: number | null; windowEndMs: number | null },
  msg: NotifyMessage,
): NotifyMessage {
  if (leg.windowKind !== 'super_off_peak' || leg.windowStartMs == null || leg.windowEndMs == null) return msg;
  const when = weekdayWindowText(leg.windowStartMs, leg.windowEndMs);
  const words: ReadonlyArray<readonly [string, string]> = [
    [`The night-charge for ${leg.day}`, `The ${when} charge`],
    [`The morning restore for ${leg.day}`, `The restore after the ${when} charge`],
    ['The post-window restore of backupReserveSoc to', `After the ${when} charge, the restore of the backup reserve to`],
    ['and buys grid power rather than discharging the pack.', 'and can buy grid power instead of discharging the pack.'], // a pool the day has filled carries the house down to it
    [`the ${leg.day} night charge`, `the ${when} charge`],
    [`for ${leg.day}`, `for the ${when} charge`],
    ['so the night charge leaves', 'so the add-on leaves'],
    ["Tonight's", "Today's"], ["tonight's", "today's"], [' tonight', ' today'],
  ];
  const said = (t: string): string => words.reduce((s, [night, day]) => s.split(night).join(day), t);
  return { ...msg, title: said(msg.title), body: said(msg.body) };
}

/**
 * v1.228.0 — THE SPOKEN CRITICAL FOR A DAYTIME CHARGE WHOSE RESTORE THE CLOUD REFUSES ('refused') OR THE PANEL DOES NOT TAKE ('notTaken'), English and the
 * Spanish second pass; null for an overnight charge, whose own words stand. A night's say "The house will buy grid power instead of using the battery".
 * At three in the afternoon the pool may be well over the raised reserve, and the battery carries the house until it is down to that; or on its way up
 * from it, and the grid does: the panel gives the house back only some twenty points above. So no level is named: "at 50 percent or below" was said
 * of a pool of 65 % with the house on the grid. PURE.
 */
export function daytimeRestoreSpoken(
  leg: { windowKind?: ChargeWindowKind | null; windowStartMs: number | null; windowEndMs: number | null },
  o: { kind: 'refused' | 'notTaken'; targetPct: number | null; restorePct: number },
): { en: string; es: string } | null {
  if (leg.windowKind !== 'super_off_peak' || leg.windowStartMs == null || leg.windowEndMs == null) return null;
  const span = `${phxSpokenClock(leg.windowStartMs)} to ${phxSpokenClock(leg.windowEndMs)}`;
  const spanEs = spanSpokenEs(leg.windowStartMs, leg.windowEndMs);
  const t = o.targetPct ?? RESERVE_WRITE_MAX_PCT;
  const cost = { en: 'Meanwhile the house can buy grid power instead of using the battery.', es: 'Mientras siga así, la casa puede comprar energía de la red en lugar de usar la batería.' };
  return o.kind === 'refused'
    ? {
      en: `Critical. The backup reserve could not be restored after the ${span} charge. It is stuck at ${t} percent instead of ${o.restorePct} percent. Retries continue. ${cost.en} Check the Power panel.`,
      es: `Alarma crítica. Alarma crítica. No se pudo restablecer la reserva de respaldo después de la carga ${spanEs}. Está fija en ${t} por ciento en lugar de ${o.restorePct} por ciento. `
        + `Los reintentos continúan. ${cost.es} Revise el panel Power.`,
    }
    : {
      en: `Critical. The backup reserve was restored after the ${span} charge but the panel did not accept it. It is stuck at ${t} percent instead of ${o.restorePct} percent. ${cost.en} Check the Power panel.`,
      es: `Alarma crítica. Alarma crítica. La reserva de respaldo se restableció después de la carga ${spanEs} pero el panel no lo aceptó. Está fija en ${t} por ciento en lugar de ${o.restorePct} por ciento. `
        + `${cost.es} Revise el panel Power.`,
    };
}

/* ── the spoken notice ────────────────────────────────────────────────────── */

/** The spoken energy figure: ", about 34 kilowatt hours" / ", unos 34 kilovatios hora". */
function spokenKwh(kwh: number | null): { en: string; es: string } {
  if (kwh == null || !Number.isFinite(kwh)) return { en: '', es: '' };
  const r = Math.round(kwh);
  if (kwh < 1) return { en: ', less than 1 kilowatt hour', es: ', menos de 1 kilovatio hora' };
  return r === 1
    ? { en: ', about 1 kilowatt hour', es: ', alrededor de 1 kilovatio hora' }
    : { en: `, about ${r} kilowatt hours`, es: `, unos ${r} kilovatios hora` };
}

/** A backup at or above this expected draw is spoken as a leg of its own (its window, level and
 *  energy, and its own cancel time); below it, one clause says the reserve is held overnight. */
export const BACKUP_SPOKEN_LEG_KWH = 5;

/** " at 50 percent" / " en el 50 por ciento" — a spoken level, or nothing when there is none: a
 *  placeholder ("—") is never spoken. */
const atPctEn = (v: number | null): string => (v != null ? ` at ${v} percent` : '');
const atPctEs = (v: number | null): string => (v != null ? ` en el ${v} por ciento` : '');

/**
 * The spoken 21:30 notice for a winter mid-day cycle, English and Spanish (plan §5). PURE.
 *   Cost leg only:   "Charge notice. Tomorrow from 10 AM to 3 PM, charging the backup pool to about 90
 *                     percent, about 34 kilowatt hours. Cancel on the Power panel before 10 AM tomorrow."
 *   Backup < 5 kWh:  the same, with "Tonight the reserve is held at 50 percent as outage backup."
 *   Backup ≥ 5 kWh:  "Charge notice. Tonight 11 PM to 5 AM, outage backup to about 50 percent, about 12
 *                     kilowatt hours. Tomorrow 10 AM to 3 PM, toward 90 percent, about 58 kilowatt hours.
 *                     Cancel on the Power panel by 11 PM, or by 10 AM for the daytime charge."
 * "toward" says a window-bound charge (it replaces the window clause in the two-leg shape). The
 * cushion clause is spoken whenever a leg cannot hold the cushion — the audible channel is never
 * quieter about residual risk than the push. Within MAX_SPOKEN_ADVISORY_CHARS always: a shape that
 * would run over drops, in order, the window clause, then the backup's energy figure (or says the
 * backup clause compactly), and the last shape — no energy figure, no window clause, every part a
 * clock, a day word or a whole percentage — is within the bound by construction; none drops a level,
 * a cancel time or the cushion clause. A figure there is not (no level, no reserve on record) is left
 * unsaid, never spoken as a placeholder; the level falls back to the reserve the write holds, as the
 * overnight notice's does. null when nothing is armed (advisory, refused, no plan): nothing is spoken.
 */
export function middaySpokenNotice(i: MiddayAnnounceInput): { en: string; es: string } | null {
  const c = i.cost;
  if (i.mode === 'advisory' || i.refused != null || !c.basisComplete) return null;
  const costArms = c.charges;
  const b = i.backup;
  if (!costArms && b == null) return null;
  const now = i.nowMs;
  const short = c.cushionShortfall || b?.cushionShortfall === true;
  const shortEn = short ? ' Outage cushion not fully met.' : '';
  const shortEs = short ? ' Margen de respaldo no cubierto por completo.' : '';
  const cDay = dayWord(c.windowStartMs, now);
  const cA = phxSpokenClock(c.windowStartMs);
  const cB = phxSpokenClock(c.windowEndMs);
  const cancelAt = phxSpokenClock(i.costApplyAtMs);
  const cancelDay = dayWord(i.costApplyAtMs, now);
  // The level the write drives the pool to; with none on record, the reserve it holds (the overnight
  // notice reads it the same way). Nothing is said for a figure there is not.
  const level = c.levelPct != null ? Math.round(c.levelPct) : c.reservePct != null ? Math.round(c.reservePct) : null;
  const reserve = c.reservePct != null ? Math.round(c.reservePct) : null;
  const held = isHeld(c.expectedKwh);
  const toEn = level != null ? ` ${c.toward ? 'toward' : 'to about'} ${level} percent` : '';
  const toEs = level != null ? ` ${c.toward ? 'rumbo al' : 'hasta cerca del'} ${level} por ciento` : '';
  const ck = spokenKwh(c.expectedKwh);
  const bReserve = b?.reservePct != null ? Math.round(b.reservePct) : null;
  const bDay = b != null ? dayWord(b.windowStartMs, now) : null;
  const bigBackup = b != null && b.expectedKwh != null && Number.isFinite(b.expectedKwh) && b.expectedKwh >= BACKUP_SPOKEN_LEG_KWH;

  /** The cost leg's sentence, opened by its day. */
  const costSentence = (windowClause: boolean): { en: string; es: string } => {
    if (held) {
      return {
        en: `${dayTextCap(cDay)} from ${cA} to ${cB}, the backup reserve is held${atPctEn(reserve)}; no charge is expected.`,
        es: `${dayTextEsCap(cDay)} ${spanSpokenEs(c.windowStartMs, c.windowEndMs)}, la reserva de respaldo se mantiene${atPctEs(reserve)}; no se espera ninguna carga.`,
      };
    }
    const w = windowClause && c.toward && level != null;
    return {
      en: `${dayTextCap(cDay)} from ${cA} to ${cB}, charging the backup pool${toEn}${ck.en}.`
        + (w ? ' The window may fall short of that level.' : ''),
      es: `${dayTextEsCap(cDay)} ${spanSpokenEs(c.windowStartMs, c.windowEndMs)}, se cargarán las baterías de respaldo${toEs}${ck.es}.`
        + (w ? ' La ventana puede quedarse corta.' : ''),
    };
  };
  const cancelCost = {
    en: ` Cancel on the Power panel before ${cancelAt} ${dayText(cancelDay)}.`,
    es: ` Cancele en el panel Power antes de ${esHourArticle(i.costApplyAtMs)} ${cancelAt} ${deDayEs(cancelDay)}.`,
  };

  // v1.228.0 — a charge that runs takes the place of tonight's: who hears only this knows that too.
  const noneTonight = i.live != null ? { en: ' Nothing is charged tonight.', es: ' Esta noche no se carga nada.' } : { en: '', es: '' };
  const candidates: Array<{ en: string; es: string }> = [];
  if (b == null) {
    // The cost leg alone.
    for (const wc of [true, false]) {
      const s = costSentence(wc);
      candidates.push({ en: `Charge notice. ${s.en}${noneTonight.en}${shortEn}${cancelCost.en}`, es: `Aviso de carga. ${s.es}${noneTonight.es}${shortEs}${cancelCost.es}` });
    }
  } else if (!costArms) {
    // The backup alone (the daytime leg holds).
    const bk = spokenKwh(b.expectedKwh);
    const bApply = i.backupApplyAtMs ?? b.windowStartMs;
    for (const withKwh of [true, false]) {
      const k = withKwh && !isHeld(b.expectedKwh) ? bk : { en: '', es: '' };
      candidates.push({
        en: `Charge notice. ${dayTextCap(bDay!)} from ${phxSpokenClock(b.windowStartMs)} to ${phxSpokenClock(b.windowEndMs)}, outage backup: the reserve is held${atPctEn(bReserve)}${k.en}. `
          + `No daytime charge is needed ${dayText(cDay)}.${shortEn} Cancel on the Power panel before ${phxSpokenClock(bApply)}.`,
        es: `Aviso de carga. ${dayTextEsCap(bDay!)} ${spanSpokenEs(b.windowStartMs, b.windowEndMs)}, respaldo: la reserva se mantiene${atPctEs(bReserve)}${k.es}. `
          + `No se necesita carga de día ${dayTextEs(cDay)}.${shortEs} Cancele en el panel Power antes de ${esHourArticle(bApply)} ${phxSpokenClock(bApply)}.`,
      });
    }
  } else if (!bigBackup) {
    // The cost leg, with the backup as one clause (compact last).
    for (const [wc, compact] of [[true, false], [false, false], [false, true]] as const) {
      const s = costSentence(wc);
      const bEn = compact
        ? ` Outage backup ${dayText(bDay!)}: reserve ${bReserve != null ? `at ${bReserve} percent` : 'held'}.`
        : ` ${dayTextCap(bDay!)} the reserve is held${bReserve != null ? ` at ${bReserve} percent` : ''} as outage backup.`;
      const bEs = compact
        ? ` Respaldo ${dayTextEs(bDay!)}: reserva ${bReserve != null ? `al ${bReserve} por ciento` : 'mantenida'}.`
        : ` ${dayTextEsCap(bDay!)} la reserva se mantiene${bReserve != null ? ` en ${bReserve} por ciento` : ''} como respaldo.`;
      candidates.push({
        en: `Charge notice. ${s.en}${bEn}${shortEn}${cancelCost.en}`,
        es: `Aviso de carga. ${s.es}${bEs}${shortEs}${cancelCost.es}`,
      });
    }
  } else {
    // Both legs, each with its window: "toward" carries a window-bound charge.
    const bk = spokenKwh(b.expectedKwh);
    const bApply = i.backupApplyAtMs ?? b.windowStartMs;
    for (const withKwh of [true, false]) {
      const k = withKwh ? bk : { en: '', es: '' };
      const cEn = held
        ? `${dayTextCap(cDay)} ${cA} to ${cB}, reserve held${atPctEn(reserve)}, no charge expected.`
        : `${dayTextCap(cDay)} ${cA} to ${cB}${level != null ? `, ${c.toward ? 'toward' : 'to about'} ${level} percent` : ', charging'}${ck.en}.`;
      const cEs = held
        ? `${dayTextEsCap(cDay)} de ${cA} a ${cB}, reserva${atPctEs(reserve)}, sin carga prevista.`
        : `${dayTextEsCap(cDay)} de ${cA} a ${cB}${level != null ? `, ${c.toward ? 'hacia el' : 'hasta cerca del'} ${level} por ciento` : ', carga'}${ck.es}.`;
      candidates.push({
        en: `Charge notice. ${dayTextCap(bDay!)} ${phxSpokenClock(b.windowStartMs)} to ${phxSpokenClock(b.windowEndMs)}, outage backup${bReserve != null ? ` to about ${bReserve} percent` : ''}${k.en}. `
          + `${cEn}${shortEn} Cancel on the Power panel by ${phxSpokenClock(bApply)}, or by ${cancelAt} for the daytime charge.`,
        es: `Aviso de carga. ${dayTextEsCap(bDay!)} de ${phxSpokenClock(b.windowStartMs)} a ${phxSpokenClock(b.windowEndMs)}, respaldo${bReserve != null ? ` hasta cerca del ${bReserve} por ciento` : ''}${k.es}. `
          + `${cEs}${shortEs} Cancele en el panel Power antes de ${esHourArticle(bApply)} ${phxSpokenClock(bApply)}, o de ${esHourArticle(i.costApplyAtMs)} ${cancelAt} para la carga de día.`,
      });
    }
  }
  /** The last shape, within the bound by construction (no energy figure, no window clause, every
   *  part a clock, a day word or a whole percentage): the level, the cancel time and the cushion
   *  clause are still said. */
  const minimalNotice = (): { en: string; es: string } => {
    const costEn = held ? `reserve held${atPctEn(reserve)}` : level != null ? `${c.toward ? 'toward' : 'to about'} ${level} percent` : 'charging';
    const costEs = held ? `reserva${atPctEs(reserve)}` : level != null ? `${c.toward ? 'hacia el' : 'hasta cerca del'} ${level} por ciento` : 'carga';
    const bApply = b != null ? (i.backupApplyAtMs ?? b.windowStartMs) : null;
    const bEn = b == null ? '' : ` Outage backup ${dayText(bDay!)}${atPctEn(bReserve)}.`;
    const bEs = b == null ? '' : ` Respaldo ${dayTextEs(bDay!)}${atPctEs(bReserve)}.`;
    if (b != null && !costArms) {
      return {
        en: `Charge notice.${bEn}${shortEn} Cancel on the Power panel before ${phxSpokenClock(bApply!)}.`,
        es: `Aviso de carga.${bEs}${shortEs} Cancele en el panel Power antes de ${esHourArticle(bApply!)} ${phxSpokenClock(bApply!)}.`,
      };
    }
    const cancelEn = bigBackup
      ? ` Cancel on the Power panel by ${phxSpokenClock(bApply!)}, or by ${cancelAt} for the daytime charge.`
      : cancelCost.en;
    const cancelEs = bigBackup
      ? ` Cancele en el panel Power antes de ${esHourArticle(bApply!)} ${phxSpokenClock(bApply!)}, o de ${esHourArticle(i.costApplyAtMs)} ${cancelAt} para la carga de día.`
      : cancelCost.es;
    return {
      en: `Charge notice. ${dayTextCap(cDay)} ${cA} to ${cB}, ${costEn}.${bEn}${shortEn}${cancelEn}`,
      es: `Aviso de carga. ${dayTextEsCap(cDay)} de ${cA} a ${cB}, ${costEs}.${bEs}${shortEs}${cancelEs}`,
    };
  };
  candidates.push(minimalNotice());
  const fits = candidates.find((t) => t.en.length + t.es.length <= MAX_SPOKEN_ADVISORY_CHARS);
  return fits ?? candidates[candidates.length - 1];
}

/* ── the morning refresh push ─────────────────────────────────────────────── */

/** What the refresh push is told: the leg as announced, and what the refresh made of it. */
export interface MiddayRefreshText {
  nowMs: number;
  windowStartMs: number;
  windowEndMs: number;
  /** When the evening announced it. */
  announcedAtMs: number | null;
  disposition: 'unchanged' | 'lowered' | 'capped' | 'cancelled' | 'stood';
  announced: { levelPct: number | null; expectedKwh: number | null };
  refreshed: { levelPct: number | null; reservePct: number | null; expectedKwh: number | null };
  /** The level the re-plan asked for when it was capped (above the announced one). */
  neededLevelPct: number | null;
  /** The reserve the re-plan asked for: on a cap that came from the reserve alone (a level at or
   *  under the announced one), what the push says the re-plan called for. Absent: unknown. */
  neededReservePct?: number | null;
  /** The window's P50 PV, last evening and now, kWh (the reason a figure moved, when it did). */
  windowPvKwh: { announced: number | null; refreshed: number | null };
  /** The reserve the panel holds now (a cancel leaves it). */
  reservePct: number | null;
  /** The cancel deadline (the window open − APPLY_LEAD_MS). */
  applyAtMs: number;
  /** A live refresh would push (refreshLeg wouldPush). */
  wouldPush: boolean;
}

/**
 * The morning refresh's push (plan §3.4 step 5): a cancel, a changed written value, a cap, or an
 * expected-kWh move above 25% either way. Never spoken. null when the refresh pushes nothing. PURE.
 *   "Charge plan updated: still ~90% today 10am–3pm, now about 22 kWh (announced last night: about
 *    34 kWh) — the morning solar forecast for the window is higher (~14 kWh, was ~9 kWh). Cancel
 *    from the charge card before 10:00 AM."
 */
export function buildMiddayRefreshMessage(r: MiddayRefreshText): NotifyMessage | null {
  if (!r.wouldPush || r.disposition === 'stood') return null;
  const base = { severity: 'info' as const, dedupId: 'night_charge_plan' };
  const when = windowText(r.windowStartMs, r.windowEndMs, r.nowMs);
  const span = spanText(r.windowStartMs, r.windowEndMs);
  const whenAnnounced = r.announcedAtMs != null ? dayWord(r.announcedAtMs, r.nowMs) : null;
  const announcedWhen = whenAnnounced === 'today' || whenAnnounced === 'tonight' ? 'this evening'
    : whenAnnounced != null ? 'last night' : 'last evening';
  const cancel = ` Cancel from the charge card before ${phxClock(r.applyAtMs)}.`;
  if (r.disposition === 'cancelled') {
    return {
      ...base,
      title: `Charge plan updated: ${dayText(dayWord(r.windowStartMs, r.nowMs))}'s ${span} charge is cancelled`,
      body: `The morning re-plan needs no charge ${when}, so the charge announced ${announcedWhen} is cancelled: nothing will be written`
        + `${r.reservePct != null ? `, and the reserve stays at ${r.reservePct}%` : ''}.`,
    };
  }
  const aLevel = r.announced.levelPct != null ? pctText(r.announced.levelPct) : '—';
  if (r.disposition === 'capped') {
    // A cap from the reserve alone — the re-plan's level at or under the announced one, its reserve
    // above the one held — says so: "calls for more (~70%)" beside an announced ~70% is not true.
    const levelAsked = r.neededLevelPct == null || r.announced.levelPct == null || r.neededLevelPct > r.announced.levelPct + 1e-9;
    if (!levelAsked) {
      const held = r.refreshed.reservePct;
      const needR = r.neededReservePct ?? null;
      return {
        ...base,
        title: `Charge plan updated: held at the announced ${aLevel} ${when}`,
        body: `The morning re-plan calls for a higher reserve${needR != null ? ` (${needR}%)` : ''}, but a refresh never raises what was announced: `
          + `${when} stays at ${aLevel}${held != null ? `, with the reserve held at ${held}% from the open` : ''}.${cancel}`,
      };
    }
    return {
      ...base,
      title: `Charge plan updated: held at the announced ${aLevel} ${when}`,
      body: `The morning re-plan calls for more (${r.neededLevelPct != null ? pctText(r.neededLevelPct) : 'a higher level'}), but a refresh never raises an announced charge: `
        + `${when} stays at ${aLevel}.${cancel}`,
    };
  }
  const level = r.refreshed.levelPct != null ? pctText(r.refreshed.levelPct) : '—';
  const now = r.refreshed.expectedKwh != null && Number.isFinite(r.refreshed.expectedKwh)
    ? (isHeld(r.refreshed.expectedKwh) ? 'now no charge expected' : `now ${kwhPhrase(r.refreshed.expectedKwh)}`) : null;
  const was = r.announced.expectedKwh != null && Number.isFinite(r.announced.expectedKwh)
    ? ` (announced ${announcedWhen}: ${isHeld(r.announced.expectedKwh) ? 'no charge expected' : kwhPhrase(r.announced.expectedKwh)})` : '';
  const pvA = r.windowPvKwh.announced;
  const pvR = r.windowPvKwh.refreshed;
  const pv = pvA != null && pvR != null && Number.isFinite(pvA) && Number.isFinite(pvR) && Math.abs(pvR - pvA) >= 0.5
    ? ` — the morning solar forecast for the window is ${pvR > pvA ? 'higher' : 'lower'} (~${Math.round(pvR)} kWh, was ~${Math.round(pvA)} kWh)`
    : ' — re-planned on the morning solar forecast';
  if (r.disposition === 'lowered') {
    return {
      ...base,
      title: `Charge plan updated: now ${level} ${when}${now ? `, ${now.replace(/^now /, '')}` : ''}`,
      body: `Lowered to ${level} ${when} (announced ${announcedWhen}: ${aLevel})${now ? `, ${now}` : ''}${was}${pv}.`
        + `${r.refreshed.reservePct != null ? ` The reserve is held at ${r.refreshed.reservePct}% from the open.` : ''}${cancel}`,
    };
  }
  return {
    ...base,
    title: `Charge plan updated: still ${aLevel} ${when}${now ? `, ${now}` : ''}`,
    body: `Still ${aLevel} ${when}${now ? `, ${now}` : ''}${was}${pv}.${cancel}`,
  };
}

/* ── the summary at the restore ───────────────────────────────────────────── */

/** What the mid-day summary is told, from the leg's record at its restore. */
export interface MiddaySummaryText {
  windowStartMs: number;
  windowEndMs: number;
  targetPct: number | null;
  restorePct: number;
  /** When the restore was accepted. */
  restoredAtMs: number;
  expectedKwh: number | null;
  forceCharge: ForceChargeNightOutcome | null;
  /** When Charge Now was switched off, and why (nightForceCharge's off reason). */
  forceChargeOffAtMs: number | null;
  forceChargeOffReason: string | null;
  /** v1.228.0 — it was switched on, and the panel has not read it off. Nothing may be said then as if it were off. 'ordered': its OFF went once and waits
   *  for its reading, as after every stop; 'unconfirmed': none was accepted, or it had to be sent again. */
  forceChargeStillOn?: 'ordered' | 'unconfirmed';
  onPeak: { startMs: number; endMs: number | null } | null;
  /** v1.228.0 — 'setBack': the reserve was set back outside the add-on (nightChargeActuator.reserveReading). */
  ended: 'window' | 'cancelled' | 'gridLoss' | 'setBack';
  /** v1.189.0 (review) — the restore read back (default: "restored"), or was sent and acknowledged
   *  with no readback yet (nightChargeActuator.restoreSummaryDue). */
  restore?: RestoreSummaryKind;
  /** v1.228.0 — the pool at the close beside the level announced. Absent: nothing is said of it. */
  close?: MiddayClose | null;
  /** v1.228.1 — the reserve write was acknowledged and the panel never read it back: that is said, never "held". */
  writeUnread?: boolean;
}

/** v1.228.0 — how a daytime charge closed: the pool as the panel reads it when the summary goes (null: no fresh reading), whether that is too late to be
 *  the close's, the level announced and whether it was announced as one the window ends short of, and the judgement a night gets (notify.lowFinish). */
export interface MiddayClose { poolPct: number | null; readLate: boolean; announcedPct: number | null; windowBound: boolean; low: boolean }

const pct1 = (v: number): number => Math.round(v * 10) / 10;

/** v1.228.0 — of a charge that ended early while the panel still reads Charge Now on: its OFF was refused, or is not carried out yet. "Charge Now was
 *  switched off at 2:06 PM, and nothing more is charged" went out at that minute, and it charged for a quarter of an hour more. An order that went a minute
 *  ago is the ordinary course (a lost grid, a cancel), and is told as that. */
function stillOnText(o: Pick<MiddaySummaryText, 'forceChargeStillOn' | 'forceChargeOffAtMs'>): string | null {
  if (o.forceChargeStillOn == null) return null;
  return o.forceChargeStillOn === 'ordered' && o.forceChargeOffAtMs != null
    ? `Charge Now was ordered off at ${phxClock(o.forceChargeOffAtMs)}; once the panel reads it off, nothing more is charged before the next evening plan.`
    : 'Charge Now is not confirmed off yet: it is ordered off again until the panel reads it off, and after that nothing more is charged before the next evening plan.';
}

/** v1.228.0 — the same after a charge that ran to its close: what stands in the summary's sentence for "switched off at 3:00 PM"; null once it reads off. */
function stillOnAtClose(o: Pick<MiddaySummaryText, 'forceChargeStillOn' | 'forceChargeOffAtMs'>): string | null {
  if (o.forceChargeStillOn == null) return null;
  return o.forceChargeStillOn === 'ordered' && o.forceChargeOffAtMs != null ? `was ordered off at ${phxClock(o.forceChargeOffAtMs)}`
    : 'is not confirmed off yet (it is ordered off again until the panel reads it off)';
}

/** The level Charge Now was to stop at was reached: read by its software stop, or at the close. Then all that can be missing is a readback of its slots. */
function reachedItsLevel(o: Pick<MiddaySummaryText, 'forceCharge' | 'forceChargeOffAtMs' | 'forceChargeOffReason' | 'close'>): boolean {
  const fc = o.forceCharge;
  if (fc == null || fc.kind === 'none' || fc.stopPct == null) return false;
  return (o.forceChargeOffAtMs != null && o.forceChargeOffReason === 'target')
    || (o.close?.poolPct != null && !o.close.readLate && o.close.poolPct >= fc.stopPct);
}

/** v1.228.0 — the close in the summary's words, after what Charge Now did. PURE. */
function middayCloseWords(c: MiddayClose | null | undefined): string {
  if (c == null) return '';
  const a = c.announcedPct != null && Number.isFinite(c.announcedPct) ? pct1(c.announcedPct) : null;
  const named = a == null ? '' : c.windowBound ? `; the notice said the window would close before ~${a}%` : `, against the ~${a}% announced`;
  if (c.poolPct == null || !Number.isFinite(c.poolPct)) return `; the pool was not read at the close (no fresh panel reading)${named}`;
  return c.readLate ? `; the pool reads ${pct1(c.poolPct)}% now, past the window's close${named}` : `; the pool read ${pct1(c.poolPct)}% at the close${named}`;
}

/** v1.228.1 — a charge whose reserve write the panel never read back, and whose close shows nothing worse: the summary's lead and title, and the web
 *  card's words, by night (notify.nightChargeMorningAccount) and by day (middayCloseFlag). */
export const WRITE_UNREAD_FLAG = { lead: 'closed without its reserve write read back', title: 'reserve write never read back' } as const;

/**
 * v1.228.0 — WHAT WENT WRONG WITH A DAYTIME CHARGE: the summary's title and lead, and the web card's words; null when nothing did, or when a person ended
 * it (a cancel, the reserve set back). A night's judgement (notify.nightChargeMorningAccount): a charge that closed far under the level announced, or
 * whose Charge Now never ran, read "completed" on the phone and on the card. PURE.
 */
function middayCloseFlag(o: MiddaySummaryText): { flag: string; lead: string } | null {
  if (o.ended === 'gridLoss') return { flag: 'stopped (grid lost)', lead: 'stopped' };
  const c = o.close;
  if (o.ended !== 'window' || c == null) return null;
  const fc: ForceChargeNightOutcome = o.forceCharge ?? { kind: 'none', expectedLeg: false };
  const there = reachedItsLevel(o);
  // A level above the reserve was announced: Charge Now was to reach it.
  const wanted = c.announcedPct != null && c.announcedPct > (o.targetPct ?? RESERVE_WRITE_MAX_PCT);
  if (fc.kind === 'neverStarted' && wanted && !there) return { flag: 'Charge Now did not run', lead: 'closed without Charge Now' };
  if (fc.kind === 'failed' && fc.partialSlots != null && fc.partialSlots.length > 0) {
    return { flag: `Charge Now not applied on slot(s) ${fc.partialSlots.join(', ')}`, lead: 'closed with Charge Now not applied on every slot' };
  }
  if (fc.kind === 'failed' && !there) return { flag: 'Charge Now did not take effect', lead: 'closed without Charge Now' };
  if (fc.kind === 'failed' || (fc.kind === 'unconfirmed' && !there)) return { flag: 'Charge Now not confirmed', lead: 'closed with Charge Now not confirmed' };
  if (c.low) return { flag: `fell short (${pct1(c.poolPct!)}% at the close, ~${pct1(c.announcedPct!)}% announced)`, lead: 'fell short of the level announced' };
  return o.writeUnread === true ? { flag: WRITE_UNREAD_FLAG.title, lead: WRITE_UNREAD_FLAG.lead } : null; // v1.228.1
}

/** v1.228.0 — the summary, and what went wrong in a few words for the web card (null: nothing), as the overnight account has them. PURE. */
export function middayChargeAccount(o: MiddaySummaryText): { message: NotifyMessage; closeFlag: string | null } {
  return { message: buildMiddayChargeSummary(o), closeFlag: middayCloseFlag(o)?.flag ?? null };
}

/**
 * The summary of a mid-day leg, sent when its reserve is restored (plan §5). PURE.
 *   "Charge (Thu 10am–3pm) completed: reserve held at 50%, Charge Now switched off at ~90% at 2:41 PM;
 *    the reserve was restored to 16% at 3:00 PM, before the 4–7pm on-peak."
 * The expected figure rides only an account of the legs it counts, as the overnight summary's does
 * (notify.buildNightChargeMorningSummary); a cancel or a grid-loss stop is not a completed charge.
 */
export function buildMiddayChargeSummary(o: MiddaySummaryText): NotifyMessage {
  const base = { severity: 'info' as const, dedupId: 'night_charge_actuation' };
  const label = `Charge (${phxParts(o.windowStartMs).weekdayShort} ${spanText(o.windowStartMs, o.windowEndMs)})`;
  const raised = `${o.targetPct ?? '—'}%`;
  // v1.189.0 (review) — "restored" only once the restore read back; before it, sent and acknowledged.
  const acked = o.restore === 'acknowledged';
  const ackedText = '(the EcoFlow cloud acknowledged it), and the panel has not read it back yet';
  const titleRestore = acked ? `reserve restore to ${o.restorePct}% sent` : `reserve restored to ${o.restorePct}%`;
  const stillOn = stillOnText(o);
  const unread = o.writeUnread === true ? `the reserve write to ${raised} never read back` : null; // v1.228.1 — the night's words
  if (o.ended === 'setBack') {
    const off = stillOn != null ? `. ${stillOn}`
      : `${o.forceChargeOffAtMs != null ? `, Charge Now was switched off at ${phxClock(o.forceChargeOffAtMs)}` : ''}, and nothing more is charged before the next evening plan.`;
    return {
      ...base,
      title: `${label}: ended — the reserve was set back to ${o.restorePct}%`,
      body: `${label} ended: the backup reserve was set back to ${o.restorePct}% outside the add-on (the EcoFlow app, or the panel itself) while the charge held it at ${raised}`
        + off
        + (acked ? ` The restore to ${o.restorePct}% was sent as well ${ackedText}.` : ''),
    };
  }
  if (o.ended !== 'window') {
    const cancelled = o.ended === 'cancelled';
    return {
      ...base,
      title: `${label}: ${cancelled ? 'cancelled' : 'stopped (grid lost)'} — ${titleRestore}`,
      body: `${label} ${cancelled ? 'was cancelled after the write' : 'stopped: the grid was lost during the window'}: `
        + (acked
          ? `${unread ?? `the reserve was held at ${raised}`}; the restore to ${o.restorePct}% was sent ${ackedText}. ${stillOn ?? 'Nothing more is charged before the next evening plan.'}`
          : `${unread != null ? `${unread}; the reserve` : `the reserve, held at ${raised},`} is restored to ${o.restorePct}%`
            + (stillOn != null ? `. ${stillOn}` : ' and nothing more is charged before the next evening plan.')),
    };
  }
  // v1.228.0 — only of a restore that came before it: one the panel refused until the evening did not.
  const before = o.onPeak != null && o.onPeak.endMs != null && o.restoredAtMs < o.onPeak.startMs ? `, before the ${onPeakSpanText(o.onPeak.startMs, o.onPeak.endMs)} on-peak` : '';
  const restored = acked
    ? `the restore to ${o.restorePct}% was sent at ${phxClock(o.restoredAtMs)}${before} ${ackedText}.`
    : `the reserve was restored to ${o.restorePct}% at ${phxClock(o.restoredAtMs)}${before}.`;
  const held = isHeld(o.expectedKwh);
  const fc: ForceChargeNightOutcome = o.forceCharge ?? { kind: 'none', expectedLeg: false };
  const figureFits = fc.kind === 'none' ? fc.expectedLeg === false : fc.kind === 'ran' && fc.expectedLeg === true;
  const figure = unread == null && o.expectedKwh != null && Number.isFinite(o.expectedKwh) && !held && figureFits ? ` (${kwhPhrase(o.expectedKwh)} expected)` : '';
  const reserve = unread ?? (held ? `the reserve was held at ${raised} as a floor (no charge was expected)` : `reserve held at ${raised}`);
  const close = middayCloseWords(o.close);
  const flagged = middayCloseFlag(o);
  let what: string;
  if (fc.kind === 'none') {
    what = `${reserve}${figure}${close}; ${restored}`;
  } else {
    const stop = fc.stopPct != null && Number.isFinite(fc.stopPct) ? `~${Math.round(fc.stopPct * 10) / 10}%` : null;
    const open = stillOnAtClose(o);
    if (fc.kind === 'ran') {
      const off = open != null ? `, and Charge Now ${o.forceChargeOffReason === 'target' && stop ? `reached ${stop}` : `ran${stop ? ` toward ${stop}` : ''}`} and ${open}`
        : o.forceChargeOffAtMs != null
        ? o.forceChargeOffReason === 'target' && stop
          ? `, and Charge Now switched off at ${stop} at ${phxClock(o.forceChargeOffAtMs)}`
          : `, and Charge Now ran${stop ? ` toward ${stop}` : ''} and switched off at ${phxClock(o.forceChargeOffAtMs)}`
        : `, and Charge Now ran${stop ? ` toward ${stop}` : ''}`;
      what = `${reserve}${off}${figure}${close}; ${restored}`;
    } else {
      const failed = fc.kind === 'failed' && fc.partialSlots != null
        ? `was switched ON but did not take effect on slot(s) ${fc.partialSlots.join(', ')}`
        : o.close != null && reachedItsLevel(o) ? 'was switched ON and its readback check failed' // the pool got there: "did not take effect" would deny it
          : 'was switched ON but did not take effect';
      what = `${reserve}; Charge Now${stop ? ` toward ${stop}` : ''} ${fc.kind === 'neverStarted' ? 'never started'
        : fc.kind === 'failed' ? failed : 'was switched ON but the panel never confirmed it'}${open != null ? `, and ${open}` : ''}${close}; ${restored}`;
    }
  }
  return {
    ...base,
    title: `${label}: ${flagged != null ? `${flagged.flag} — ` : ''}${titleRestore}`,
    body: `${label} ${flagged?.lead ?? 'completed'}: ${what} Delivery vs plan scores in the ledger after the cycle ends.`,
  };
}

/* ── the critical page ────────────────────────────────────────────────────── */

/** What the mid-day critical page is told (nightChargeActuator.decideRevertDeadline's page). */
export interface MiddayRevertDeadlineText {
  windowStartMs: number;
  windowEndMs: number;
  stage: 'deadline' | 'onPeak';
  unknown: boolean;
  targetPct: number;
  restorePct: number | null;
  /** The on-peak start ("4:00 PM" is said from it); null when the leg has none on record. */
  onPeakStartMs: number | null;
  /** Charge Now was switched on and its OFF has not read back: the page asks for it too. */
  forceChargeOffOpen: boolean;
  /** A restore of ours will still be sent (nightChargeActuator.revertRetryPending): the push says
   *  the add-on keeps retrying only then. */
  retrying: boolean;
  /** v1.189.0 (review) — none is being sent and one will be once the panel reports again
   *  (nightChargeActuator.revertResendOnReport): the push says what it waits on. */
  resendOnReport?: RevertResendOnReport | null;
}

/**
 * The spoken critical for a mid-day restore that has not read back by its deadline, or by the
 * on-peak start (plan §5), English and the Spanish second pass. PURE.
 *   "Critical. The 10 AM to 3 PM charge could not be confirmed stopped, and on-peak pricing starts at
 *    4 PM. Set the backup reserve to 16 percent and switch Charge Now off in the EcoFlow app."
 * With no live reading it says the stop could not be confirmed; with our target read back it says the
 * reserve still reads it. Within MAX_SPOKEN_ADVISORY_CHARS.
 */
export function middayRevertDeadlineSpoken(o: MiddayRevertDeadlineText): { en: string; es: string } {
  const a = phxSpokenClock(o.windowStartMs);
  const b = phxSpokenClock(o.windowEndMs);
  const r = o.restorePct;
  const toEn = r != null ? `${r} percent` : 'its usual level';
  const toEs = r != null ? `al ${r} por ciento` : 'a su nivel habitual';
  const insteadEs = r != null ? `en lugar del ${r} por ciento` : 'en lugar de su nivel habitual';
  const fcEn = o.forceChargeOffOpen ? ' and switch Charge Now off' : '';
  const fcEs = o.forceChargeOffOpen ? ' y apague Charge Now' : '';
  const peak = o.onPeakStartMs != null ? phxSpokenClock(o.onPeakStartMs) : null;
  const span = `${a} to ${b}`;
  const spanEs = spanSpokenEs(o.windowStartMs, o.windowEndMs);
  // What to do, in full and then compact (the reserve, not "the backup reserve"): a shape that would
  // run over the bound is said in the compact form; the reserve to set and Charge Now never drop.
  const acts = [
    { en: ` Set the backup reserve to ${toEn}${fcEn} in the EcoFlow app.`, es: ` Ajuste la reserva de respaldo ${toEs}${fcEs} en la aplicación EcoFlow.` },
    { en: ` Set the reserve to ${toEn}${fcEn} in the EcoFlow app.`, es: ` Ajuste la reserva ${toEs}${fcEs} en la aplicación EcoFlow.` },
  ];
  const candidates: Array<{ en: string; es: string }> = [];
  for (const [i, act] of acts.entries()) {
    if (o.stage === 'onPeak') {
      if (o.unknown) {
        candidates.push({
          en: `Critical. On-peak pricing has started and the ${span} charge still cannot be confirmed stopped.${act.en}`,
          es: `Alarma crítica. Alarma crítica. La tarifa punta ya comenzó y todavía no se puede confirmar que la carga ${spanEs} se detuvo.${act.es}`,
        });
      } else {
        // The consequence is said in full, then (compact) as a clause.
        candidates.push(i === 0
          ? {
            en: `Critical. On-peak pricing has started and the backup reserve still reads ${o.targetPct} percent instead of ${toEn} after the ${span} charge. `
              + `Meanwhile the house can buy grid power at the peak rate.${act.en}`,
            es: `Alarma crítica. Alarma crítica. La tarifa punta ya comenzó y la reserva de respaldo sigue en el ${o.targetPct} por ciento ${insteadEs} después de la carga ${spanEs}. `
              + `Mientras siga así, la casa puede comprar energía de la red a la tarifa punta.${act.es}`,
          }
          : {
            en: `Critical. On-peak pricing has started and the reserve still reads ${o.targetPct} percent instead of ${toEn} after the ${span} charge; `
              + `the house can buy at the peak rate.${act.en}`,
            es: `Alarma crítica. Alarma crítica. La tarifa punta ya comenzó y la reserva sigue en el ${o.targetPct} por ciento ${insteadEs} tras la carga ${spanEs}; `
              + `la casa puede comprar a tarifa punta.${act.es}`,
          });
      }
      continue;
    }
    const peakEn = peak != null ? `, and on-peak pricing starts at ${peak}` : '';
    const peakEs = peak != null ? `, y la tarifa punta comienza a ${o.onPeakStartMs != null ? esHourArticle(o.onPeakStartMs) : 'las'} ${peak}` : '';
    candidates.push(o.unknown
      ? {
        en: `Critical. The ${span} charge could not be confirmed stopped: the panel is not reporting its reserve${peakEn}.${act.en}`,
        es: `Alarma crítica. Alarma crítica. No se pudo confirmar que la carga ${spanEs} se detuvo: el panel no informa su reserva${peakEs}.${act.es}`,
      }
      : {
        // v1.228.0 — it said "The charge did not stop" of one whose Charge Now had gone off an hour before: what stands is the reserve.
        en: `Critical. The backup reserve still reads ${o.targetPct} percent instead of ${toEn} after the ${span} charge${peakEn}.${act.en}`,
        es: `Alarma crítica. Alarma crítica. La reserva de respaldo sigue en el ${o.targetPct} por ciento ${insteadEs} después de la carga ${spanEs}${peakEs}.${act.es}`,
      });
  }
  // The last shape, within the bound by construction: what to do, and why, in the fewest words.
  candidates.push({
    en: `Critical. The ${span} charge's restore is not confirmed.${acts[1].en}`,
    es: `Alarma crítica. Alarma crítica. No se confirma el fin de la carga ${spanEs}.${acts[1].es}`,
  });
  return candidates.find((t) => t.en.length + t.es.length <= MAX_SPOKEN_ADVISORY_CHARS) ?? candidates[candidates.length - 1];
}

/** The critical push beside the mid-day spoken page. PURE. */
export function buildMiddayRevertDeadline(o: MiddayRevertDeadlineText): NotifyMessage {
  const label = `${phxParts(o.windowStartMs).weekdayShort} ${spanText(o.windowStartMs, o.windowEndMs)}`;
  const to = o.restorePct != null ? `${o.restorePct}%` : 'its usual level';
  const peak = o.onPeakStartMs == null ? ''
    : o.stage === 'onPeak' ? ` On-peak pricing started at ${phxClock(o.onPeakStartMs)}.` : ` On-peak pricing starts at ${phxClock(o.onPeakStartMs)}.`;
  const state = o.unknown
    ? `could not be confirmed: the Smart Home Panel 2 is not reporting its reserve, so the charge's ${o.targetPct}% may still stand.`
    : `has not taken effect: the Smart Home Panel 2 still reads ${o.targetPct}%.`;
  return {
    severity: 'critical',
    dedupId: 'night_charge_revert_deadline',
    title: o.unknown ? `Charge (${label}): reserve restore not confirmed` : `Charge (${label}): reserve still raised`,
    body: `The restore of the backup reserve to ${to} after the ${label} charge ${state}${peak} `
      + 'While the reserve stays raised the panel holds it as its floor, and the house can buy grid power instead of using the battery. '
      + `Set the backup reserve to ${to}${o.forceChargeOffOpen ? ' and switch Charge Now off' : ''} in the EcoFlow app. ${revertRetryText(o.retrying, o.resendOnReport ?? null)}`,
  };
}
