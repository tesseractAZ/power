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
 * serves one refreshed body and then replays it — or alternates between two cached
 * bodies — never reaches it.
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

/** v1.221.0 — how many of a panel's last bodies are remembered (advanceBodies): an hour of polls. */
export const SHP2_BODIES_KEPT = 64;

/** v1.221.0 — a panel's last bodies by witness: when each FIRST arrived, and its number in the order of arrival. In the
 *  order they were last served, the latest at the end. */
export type BodyArrivals = ReadonlyMap<string, { sinceMs: number; n: number }>;

/**
 * v1.221.0 — SINCE WHEN IS THIS BODY SERVED, AND HAS A NEWER ONE FOLLOWED IT? The cloud answers a poll with what it has: the
 * same body again, an old one once more after newer ones, or two old ones in turn. None of these is a reading. Compared
 * with the body of the poll before alone, each was one: a panel whose last two bodies were served in turn at 80 % read as
 * fresh for as long as that went on, and its SoC ladder said nothing while the pool ran empty behind it.
 *
 * `sinceMs`: the first arrival of this very body, or `nowMs` for one that is not among the last SHP2_BODIES_KEPT.
 * `older`: another body has arrived since. Told by the order of arrival and not by the clock, which the host can set back:
 * every true body after that would have read as older than those before it. PURE.
 */
export function advanceBodies(prev: BodyArrivals | undefined, witness: string, nowMs: number): { bodies: BodyArrivals; sinceMs: number; older: boolean } {
  const bodies = new Map<string, { sinceMs: number; n: number }>(prev);
  const newest = Math.max(0, ...[...bodies.values()].map((b) => b.n));
  const body = bodies.get(witness) ?? { sinceMs: nowMs, n: newest + 1 };
  bodies.delete(witness); // served now, so the last one to be forgotten
  bodies.set(witness, body);
  while (bodies.size > SHP2_BODIES_KEPT) bodies.delete(bodies.keys().next().value as string);
  return { bodies, sinceMs: body.sinceMs, older: body.n < newest };
}

/** v1.223.0 — a panel AT REST (advanceRounds): for how long it has to have answered without a break, how many different bodies have to
 *  have come round again in that time, and the longest pause between two of its answers that is no break (two missed polls). The longest
 *  replay of a panel in 106 days on record was 16 minutes, and of ONE body. */
export const SHP2_AT_REST_MS = 30 * 60_000;
export const SHP2_AT_REST_BODIES = 3;
export const SHP2_AT_REST_GAP_MS = 3 * 60_000;

/** v1.223.0 — a panel's unbroken run of answers (advanceRounds): since when, the last one, and the bodies that came round again in it,
 *  each with the last time it did. */
export interface BodyRounds { sinceMs: number; lastMs: number; back: ReadonlyMap<string, number> }

/**
 * v1.223.0 — A PANEL AT REST SENDS THE SAME FEW BODIES IN TURN. Its pool stands still and one small load runs on it, so the twelve circuit
 * watts take a handful of values, and each has been sent within the hour. None of them is new by advanceBodies, and "Reserve alarm blind",
 * which ends on a new one, stood for hours over a pool that was read every minute. The cloud serving old bodies looks the same for a
 * while: it is told apart by how long it goes on, and by how many bodies take part (two served in turn is what a replay does).
 *
 * `body`: this poll's, with whether it came ROUND (another body was served since it was last), or null for an answer that shows nothing of
 * this kind: the replay latch is set, the store did not take the pool figure of the body, or it has no witness. Such an answer ends the
 * run, as a pause does and a clock set back. `atRest`: the run is long enough and has enough bodies that came round. PURE.
 */
export function advanceRounds(prev: BodyRounds | undefined, body: { witness: string; cameRound: boolean } | null, nowMs: number): { rounds: BodyRounds | undefined; atRest: boolean } {
  if (body == null) return { rounds: undefined, atRest: false };
  const goesOn = prev != null && nowMs >= prev.lastMs && nowMs - prev.lastMs <= SHP2_AT_REST_GAP_MS;
  const back = new Map([...(goesOn ? prev.back : [])].filter(([, atMs]) => nowMs - atMs < SHP2_AT_REST_MS));
  if (body.cameRound) back.set(body.witness, nowMs);
  const rounds = { sinceMs: goesOn ? prev.sinceMs : nowMs, lastMs: nowMs, back };
  return { rounds, atRest: nowMs - rounds.sinceMs >= SHP2_AT_REST_MS && back.size >= SHP2_AT_REST_BODIES };
}
