/**
 * v1.142.0 — detecting an EcoFlow CLOUD SHADOW on the alarm-path panel.
 *
 * THE DEFECT THIS EXISTS FOR, observed live on two consecutive nights
 * (2026-09-08 and 09-09): the SHP2's `gridWatt` — the grid-presence alarm input —
 * held ONE value for 16.0 min and 14.5 min while the 60 s REST poll returned
 * 200 OK sixteen times in a row. Both windows sat inside an armed night-charge
 * window with 4-7 kW flowing through the panel.
 *
 * Nothing in this add-on was wrong. `setDeviceQuota` replaces the raw map
 * wholesale and re-projects unconditionally; there is no cache, no ETag, no
 * short-circuit anywhere in the REST client. EcoFlow's cloud simply served a
 * stale shadow of a device whose own session had stalled. Our code had no way
 * to notice, and every gating surface stayed green: zero fetch failures,
 * `poll_health = ok`, `/api/health blind:false`.
 *
 * This is the THIRD variant of one family. v1.86.0 closed "asked and FAILED".
 * v1.138.0 closed "never ASKED". This is "asked, answered 200 OK, and handed a
 * stale body" — which neither of those gates can see, because both key on the
 * fetch, and `lastUpdated` is bumped whether or not the payload MOVED.
 * (v1.225.0 — the answer does say which upload of the panel's it is, shp2UploadMark. That tells an OLDER one served again;
 * whether the content moves is still judged by the content, as below.)
 *
 * ── Why the witness is a VECTOR, not a scalar ──
 * The obvious rule — "this value has not changed in N polls" — was measured
 * against this plant and FAILS. `grid_power_home` legitimately holds 0 W for
 * 12.5+ hours on a sunny day, because solar covers the house. A detector built
 * on it could only ever fire falsely, which is precisely what the v1.139.0
 * doorbell deletion exists to prevent.
 *
 * The panel's twelve per-circuit watt readings are a different instrument. Over
 * 1,558 sampled minutes of live history the full twelve-channel vector never
 * held identical for even ONE minute — not once, day or night. Twelve
 * independent analog measurements holding byte-identical is not something a live
 * panel does; it is the signature of a replayed payload.
 *
 * ── Failing open ──
 * If the witness cannot be computed (no circuits in the projection yet, a
 * partial payload, a non-SHP2 device) this returns null and NOTHING is ever
 * judged stale. Absence of a witness is not evidence of a shadow — the same
 * doctrine this codebase states as `fallingEdgeFrozenByEvidence`.
 */
import { createHash } from 'node:crypto';

/** Consecutive byte-identical payloads before the content is called stale. */
export const SHP2_SHADOW_MIN_REPEATS = 5;
/** …and it must have held at least this long, so a fast poll cadence cannot trip it. */
export const SHP2_SHADOW_MIN_MS = 4 * 60_000;

export interface ContentFreshness {
  /** The witness string these repeats are counted against. */
  witness: string;
  /** When this witness was FIRST seen (not when it was last re-seen). */
  firstSeenMs: number;
  /** How many consecutive payloads have carried it. 1 = seen once, i.e. fresh. */
  repeats: number;
}

/**
 * A high-entropy fingerprint of one SHP2 payload, or null if it cannot be formed.
 *
 * Deliberately built from the twelve per-circuit watts PLUS the whole-panel
 * scalars: the scalars alone are low-entropy (see above), and the circuits alone
 * would miss a payload where only the grid reading is replayed.
 */
export function shp2ContentWitness(projection: unknown): string | null {
  const p = projection as {
    kind?: string;
    circuits?: Array<{ ch?: number; watts?: number | null }>;
    gridWatt?: number | null;
    backupBatPercent?: number | null;
    backupRemainWh?: number | null;
  } | undefined;
  if (!p || p.kind !== 'shp2') return null;
  const circuits = p.circuits;
  // No circuit vector means no high-entropy witness. Fail open.
  if (!Array.isArray(circuits) || circuits.length === 0) return null;
  // v1.154.0 re-review — twelve circuits that are ALL unreadable are no witness either.
  // The projection always emits twelve slots, with null watts when the body lacks the
  // per-circuit array, so the check above can never fire for an SHP2; what would remain
  // is the three low-entropy scalars this detector exists NOT to trust.
  if (!circuits.some((c) => c.watts != null)) return null;
  const legs = circuits
    .slice()
    .sort((a, b) => (a.ch ?? 0) - (b.ch ?? 0))
    .map((c) => `${c.ch ?? '?'}:${c.watts ?? 'x'}`)
    .join(',');
  return `${legs}|g=${p.gridWatt ?? 'x'}|b=${p.backupBatPercent ?? 'x'}|r=${p.backupRemainWh ?? 'x'}`;
}

/**
 * v1.225.0 — THE PANEL'S OWN UPLOAD MARK, as the cloud's answer carries it (pd303_mc.uploadMark): a count that goes up with every upload, and
 * the panel's clock then, in seconds. Read on 2026-12-26: an upload every 2.2 s, a new mark at every poll with a new body, eight seconds old
 * at the least. The count does not go on for ever: at that pace this one began in August. Null where either is missing or no whole number
 * above zero: nothing tells such an answer, served again, from a new one. PURE.
 */
export interface UploadMark { index: number; timeS: number }
export function shp2UploadMark(raw: Record<string, unknown>): UploadMark | null {
  const [index, timeS] = [raw['pd303_mc.uploadMark.index'], raw['pd303_mc.uploadMark.time']];
  const isOne = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
  return isOne(index) && isOne(timeS) ? { index, timeS } : null;
}

/**
 * v1.225.0 — WHICH BODY IS THIS? The mark of its upload, and a digest of all it says: the cloud puts its answer together from more than one
 * message of the panel's, so that figures can move under one mark. What the cloud serves again is an answer it has given before, whole.
 * Its FIGURES do not tell that. On a panel with few loads the watts come round every few minutes, and where nothing moves the same figures
 * come at every poll; told by them alone (v1.221.0) the panel's own readings were old ones there, a pool that was read every minute
 * counted as unread, and the night charge was left out. The witness above still judges whether the content MOVES.
 * Of the projection as the body gave it, before the store holds another pool percent over it. A release that gives the projection another
 * field knows none of the bodies on file: its first answers are new ones, as after an upgrade from a version without them. Null without
 * a witness or a mark. PURE.
 */
export function shp2BodyKey(projection: unknown, mark: UploadMark | null): string | null {
  if (mark == null || shp2ContentWitness(projection) == null) return null;
  return `${mark.index}.${mark.timeS}.${createHash('sha256').update(JSON.stringify(projection)).digest('base64url').slice(0, 16)}`;
}
/** The mark in such a key, its count, and its time (ms, the panel's clock). */
const markOf = (key: string): string => key.slice(0, key.lastIndexOf('.'));
const countOf = (key: string): number => Number(key.split('.')[0]);
const uploadedMs = (key: string): number => Number(key.split('.')[1]) * 1000;
/** Its count AND its clock say that the panel sent it before the other: the count begins anew when the panel does, and a clock can be set. */
const sentBefore = (key: string, other: string): boolean => countOf(key) < countOf(other) && uploadedMs(key) < uploadedMs(other);

/**
 * Fold one freshly-received witness into the running state.
 *
 * A null witness RESETS the state rather than extending it: we cannot tell a
 * shadow from a partial payload, so an unmeasurable poll must not accumulate
 * evidence toward "stale".
 */
export function advanceContentFreshness(
  prev: ContentFreshness | undefined,
  witness: string | null,
  nowMs: number,
): ContentFreshness | undefined {
  if (witness == null) return undefined;
  if (!prev || prev.witness !== witness) return { witness, firstSeenMs: nowMs, repeats: 1 };
  return { witness, firstSeenMs: prev.firstSeenMs, repeats: prev.repeats + 1 };
}

/**
 * Has the content stopped moving? Requires BOTH a repeat count and a duration,
 * so neither a burst of fast polls nor a single long gap can assert a shadow.
 */
export function isContentStale(
  f: ContentFreshness | undefined,
  nowMs: number,
  minRepeats: number = SHP2_SHADOW_MIN_REPEATS,
  minMs: number = SHP2_SHADOW_MIN_MS,
): boolean {
  if (!f) return false;
  return f.repeats >= minRepeats && nowMs - f.firstSeenMs >= minMs;
}

/**
 * v1.154.0 — distinct NEW witnesses a latched shadow must show before it clears.
 *
 * THE OBSERVED DEFECT (2026-09-12, pre-dawn): the detector latched and released
 * four times in 87 minutes — 04:10–04:20, 04:24–04:30, 05:17–05:28, 05:32–05:37.
 * The latch side is deliberately slow (5 identical payloads AND 4 minutes); the
 * release side let go on the FIRST payload that differed. Each gap between windows
 * is exactly the 4-minute re-arm time, which is what one refreshed body that the
 * cloud then replayed looks like. For those minutes the alarm path read the
 * panel's grid reading as live.
 *
 * Two distinct new witnesses is sustained movement. A live panel produces a new
 * twelve-channel vector on essentially every poll (1,558 sampled minutes, never
 * one repeat), so a genuine recovery pays about one extra poll. A cloud that
 * serves one refreshed body and then replays it — or alternates between that one and
 * the frozen one — never reaches it. (Two OTHER old bodies in turn do: the store knows
 * them for old ones and keeps the panel's replay state over them, v1.225.0,
 * snapshot.ts setDeviceQuota.)
 */
export const SHP2_SHADOW_CLEAR_DISTINCT = 2;

export interface ShadowLatch {
  /** When the content stopped moving: first sighting of the witness that latched. */
  sinceMs: number;
  /** The witness most recently observed stale while latched. */
  frozenWitness: string;
  /** Distinct witnesses since the latch, a re-latch, or the frozen body's last reappearance; none equal to it. */
  moved: string[];
}

/**
 * Fold one poll into the latch. The LATCH side is exactly `isContentStale`,
 * unchanged; only the RELEASE side gains hysteresis.
 *
 * An unmeasurable poll (no witness) still releases, just as it resets freshness:
 * a partial payload is not evidence of a shadow, and holding a latch on no evidence
 * would turn a degraded response into a standing critical.
 */
export function advanceShadowLatch(
  prev: ShadowLatch | undefined,
  fresh: ContentFreshness | undefined,
  stale: boolean,
  minDistinct: number = SHP2_SHADOW_CLEAR_DISTINCT,
): ShadowLatch | undefined {
  if (stale && fresh) {
    // Latch, or re-latch on a newly frozen body. The onset survives a re-latch:
    // the panel has not been continuously live since it first froze.
    return { sinceMs: prev?.sinceMs ?? fresh.firstSeenMs, frozenWitness: fresh.witness, moved: [] };
  }
  if (!prev) return undefined;
  if (!fresh) return undefined;
  // v1.154.0 review — the frozen body AGAIN is evidence the shadow persists, so the
  // count starts over. A live panel never reproduces its frozen twelve-channel vector.
  if (fresh.witness === prev.frozenWitness) return prev.moved.length > 0 ? { ...prev, moved: [] } : prev;
  if (prev.moved.includes(fresh.witness)) return prev;
  const moved = [...prev.moved, fresh.witness];
  return moved.length >= minDistinct ? undefined : { ...prev, moved };
}

/*
 * v1.188.1 — which bodies are NEW content, for the recorder's freshness gate (heldSamples.ts
 * projectionRecordable). The latch above holds its release until SHP2_SHADOW_CLEAR_DISTINCT
 * distinct new bodies have arrived, so a cloud that serves one refreshed body and then replays it
 * stays latched; but that first refreshed body is a reading. A gate keyed on the latch alone did not
 * write it: a 9-poll replay then left a row gap past the 10-minute integration bridge, and Panel Load,
 * Grid Import (Home) and the circuits lost the energy of the windows inside it.
 *
 * Unlatched, a body is new when its witness differs from the one before. While latched, when it has
 * not been seen since the content froze (the frozen body, a refreshed body replayed, a cloud
 * alternating between cached bodies: none of them new); a live panel's next twelve-channel vector
 * always is. An unmeasurable poll (no witness) is never new.
 */

/** The most witnesses remembered since a latch set (a day of 60 s polls); the oldest go first. */
export const SHP2_LATCH_SEEN_MAX = 1440;

export interface BodySeen {
  /** The previous poll's witness (null: none, or unmeasurable). */
  last: string | null;
  /** Every witness since the content froze (the frozen one first), or null while unlatched. */
  sinceLatch: Set<string> | null;
}

/** Fold one poll's witness into the memory; `latched` is the latch AFTER this poll (advanceShadowLatch). PURE. */
export function advanceBodySeen(
  prev: BodySeen | undefined,
  witness: string | null,
  latched: boolean,
): { seen: BodySeen; isNew: boolean } {
  const last = prev?.last ?? null;
  // A latch sets on a poll that repeats the frozen body, so the set starts with it (added below).
  const sinceLatch: Set<string> | null = latched ? new Set(prev?.sinceLatch ?? []) : null;
  if (witness == null) return { seen: { last: null, sinceLatch }, isNew: false };
  const isNew = witness !== last && !(sinceLatch?.has(witness) ?? false);
  if (sinceLatch) {
    sinceLatch.add(witness);
    while (sinceLatch.size > SHP2_LATCH_SEEN_MAX) sinceLatch.delete(sinceLatch.values().next().value as string);
  }
  return { seen: { last: witness, sinceLatch }, isNew };
}

/** v1.221.0 — for how many of a panel's ANSWERS a body is remembered after it was last served (advanceBodies): an hour of polls. v1.225.0 — one
 *  of before that is told by its mark: sent before the newest one, or late. */
export const SHP2_BODIES_KEPT = 64;

/** v1.225.0 — how long after its upload an answer may come. Later, and it is no word of now: the bound of a reading that is acted on
 *  (shp2Membership.ts SHP2_READBACK_STALE_MS; test/uploadMark.test.ts holds the two equal). */
export const SHP2_LATE_MS = 5 * 60_000;

/** v1.221.0 — a panel's last bodies (v1.225.0 — each by its key, shp2BodyKey): since when each is served, its number in the order of arrival,
 *  and (v1.225.0) the number of the last answer that was it. In the order they were last served, the latest at the end. `lateMs`: how
 *  long after its upload it first came, for one that was late (advanceBodies); its `sinceMs` is that upload, on the host's clock.
 *  `clockMs`: how far that clock was ahead of the panel's then, as far as known. `sentMs`: for one that was not late, its upload on that clock. */
export type BodyArrivals = ReadonlyMap<string, { sinceMs: number; n: number; at: number; clockMs?: number; lateMs?: number; sentMs?: number }>;

/**
 * v1.221.0 — SINCE WHEN IS THIS BODY SERVED, AND HAS A NEWER ONE FOLLOWED IT? The cloud answers a poll with what it has: the
 * same body again, an old one once more after newer ones, or two old ones in turn. None of these is a reading. Compared
 * with the body of the poll before alone, each was one: a panel whose last two bodies were served in turn at 80 % read as
 * fresh for as long as that went on, and its SoC ladder said nothing while the pool ran empty behind it.
 *
 * `sinceMs`: the first arrival of this very body, or `nowMs` for one that is not among the last SHP2_BODIES_KEPT answers (the newest body is known
 * however long ago it was served).
 * `older`: another body has arrived since. Told by the order of arrival and not by the clock, which the host can set back:
 * every true body after that would have read as older than those before it. `n`: its number in that order. `first`: it is
 * not among them, this poll is its first. `isNew`: that, and neither older nor late. `sentMs`: when the panel sent it, as far as known, and its first
 * arrival otherwise. One that came four minutes late is a reading of now, and no answer to what was written to the panel two minutes ago.
 *
 * v1.225.0 — AND WHAT HAS NEVER BEEN SERVED CAN BE OLD AS WELL. The panel uploads every few seconds and is polled once a minute, so the upload
 * the cloud was left with when the panel fell silent is mostly one that no poll has seen; the first answer after an outage said 29 % with
 * the pool at 26 (2026-08-25). Where its count AND its clock say that the panel sent it before the newest body, it is an `older` one.
 * `late`: it came more than SHP2_LATE_MS after its upload. Its time is then that of the upload, on the host's clock. So is the newest one, served
 * again that long after it first came: the copy that the cloud answers with when an outage is over was a reading of now until the replay latch
 * set, four minutes, and the evening's reserve was written over the owner's own on the word of one half an hour old. (One served without a break
 * has set that latch by then: snapshot.ts leaves it to the latch.)
 * The two clocks need not agree. An answer can only come after it was sent, so the one that came with the least delay tells best how far
 * they are apart (`clockMs`; a second a body is given, for clocks that drift). Against the body before it alone, one that was five minutes
 * old itself made ten of the next. But either can be SET, and all that comes after it looks as late as that step was long. So one is
 * not late where the clocks were apart before and agree now (the host's has been put right); and neither is the fifth in a row of a panel
 * that goes on (panelGoesOn).
 * A mark that stands still tells nothing (markStandsStill): a body under the newest one's time is as late as that one is old, and one served again
 * under its mark counts as new. PURE.
 */
export function advanceBodies(prev: BodyArrivals | undefined, key: string, nowMs: number): { bodies: BodyArrivals; sinceMs: number; sentMs: number; n: number; first: boolean; isNew: boolean; older: boolean; late: boolean } {
  type Body = { sinceMs: number; n: number; clockMs?: number; lateMs?: number; sentMs?: number };
  const bodies = new Map<string, Body & { at: number }>(prev);
  const newest = newestBodyNumber(bodies);
  const [newestKey = '', newestBody] = [...bodies].find(([, b]) => b.n === newest) ?? [];
  const known = bodies.get(key);
  const served = known != null && (known.n === newest || markOf(key) !== markOf(newestKey));
  const apartMs = nowMs - uploadedMs(key);
  let body: Body = served ? known : { sinceMs: nowMs, n: newest + 1, clockMs: apartMs };
  if (!served && newestBody != null) {
    const clockMs = newestBody.clockMs ?? sentAtMs(newestBody) - uploadedMs(newestKey); // read from the file: by when it was sent
    const lateMs = uploadedMs(key) === uploadedMs(newestKey) ? nowMs - newestBody.sinceMs : apartMs - clockMs;
    const before = sentBefore(key, newestKey);
    const putRight = Math.abs(clockMs) > SHP2_LATE_MS && Math.abs(apartMs) <= SHP2_LATE_MS;
    const late: Body = { sinceMs: nowMs - Math.max(0, lateMs), n: before ? 0 : newest + 1, clockMs, lateMs };
    const goesOn = panelGoesOn([...[...bodies].slice(1 - SHP2_SHADOW_MIN_REPEATS), [key, late]]);
    if ((before || (lateMs > SHP2_LATE_MS && !putRight)) && !goesOn) {
      body = late;
    } else if (lateMs <= SHP2_LATE_MS) {
      body.clockMs = clockMs + Math.min(lateMs, 1000);
      if (uploadedMs(key) !== uploadedMs(newestKey)) body.sentMs = nowMs - Math.max(0, lateMs);
    }
  }
  const at = Math.max(0, ...[...bodies.values()].map((b) => b.at)) + 1;
  bodies.delete(key); // served now, so the last of them
  bodies.set(key, { ...body, at });
  for (const [k, b] of bodies) if (at - b.at >= SHP2_BODIES_KEPT && b.n < Math.max(newest, body.n)) bodies.delete(k);
  const older = body.n < newest;
  const late = !older && (body.lateMs != null || nowMs - body.sinceMs > SHP2_LATE_MS);
  return { bodies, sinceMs: body.sinceMs, sentMs: sentAtMs(body), n: body.n, first: !served, isNew: !served && body.lateMs == null, older, late };
}

/**
 * v1.225.0 — THE PANEL GOES ON, AND IT IS THE CLOCKS. One of them was set, and every answer since looks late. That is so where the last five in a
 * row were late (SHP2_SHADOW_MIN_REPEATS), each sent after the one before it and yet before that one came, and the fifth is no less late than the
 * first. Old ones that the cloud takes out of its store come in no such order: with the last condition alone the fifth of them passed for one of now
 * every few minutes, and the reserve of the evening before for a change that somebody had made to the night charge. What an outage
 * leaves behind each time it lets go for a moment was sent after that moment before; and a panel that hands in what it had kept is less late with
 * each. One that is no more than SHP2_LATE_MS late is in the row for its count and its clock alone: after a blackout the panel had started anew with
 * its clock an hour behind, and so had the host's. Nothing was late then, every answer was an older one for that hour, and the pool ran from 45 % to
 * nothing without a word.
 * One that was on time is in the row as well where it was as late as this one but for less than a minute. An answer comes some seconds after its upload,
 * or most of a minute: a clock set by almost five minutes puts some over the bound and some under it, no five in a row were late, and a healthy panel went
 * in and out for up to an hour. PURE.
 */
function panelGoesOn(row: ReadonlyArray<readonly [string, Arrival]>): boolean {
  const lateMs = behindMs(row.at(-1)![1]);
  if (row.length < SHP2_SHADOW_MIN_REPEATS || row.some(([, b]) => b.lateMs == null && behindMs(b) <= lateMs - 60_000)) return false;
  const inOrder = row.slice(1).every(([key, b], i) => {
    const [keyBefore, was] = row[i]!;
    return !sentBefore(key, keyBefore) && (was.lateMs! <= SHP2_LATE_MS || sentAtMs(b) < sentAtMs(was) + behindMs(was));
  });
  return inOrder && lateMs > behindMs(row[0]![1]) - 60_000;
}

type Arrival = { sinceMs: number; lateMs?: number; sentMs?: number };
/** When the panel sent a body, on the host's clock and as far as known; and how long after that it first came. PURE. */
const sentAtMs = (b: Arrival): number => b.sentMs ?? b.sinceMs;
const behindMs = (b: Arrival): number => b.lateMs ?? b.sinceMs - sentAtMs(b);

/** v1.225.0 — has another body come under this one's upload time? Then the panel's mark stands still. PURE. */
export function markStandsStill(bodies: BodyArrivals | undefined, key: string): boolean {
  return [...(bodies?.keys() ?? [])].some((k) => k !== key && uploadedMs(k) === uploadedMs(key));
}

/** v1.225.0 — the number of the newest body in the memory (0: it is empty). PURE. */
export function newestBodyNumber(bodies: BodyArrivals | undefined): number {
  return Math.max(0, ...[...(bodies?.values() ?? [])].map((b) => b.n));
}

/** v1.226.0 — the grid word of a panel's newest marked body, the mark of the message it is in (pd303_mc), and when the panel SENT that one: on the host's
 *  clock and as far as known (`sentMs`; its first arrival otherwise). */
export interface GridWord { connected: boolean | null; mark: string; atMs: number }

/**
 * v1.226.0 — HOW OLD IS THE GRID WORD? It is in the message with the upload mark. The pool and the watts come in others and can move while this one
 * stands still: each such body is a new one (advanceBodies), and its grid word is as old as the mark. Asked of a body that is the newest, once it is
 * among `bodies`. `prev` keeps the time where the memory of bodies does not: the same figures once more under one mark count as a new body there, and
 * their first arrival is gone. Two answers in turn, or a load that comes round, and the word was a minute old for as long as that went on. PURE.
 */
export function gridWordAfter(prev: GridWord | undefined, bodies: BodyArrivals, connected: boolean | null): GridWord | undefined {
  const all = [...bodies];
  const newest = all.find(([, b]) => b.n === newestBodyNumber(bodies));
  if (newest == null) return prev;
  const mark = markOf(newest[0]);
  const times = all.filter(([key]) => markOf(key) === mark).map(([, b]) => sentAtMs(b));
  return { connected, mark, atMs: Math.min(...times, ...(prev?.mark === mark ? [prev.atMs] : [])) };
}
/** v1.226.0 — the grid word as the witness file carries it, beside the bodies: where the same figures come round under one mark, their arrivals have lost
 *  the time of the mark, and after a restart a word of long ago was one of now for some minutes. One that is none is left out. PURE. */
export function gridWordFromFile(raw: unknown): GridWord | undefined {
  const { connected, mark, atMs } = (raw ?? {}) as Partial<GridWord>;
  const isOne = (typeof connected === 'boolean' || connected === null) && typeof mark === 'string' && typeof atMs === 'number';
  return isOne ? { connected, mark, atMs } : undefined;
}

/** v1.231.0 — the backup reserve in a panel's newest body, and when the panel SENT that one, as far as known. It is on file with the bodies: after a
 *  restart the cloud can answer with an older one, and that there had been a newer was all that was known of it. */
export interface ReserveWord { pct: number; atMs: number }
export function reserveWordFromFile(raw: unknown): ReserveWord | undefined {
  const { pct, atMs } = (raw ?? {}) as Partial<ReserveWord>;
  return typeof pct === 'number' && typeof atMs === 'number' ? { pct, atMs } : undefined;
}

/** v1.225.0 — the memory of bodies as the witness file carries it, and back. An entry that is not one is left out. Read back they are numbered
 *  anew, 1 for the first that arrived: nothing but that order is asked of the numbers, and one that a damaged file gives as 1e300 has none
 *  after it (one more is the same number), so that every body of the process after it was an old one. That a body was late is not on file:
 *  served again after the restart it is the newest that is known. Of a file with more than SHP2_BODIES_KEPT the last ones are taken, and the
 *  newest wherever it stands: with each restart the hour for which they are remembered begins anew, and the file grew without end.
 *  When the panel SENT a body is on file beside its arrival, where that is known (`sentMs`: one that came no more than SHP2_LATE_MS after
 *  it): a write is confirmed by an answer that was sent after it (SnapshotStore.settingsReadAtMs), and with the arrival alone an answer of
 *  before the write, come some minutes late and served again to a process that had started anew, was one of after it. By that time, too,
 *  the two clocks are held against each other for the first body after the restart (advanceBodies): by the arrival of one that had come
 *  four minutes late, the next counted as sent four minutes later than it was. PURE. */
export function bodiesToFile(bodies: BodyArrivals | undefined): Array<[string, number, number, number?]> {
  return [...(bodies ?? [])].map(([key, b]) => (b.sentMs == null ? [key, b.sinceMs, b.n] : [key, b.sinceMs, b.n, b.sentMs]));
}
/** A body's upload as the file gives it: a time, not after the body's arrival and no more than SHP2_LATE_MS before it (advanceBodies keeps no
 *  other). What is none is left out, and the body is as old as its arrival. PURE. */
const sentOnFile = (sentMs: unknown, sinceMs: number): sentMs is number => typeof sentMs === 'number' && sentMs <= sinceMs && sinceMs - sentMs <= SHP2_LATE_MS;
const onFile = (raw: unknown): Array<[string, number, number, unknown?]> => {
  const isOne = (e: unknown): e is [string, number, number, unknown?] => Array.isArray(e) && typeof e[0] === 'string' && e[0].length > 0
    && Number.isFinite(e[1]) && Number.isInteger(e[2]) && e[2] >= 0;
  const all = Array.isArray(raw) ? raw.filter(isOne) : [];
  const newest = all.reduce((at, e, i) => (at < 0 || e[2] >= all[at]![2] ? i : at), -1);
  return all.filter((_, i) => i === newest || i >= all.length - SHP2_BODIES_KEPT);
};
/** The number that the body with number `n` on file has, read back: how many there are up to it. PURE. */
export function placeOnFile(raw: unknown, n: number): number {
  return onFile(raw).filter((e) => e[2] <= n).length;
}
export function bodiesFromFile(raw: unknown): BodyArrivals {
  const kept = onFile(raw);
  const place = new Map([...kept].sort((a, b) => a[2] - b[2]).map(([key], i) => [key, i + 1]));
  return new Map(kept.map(([key, sinceMs, , sentMs]) => [key, { sinceMs, n: place.get(key)!, at: 0, ...(sentOnFile(sentMs, sinceMs) ? { sentMs } : {}) }]));
}

/** v1.225.0 — since when a panel that has fallen silent has said nothing: since its last body, or, where the cloud had served that one before
 *  or it was a late one, since the last that was neither (DeviceSnapshot.spokeAtMs). Counted from every body, one old answer in an
 *  outage began the fifteen minutes of "Reserve alarm blind" anew. PURE. */
export function panelSilentSinceMs(panel: { lastUpdated: number; spokeAtMs?: number }): number | null {
  return panel.lastUpdated == null ? null : Math.min(panel.lastUpdated, panel.spokeAtMs ?? Infinity);
}

/** v1.223.0 — when this panel's pool was last READ (DeviceSnapshot.poolRead), 0 for never in this process. PURE. */
export function poolReadAtMs(panel: { poolRead?: { atMs: number } }): number {
  return panel.poolRead?.atMs ?? 0;
}
