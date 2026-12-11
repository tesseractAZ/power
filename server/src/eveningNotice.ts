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
 * nothing is armed, and the job tries again: the push every minute; the speakers no more often than SPOKEN_NOTICE_RETRY_GAP_MS, and only
 * after an attempt that did not go out. A notice that went out unconfirmed may have been heard: said again, it would repeat a promise
 * nothing armed, so it is not (review of v1.213.0); the card says so instead. On the evening's announcement the card is posted only
 * once the push has gone (notify.sendPushThenCard), so a failed push no longer leaves it reading "armed"; the "not armed yet" card goes
 * up before the spoken attempt and the plan's card is put back once the speakers confirm. A night armed on the speakers alone still owes
 * its push, which is retried to the cutoff. Where the speakers are the arming channel the broadcast layer replays nothing of the notice
 * (announce's `selfRetried`): a replay the job never hears of could tell the house of a charge that never arms.
 *
 * With NOTIFY_CHANNEL 'none' the speakers are the channel the owner configured, and a notice that went out arms as it did through
 * v1.212.1 (spokenNoticeArms); one that did not go out leaves the evening unarmed at once, as it did.
 *
 * v1.213.1 — a cancel pressed while the evening is announcing its charge is that charge's (armBeingAnnounced, eveningArmCancelled), and
 * the speakers' own replay of the notice is dropped once the charge it announced will not run (spokenReplayStale).
 *
 * In memory only: a restart starts the evening's attempts over. PURE.
 */
import type { NotifyMessage } from './notify.js';

/** The least time between two spoken notices of one evening, while the push keeps failing and none has gone out. */
export const SPOKEN_NOTICE_RETRY_GAP_MS = 15 * 60_000;

/** An attempt due at t runs at the first evening tick from t (60 s apart), after the recompute and the push ahead of the speakers:
 *  by t plus this. What the card promises must hold at both ends. */
export const SPOKEN_ATTEMPT_SLACK_MS = 90_000;

/** One evening whose push failed. */
export interface EveningNotice {
  /** The site day of the evening. */
  day: string;
  /** When the last spoken notice ended (Date.now()); null = none spoken yet. */
  spokenAtMs: number | null;
  /** The last spoken attempt went out and the speakers did not confirm it: it may have been heard (spokenNoticeDue). */
  spokenUnconfirmed: boolean;
  /** The write neither channel announced, as of the last attempt; null once it is armed. */
  undelivered: UndeliveredWrite | null;
  /** The push a night armed on the speakers alone still owes; null = none. */
  pushOwed: NotifyMessage | null;
  /** (review 3) The plan's card a night armed by the push still owes: the push went and the card could not be posted, so an earlier
   *  minute's "not armed yet" card, or yesterday's, stands over an armed night; null = none (owedCardStands). */
  cardOwed: NotifyMessage | null;
}

export interface UndeliveredWrite {
  windowStartMs: number;
  windowEndMs: number;
  /** "Monday 12am–5am", for a window a day or more out (chargeText.farWindowWords); null = tonight's. */
  farWhen: string | null;
}

/** This evening's record, or a fresh one: an earlier evening's never carries over. PURE. */
export function eveningNoticeFor(n: EveningNotice | null, day: string): EveningNotice {
  return n != null && n.day === day ? n : { day, spokenAtMs: null, spokenUnconfirmed: false, undelivered: null, pushOwed: null, cardOwed: null };
}

/** Whether the notice may be spoken now: always beside a push that went (the evening's one notice, as before); where the speakers are
 *  the only channel left (`speakersAlone`: the push failed, or NOTIFY_CHANNEL is 'none'), when none has been spoken this evening, or the
 *  last attempt did not go out and is SPOKEN_NOTICE_RETRY_GAP_MS old. One that went out unconfirmed is never said again. PURE. */
export function spokenNoticeDue(o: { speakersAlone: boolean; spokenAtMs: number | null; spokenUnconfirmed: boolean; nowMs: number }): boolean {
  if (!o.speakersAlone || o.spokenAtMs == null) return true;
  return !o.spokenUnconfirmed && o.nowMs - o.spokenAtMs >= SPOKEN_NOTICE_RETRY_GAP_MS;
}

/** When the next spoken attempt will be made and can play, or null: the speakers are switched off, nothing has been tried yet, the last
 *  attempt went out unconfirmed (spokenNoticeDue), or the attempt would run at or after the cutoff or inside quiet hours (which hold a
 *  medium announcement) — judged over SPOKEN_ATTEMPT_SLACK_MS, the time it can run in. `cutoffAtMs` is the cutoff minute's start. What
 *  the card promises is this and no more. PURE. */
export function nextSpokenNoticeAtMs(o: {
  enabled: boolean; spokenAtMs: number | null; spokenUnconfirmed: boolean; nowMs: number; cutoffAtMs: number; quietAt: (ms: number) => boolean;
}): number | null {
  if (!o.enabled || o.spokenAtMs == null || o.spokenUnconfirmed) return null;
  const t = Math.max(o.nowMs, o.spokenAtMs + SPOKEN_NOTICE_RETRY_GAP_MS);
  const by = t + SPOKEN_ATTEMPT_SLACK_MS;
  return by <= o.cutoffAtMs && !o.quietAt(t) && !o.quietAt(by) ? t : null;
}

/** ★★ The card a hold leaves when NIGHT_CHARGE_NOTIFY_ON_HOLD is off: an earlier attempt's "not armed yet" card would otherwise stand,
 *  promising attempts the job no longer makes. PURE. */
export function eveningNowHoldsMessage(): NotifyMessage {
  return {
    severity: 'info', dedupId: 'night_charge_plan',
    title: "Night-charge: this evening's plan now holds",
    body: "The plan made since the last attempt needs no charge tonight, so it arms nothing and the announcement is not tried again.",
  };
}

/** Whether a spoken notice counts as delivered: the speakers took it AND confirmed it. `verified` false is a dispatch that timed out
 *  (heard or not, nobody knows); a result that says nothing of it is not a confirmation either. PURE. */
export function spokenNoticeConfirmed(a: { ok: boolean; verified?: boolean }): boolean {
  return a.ok === true && a.verified === true;
}

/** Whether a spoken notice arms the night. Standing in for a push that failed: only one the speakers confirmed. With NOTIFY_CHANNEL
 *  'none' (`onlyChannel`), the channel the owner configured: one that went out, as through v1.212.1 — a dispatch that timed out among
 *  them, which Music Assistant's own record shows plays (broadcast.ts, "delivery UNKNOWN"). Left unarmed, the night it had just
 *  announced to the house would stand uncorrected on the only channel there is. PURE. */
export function spokenNoticeArms(a: { ok: boolean; verified?: boolean }, o: { onlyChannel: boolean }): boolean {
  return o.onlyChannel ? a.ok === true : spokenNoticeConfirmed(a);
}

/** Whether the owed push is still worth sending: before the evening's cutoff, and while the arm it announces stands as it was
 *  announced (this evening's own, not cancelled). PURE. */
export function owedPushStands(o: {
  nowMin: number; cutoffMin: number; day: string;
  armed: { day: string | null; cancelled: boolean };
}): boolean {
  return o.nowMin < o.cutoffMin && o.armed.day === o.day && !o.armed.cancelled;
}

/** (review 3) Whether the owed card is still worth posting: while the arm it shows stands as it was announced (this evening's own, not
 *  cancelled), past the cutoff too. A card is silent, so the cutoff that ends the owed push (a phone that buzzes at 3 AM) does not end it,
 *  and until it is up the card left standing says the night is not armed. The caller stops at the day's end. PURE. */
export function owedCardStands(o: { day: string; armed: { day: string | null; cancelled: boolean } }): boolean {
  return o.armed.day === o.day && !o.armed.cancelled;
}

/**
 * What the Home Assistant card says of a write neither channel announced: the plan's own card, corrected in place (its dedupId), because
 * that one was written ahead of the push and says the write is armed. `final`: at the cutoff, when nothing tries again. `priorArmStands`:
 * an earlier evening's arm for the same window will still write (nightChargeActuator.eveningNotArmedReason), so it says nothing of no
 * charge. PURE.
 */
export function eveningUndeliveredMessage(o: {
  farWhen: string | null; priorArmStands: boolean; cutoffText: string; final: boolean;
  /** Not final: the spoken notice is being tried as the card goes up. */
  speakingNow?: boolean;
  /** Not final: when the next spoken attempt can play ("9:46 PM"), from nextSpokenNoticeAtMs; null = none is promised. */
  spokenAgainText?: string | null;
  /** Not final: the last spoken attempt went out unconfirmed, so it may have been heard and is not said again. */
  spokenUnconfirmed?: boolean;
  /** Not final: this minute the plan could not be made (a stale panel, a basis that waits): nothing is tried until it can. */
  deferred?: boolean;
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
      : o.speakingNow === true
        ? `The phone notification failed, so ${state} The spoken notice is being tried now; the phone notification is tried again `
          + `every minute until ${o.cutoffText}.`
        : o.deferred === true
          ? `Neither the phone notification nor the spoken notice is confirmed as delivered, so ${state} `
            + (o.spokenUnconfirmed === true ? 'If the spoken notice was heard, what it said is not armed. The phone notification is tried again '
              : 'The announcement is tried again ')
            + `once this evening's plan can be made, until ${o.cutoffText}.`
          : o.spokenUnconfirmed === true
            ? `The phone notification failed and the speakers did not confirm the spoken notice, so ${state} If the spoken notice was `
              + `heard, what it said is not armed, and it is not said again. The phone notification is tried again every minute until ${o.cutoffText}.`
            : `Neither the phone notification nor the spoken notice is confirmed as delivered, so ${state} `
              + `The phone notification is tried again every minute until ${o.cutoffText}`
              + `${o.spokenAgainText != null ? `, and the spoken notice again at about ${o.spokenAgainText}` : ''}.`,
  };
}

/**
 * ★★★ v1.213.1 — A CANCEL WHILE THE CHARGE IS BEING ANNOUNCED.
 *
 * The evening job makes tonight's arm, announces it (a push and about a minute of speech), and only then puts it on record. Until then the
 * record is an earlier evening's, and the push already says "cancel before 11 PM". A cancel pressed in that minute was set on that earlier
 * record and answered "cancelled"; the job then put tonight's arm on record over it, and the charge ran. It takes a record a cancel can
 * still land on: on a Sunday evening, say, Saturday's arm for the window both evenings share.
 *
 * From the first attempt to the evening's latch the arm is held here (`ArmAnnouncing`), and the cancel route answers for it: tonight's arm
 * goes on record cancelled. The job reads that back (eveningArmCancelled) after each wait, and arms, pushes and speaks nothing more.
 */
export interface ArmAnnouncing<C> {
  /** The site day of the evening. */
  day: string;
  /** The charge cycle the evening is announcing, as it would go on record. */
  cycle: C;
}

/** The cycle a cancel pressed now is for, when the evening is announcing one: today's, and the evening not yet closed (`latchedDay`);
 *  null = the cancel is for the record in place. PURE. */
export function armBeingAnnounced<C>(a: ArmAnnouncing<C> | null, o: { today: string; latchedDay: string | null }): C | null {
  return a != null && a.day === o.today && o.latchedDay !== a.day ? a.cycle : null;
}

/** Whether tonight's charge was cancelled before the evening closed: the record is this evening's own, and cancelled. An earlier evening's
 *  cancelled record is not: the next evening plans and announces afresh. PURE. */
export function eveningArmCancelled(armed: { day: string | null; cancelled: boolean }, today: string): boolean {
  return armed.day === today && armed.cancelled;
}

/** The card an evening cancelled mid-announcement leaves, over one that says the charge is armed, or is still being announced. PURE. */
export function eveningCancelledMessage(o: { farWhen: string | null }): NotifyMessage {
  return {
    severity: 'info', dedupId: 'night_charge_plan',
    title: `Night-charge: ${o.farWhen != null ? `the ${o.farWhen} charge` : "tonight's charge"} is cancelled`,
    body: 'The charge was cancelled on the Power panel, so nothing is armed and the reserve is unchanged.',
  };
}

/** ★★★ v1.213.1 — why the speakers' own replay of the evening notice must not be said (broadcast.announce's `replayStale`), or null: the
 *  charge it announced was cancelled, or is no longer the one on record; or less than SPOKEN_ATTEMPT_SLACK_MS is left before the time it
 *  gives to cancel by (an ordinary play ends inside it; a slow one, or one tried again in-call, may not). Read when the replay would run, never when it is scheduled: the evening's first
 *  attempt is still playing then, and nothing is on record. PURE. */
export function spokenReplayStale(o: {
  day: string; cancelByMs: number; nowMs: number;
  armed: { day: string | null; cancelled: boolean };
}): string | null {
  if (o.armed.day !== o.day) return 'the charge it announced is not the one on record';
  if (o.armed.cancelled) return 'the charge it announced has been cancelled';
  return o.nowMs + SPOKEN_ATTEMPT_SLACK_MS > o.cancelByMs ? 'it could end after the time it gives to cancel by' : null;
}
