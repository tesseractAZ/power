/**
 * ★★★ v1.213.0 — THE EVENING ANNOUNCEMENT, WHEN THE PHONE PUSH FAILS (index.ts runNightChargeEveningJobInner).
 *
 * The evening job announces tonight's write on two channels, the push and the speakers, and arms it once EITHER got through: a write
 * nobody was told of must not fire. The push was awaited ahead of the spoken notice with nothing to catch it, so a push that failed
 * skipped the second channel. Every minute to the cutoff the job left the Home Assistant card reading "armed" and armed nothing, and at
 * the cutoff only a log line said so: no spoken notice, no reserve, no charge.
 *
 * Now a failed push on a night with a write to arm goes on to the speakers, and a notice they CONFIRMED arms the night. A dispatch that
 * timed out may have been heard and may not (broadcast.ts, "delivery UNKNOWN"): it is not a confirmation. With neither channel through,
 * nothing is armed, the card is corrected at once, and the job tries again: the push every minute, the speakers no more often than
 * SPOKEN_NOTICE_RETRY_GAP_MS, because an unconfirmed notice may have been heard. A night armed on the speakers alone still owes its
 * push, which is retried to the cutoff.
 *
 * In memory only: a restart starts the evening's attempts over. PURE.
 */
import type { NotifyMessage } from './notify.js';

/** The least time between two spoken notices of one evening, while the push keeps failing and none has been confirmed. */
export const SPOKEN_NOTICE_RETRY_GAP_MS = 15 * 60_000;

/** One evening whose push failed. */
export interface EveningNotice {
  /** The site day of the evening. */
  day: string;
  /** When the last spoken notice ended (Date.now()); null = none spoken yet. */
  spokenAtMs: number | null;
  /** The write neither channel announced, as of the last attempt; null once it is armed. */
  undelivered: UndeliveredWrite | null;
  /** The push a night armed on the speakers alone still owes; null = none. */
  pushOwed: NotifyMessage | null;
}

export interface UndeliveredWrite {
  windowStartMs: number;
  windowEndMs: number;
  /** "Monday 12am–5am", for a window a day or more out (chargeText.farWindowWords); null = tonight's. */
  farWhen: string | null;
}

/** This evening's record, or a fresh one: an earlier evening's never carries over. PURE. */
export function eveningNoticeFor(n: EveningNotice | null, day: string): EveningNotice {
  return n != null && n.day === day ? n : { day, spokenAtMs: null, undelivered: null, pushOwed: null };
}

/** Whether the notice may be spoken now: always beside a push that went (the evening's one notice, as before); beside one that failed,
 *  when none has been spoken this evening or the last is SPOKEN_NOTICE_RETRY_GAP_MS old. PURE. */
export function spokenNoticeDue(o: { pushFailed: boolean; spokenAtMs: number | null; nowMs: number }): boolean {
  return !o.pushFailed || o.spokenAtMs == null || o.nowMs - o.spokenAtMs >= SPOKEN_NOTICE_RETRY_GAP_MS;
}

/** Whether a spoken notice counts as delivered: the speakers took it AND confirmed it. `verified` false is a dispatch that timed out
 *  (heard or not, nobody knows); a result that says nothing of it is not a confirmation either. PURE. */
export function spokenNoticeConfirmed(a: { ok: boolean; verified?: boolean }): boolean {
  return a.ok === true && a.verified === true;
}

/** Whether the owed push is still worth sending: before the evening's cutoff, and while the arm it announces stands as it was
 *  announced (this evening's own, not cancelled). PURE. */
export function owedPushStands(o: {
  nowMin: number; cutoffMin: number; day: string;
  armed: { day: string | null; cancelled: boolean };
}): boolean {
  return o.nowMin < o.cutoffMin && o.armed.day === o.day && !o.armed.cancelled;
}

/**
 * What the Home Assistant card says of a write neither channel announced: the plan's own card, corrected in place (its dedupId), because
 * that one was written ahead of the push and says the write is armed. `final`: at the cutoff, when nothing tries again. `priorArmStands`:
 * an earlier evening's arm for the same window will still write (nightChargeActuator.eveningNotArmedReason), so it says nothing of no
 * charge. PURE.
 */
export function eveningUndeliveredMessage(o: {
  farWhen: string | null; priorArmStands: boolean; cutoffText: string; final: boolean;
}): NotifyMessage {
  const what = o.farWhen != null ? `the ${o.farWhen} charge` : "tonight's charge";
  const state = o.priorArmStands
    ? "this evening's plan is not armed. The charge armed on an earlier evening for the same window still is."
    : o.final ? 'nothing is armed and the reserve is unchanged.' : 'nothing is armed.';
  return {
    severity: 'info', dedupId: 'night_charge_plan',
    title: o.priorArmStands ? `Night-charge: this evening's plan for ${what} ${o.final ? 'was not announced' : 'is not announced yet'}`
      : `Night-charge: ${what} ${o.final ? 'did not arm' : 'is not armed yet'}`,
    body: o.final
      ? `Neither the phone notification nor the spoken notice was confirmed as delivered by ${o.cutoffText}, so ${state}`
      : `Neither the phone notification nor the spoken notice is confirmed as delivered, so ${state} `
        + `The phone notification is tried again every minute until ${o.cutoffText}, and the spoken notice about every ${SPOKEN_NOTICE_RETRY_GAP_MS / 60_000} minutes.`,
  };
}
