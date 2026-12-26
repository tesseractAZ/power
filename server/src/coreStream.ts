/**
 * v1.221.0 — A DEVICE'S OWN STREAM AS THIS PROCESS HEARS IT, and a Core's unit percent as that stream carries it.
 * Written by the store (snapshot.ts, DeviceSnapshot.stream), read by the SoC ladders' stand-in (ladderFeed.ts
 * coreStreamPercent). Pure functions on plain data.
 *
 * ONE WRONG PERCENT IS NOT A READING. A Core sends its percent when it changes, so the percent a message carries stands
 * until the next message that carries one; and the projection it could be compared with is written by that same message.
 * With the Core's REST quota failing, one message of 0 % stood beside nothing that contradicted it, the mean of a pool
 * of three fell by a third, and a rung was spoken for a pool twenty points above it. The other way, one message of
 * 100 %, put right a second later, raised the stand-in at once and re-armed the rungs under it, and a critical was
 * spoken again a minute and a half after. So a percent is TAKEN (`soc`) only when something bears it out:
 *   - it stands no more than STREAM_STEP_PCT from the one last taken in the same run of messages: a pool Core moves a
 *     point at a time, and one message may have been lost;
 *   - or it is within CORE_PERCENT_AGREE_PCT of the percent the Core showed just before the message, which a REST body or
 *     an earlier message wrote;
 *   - or it stands no more than that from what the percent message before it carried: the stream has said it twice;
 *   - or a REST body that comes after it shows it within CORE_PERCENT_AGREE_PCT.
 * Until then it is `odd`: kept, and not read, and THE CORE IS NOT READ EITHER: its newest word is not the one last taken.
 * That one stays beside it, and counts again when a REST body with NEW content shows it (`denied`: the odd message was the
 * wrong one). A body served AGAIN denies nothing. With a Core's cloud copy frozen at 21 % and the messages of a few minutes
 * lost, the true 24 % was odd, the frozen body "showed" the 21 again a minute later, and every true percent after it stood
 * further from the 21 still: the Core was counted at 21 % for hours while its pool recharged to 78, and a rung was spoken
 * for a pool fourteen points above it.
 */
import { SHP2_READBACK_STALE_MS } from './shp2Membership.js';

/** HOW FAR TWO SHOWINGS OF A CORE'S PERCENT MAY STAND APART AND BE ONE READING: one point. A REST body is a few seconds
 *  older than the stream, so around a change the two sit one step apart (in the add-on's history a Core's percent never
 *  went there and back by more than one point within five minutes). Two points apart, one of them is not a reading of
 *  now, and which one cannot be told. */
export const CORE_PERCENT_AGREE_PCT = 1;

/** HOW FAR ONE STREAM MESSAGE MAY MOVE A CORE'S PERCENT AND BE TAKEN BY ITSELF: two points, so that one lost message costs
 *  nothing, and a small Core that falls two points a minute is read throughout. In a pool of three equal Cores that is
 *  under a point of the mean. It is all one wrong message can move: in a pool of ONE Core it can speak a rung two points
 *  early, or, put right a second later, have a rung just spoken said once more. */
export const STREAM_STEP_PCT = 2;

/** A percent a stream message carried, and when it was heard (the store's clock, ms). */
export interface StreamPercent { pct: number; atMs: number }

/**
 * One unbroken RUN of messages: a message that arrives more than SHP2_READBACK_STALE_MS after the one before it (or
 * before it, by a clock set back), and the first of the process, begin a new one, and nothing of the last is carried over.
 *   lastAtMs  the run's newest message;
 *   soc       a Core only: its unit percent as a message of THIS run last carried it and something bore it out. Absent
 *             until then;
 *   odd       a Core only: the percent its newest percent message carried, where nothing has borne it out yet. `denied`: a
 *             REST body with new content has shown the one last taken since, so that one counts again. It is kept even
 *             then: the message after it can say it a second time.
 */
export interface DeviceStream { lastAtMs: number; soc?: StreamPercent; odd?: StreamPercent & { denied?: true } }

/**
 * The stream after ONE MORE MESSAGE at `atMs`. `carried`: the unit percent this message carried (null: none, or not a
 * number); outside 0 to 100 it is no percent. `shownBefore`: what the Core's projection showed just before it. PURE.
 */
export function streamAfterMessage(
  prev: DeviceStream | undefined,
  atMs: number,
  carried: number | null,
  shownBefore: number | null,
): DeviceStream {
  const run = prev != null && atMs >= prev.lastAtMs && atMs - prev.lastAtMs <= SHP2_READBACK_STALE_MS ? prev : null;
  let soc = run?.soc;
  let odd = run?.odd;
  if (carried != null && Number.isFinite(carried) && carried >= 0 && carried <= 100) {
    const step = soc != null && Math.abs(carried - soc.pct) <= STREAM_STEP_PCT;
    const seen = shownBefore != null && Math.abs(carried - shownBefore) <= CORE_PERCENT_AGREE_PCT;
    const twice = odd != null && Math.abs(carried - odd.pct) <= STREAM_STEP_PCT;
    if (step || seen || twice) {
      soc = { pct: carried, atMs };
      odd = undefined;
    } else {
      odd = { pct: carried, atMs };
    }
  }
  return { lastAtMs: atMs, ...(soc ? { soc } : {}), ...(odd ? { odd } : {}) };
}

/** The stream after a REST BODY of the Core, which now shows `shown`: it bears out an odd percent it agrees with; where its
 *  content is new (`isNew`: not the body of before, served again) and it shows the one last taken, it denies the odd one.
 *  It changes nothing else (a body is not a message: it neither begins a run nor keeps one alive). PURE. */
export function streamAfterBody(prev: DeviceStream | undefined, shown: number | null, isNew: boolean): DeviceStream | undefined {
  const odd = prev?.odd;
  if (prev == null || odd == null || shown == null) return prev;
  if (Math.abs(shown - odd.pct) <= CORE_PERCENT_AGREE_PCT) return { lastAtMs: prev.lastAtMs, soc: { pct: odd.pct, atMs: odd.atMs } };
  if (isNew && prev.soc != null && Math.abs(shown - prev.soc.pct) <= CORE_PERCENT_AGREE_PCT) return { ...prev, odd: { ...odd, denied: true } };
  return prev;
}
