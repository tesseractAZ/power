/**
 * Project raw EcoFlow quota maps into compact, UI-ready shapes per product family.
 * Field names below come from probing the user's actual fleet (see /tmp/ecoflow-probe.log).
 */
import { sanitizeDisplayName } from '../logSanitize.js';
import { option } from '../config.js';
import { DPU_MAX_PACKS, SHP2_CIRCUIT_COUNT, SHP2_SOURCE_SLOTS } from '../hwSpec.js';
import { productKind } from '../topology.js';

type Quota = Record<string, unknown>;

const num = (q: Quota, k: string): number | null => {
  const v = q[k];
  if (v === undefined || v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (q: Quota, k: string): string | null => {
  const v = q[k];
  return v == null ? null : String(v);
};

/** SoC quantisation + REST/MQTT cross-sample jitter slack (mirrors gridState.ts's 1.5 %
 *  boundary slack, widened for the cross-field comparison). */
export const BACKUP_POOL_COHERENCE_SLACK_PCT = 5;

/**
 * v0.54.4 — backup-pool coherence gate. `backupBatPer`, `backupFullCap` and
 * `backupDischargeRmainBatCap` all come from the SAME `backupIncreInfo` aggregate, so a
 * healthy reading is self-consistent: `backupBatPer ≈ remain/full × 100` (live: 28 % vs
 * 25497.6/92160 = 27.7 %). On an SHP2 EcoFlow-cloud reconnect the aggregate can momentarily
 * report a stale/zero member while the pool is really fine — 2026-06-21 18:12 fired the whole
 * 50→2 % SoC-alarm cascade + a broadcast off a transient 0.0 %. When the trio is mutually
 * INCONSISTENT (or incomplete) none of it is trustworthy, so we return all-null ("unknown");
 * every consumer (SoC alarm, on-screen reserve alert, runway projection, MQTT, recorder, TUI)
 * already treats null as "no data" and self-heals on the next poll. NB: a perfectly coherent
 * zero — all three reading ~0 together — is indistinguishable from a real empty pool by a
 * stateless check, so the SoC alarm carries a separate single-tick plausibility guard for it.
 */
export function coherentBackupPool(
  pct: number | null,
  fullCapWh: number | null,
  remainWh: number | null,
): { pct: number | null; fullCapWh: number | null; remainWh: number | null } {
  const untrusted = { pct: null, fullCapWh: null, remainWh: null };
  // Need the full trio (and a real capacity) to cross-check; anything missing → untrusted.
  if (pct == null || fullCapWh == null || fullCapWh <= 0 || remainWh == null) return untrusted;
  const derivedPct = (remainWh / fullCapWh) * 100;
  if (Math.abs(pct - derivedPct) > BACKUP_POOL_COHERENCE_SLACK_PCT) return untrusted;
  return { pct, fullCapWh, remainWh };
}

/** v1.221.0 — the REST-schema key of a Core's (Delta Pro Ultra's) unit percent: what its projection's `soc` reads, and
 *  what a stream message must carry to be a reading of that percent (snapshot.ts DeviceSnapshot.stream). */
export const DPU_UNIT_SOC_KEY = 'hs_yj751_pd_appshow_addr.soc';

/** v0.56.0 — grace-hold window for the backup-pool coherence gate. On a brief SHP2 cloud-reconnect
 *  blip the trio reads incoherent for 1–2 ticks; rather than flap the gauge to "unknown" ~10-15×/day,
 *  substitute the LAST coherent trio for up to this long. A SUSTAINED incoherence (real cloud-offline)
 *  outlives the window → falls through to null → the gauge correctly goes unknown. ~3 min is far
 *  longer than a reconnect blip, far shorter than a real outage, and — critically — MUST stay BELOW
 *  the SoC alarm's SLEW_BASELINE_MAX_AGE_MS (10 min) so a hold never makes the alarm baseline stale.
 *  Set to 0 to disable (any elapsed time fails the window check → behaves like before). */
export const BACKUP_POOL_GRACE_HOLD_MS = Math.max(0, Number(process.env.BACKUP_POOL_GRACE_HOLD_MS ?? 180_000));

export interface BackupPoolHold {
  pct: number;
  fullCapWh: number;
  remainWh: number;
  /** wall-clock of the LAST COHERENT reading — the window anchor (NOT refreshed while serving held). */
  atMs: number;
  /** v1.225.0 — the number of the body these figures are of, in the order the panel's bodies arrived (shp2Shadow.ts advanceBodies).
   *  Absent: not known. */
  n?: number;
  /** v1.225.0 — when that body first came, for as long as fewer than POOL_FALL_BODIES say so (the PoolRun it is in). Absent: as many do, or it
   *  cannot be told. */
  aloneSinceMs?: number;
  /** v1.225.0 — when an OLDER body last agreed with these figures: the guard goes on for ten minutes from then as well. */
  agreedAtMs?: number;
  /** v1.225.0 — what the guard refused last while nothing but an older body stood for these figures: the percent, when, and since when its ten
   *  minutes count for a body that says the same again (or what a pool that goes on moving would say by then). Not of one refused beside a
   *  reading of the panel's own that was not ten minutes old: a pool cannot fall or rise that far in the time, so that one was false. */
  refused?: { pct: number; atMs: number; guardMs: number };
  /** v1.225.0 — their window has run out, or they are of before a restart (snapshot.ts loadContentFreshness): the pool reads unknown, and the
   *  next body with a percent is still judged beside them. */
  expired?: true;
  /** v1.225.0 — the number of the body these figures were preferred to (exception (2) below): served again, it says nothing new. */
  aside?: number;
}

/** v1.225.0 — what the store knows of the body that a pool figure comes from (snapshot.ts takePanelBody). */
export interface PoolBodyWorth {
  /** A far fall to its percent is borne out (poolFallBorneOut). */
  fallBorneOut?: boolean;
  /** A newer body has come since this one first did (shp2Shadow.ts advanceBodies). */
  older?: boolean;
  /** Its number in that order, and when it first came. */
  n?: number;
  sinceMs?: number;
  /** It is the newest, and fewer than POOL_FALL_BODIES agree on the pool. */
  alone?: boolean;
}

/* v0.81.0 — coherent-but-implausible SoC slew guard, at the SHARED backup-pool
 * seam. These MIRROR batterySocAlarm.ts's guard constants (kept in sync via the
 * same env var + literals) — see backupPoolWithGraceHold below for why the guard
 * belongs here, not only in the alarm, and for the SYMMETRIC drop/rise gating. A
 * single-tick backup-pool SoC change larger than BACKUP_POOL_MAX_SLEW_PCT from a
 * FRESH held baseline is physically impossible on the ~92 kWh pool (max ~0.5 %/60 s
 * poll) and is a stale-reconnect artifact. A DROP is rejected only from a HEALTHY
 * (>= BACKUP_POOL_HEALTHY_BASELINE_PCT) baseline — never mask a low near the danger
 * zone; a RISE is rejected regardless of baseline health (holding the lower value
 * can only over-alarm, never mask a low). */
// v1.191.0 — read through the option table (config.ts BATTERY_SOC_MAX_DROP_PCT: bare Number, 25 when absent).
export const BACKUP_POOL_MAX_SLEW_PCT = option<number>('BATTERY_SOC_MAX_DROP_PCT');
const BACKUP_POOL_HEALTHY_BASELINE_PCT = 30;
const BACKUP_POOL_SLEW_MAX_AGE_MS = 10 * 60 * 1000;

/* v1.225.0 — A FALL THAT CAME WHILE THE POOL WAS NOT READ. The guard above refuses a far lower percent for ten minutes after
 * the figure it holds, and the age of that figure is the age of the last body that CARRIED it. A panel comes back from an
 * outage with a copy of its last body often enough: that copy made the figure new again, and a pool that had fallen from 80
 * to 9 % in eight hours was shown at 80 for ten more minutes, then held back ten more by the SoC ladder's guard, whose
 * baseline is every percent it is fed. Leaving such a copy out of the count is no cure: then the first body after it is
 * believed whatever it says, and what the cloud sends while a panel registers again is not to be believed singly (on record
 * 44, 17, 57 and 35 % in four bodies, and a coherent zero). So a far fall is believed early where it can be true AND more
 * than one body says it (poolFallBorneOut). A far RISE never is: the lower figure can only alarm too much. */
/** How many different bodies in a row must give the lower percent. */
export const POOL_FALL_BODIES = 3;
/** And over how long at least: three polls of a minute take two; three asked for by hand inside a few seconds do not count. */
export const POOL_FALL_STOOD_MS = 90_000;
/** And how far apart: each of the first three within this of the FIRST of them. A pool that is drained moves half a point a minute; three
 *  false answers on their way back to the true percent (52, 48, 44) agree each with the one before, and bore 44 out. */
export const POOL_FALL_SPREAD_PCT = 3;
/** And how far it moves in a minute at the most. */
const POOL_PACE_PCT = 0.5;
/** The capacity of the same pool: a share of it, far under one Core's (a third of three, a fifth of five). */
const POOL_SAME_CAPACITY = 0.05;
export const samePool = (aWh: number, bWh: number): boolean => Math.abs(aWh - bWh) <= POOL_SAME_CAPACITY * Math.max(aWh, bWh);

/** v1.225.0 — a reading of a panel's pool: when it came, and the capacity its percent was of. */
export interface PoolReading { atMs: number; fullCapWh: number }

/** v1.225.0 — a run of different bodies of one panel, one after the other, that agree on its pool: each within
 *  BACKUP_POOL_COHERENCE_SLACK_PCT of the one before, the first POOL_FALL_BODIES also within POOL_FALL_SPREAD_PCT of the first,
 *  for the same capacity, and no more than ten minutes after it. */
export interface PoolRun {
  /** The figures of the latest. */
  pct: number;
  fullCapWh: number;
  /** The percent of the first. */
  firstPct: number;
  bodies: number;
  firstAtMs: number;
  atMs: number;
  /** The last reading of the pool BEFORE the first of them; null: not known here. */
  before: PoolReading | null;
  /** Since when that reading has been handed on from one single body to the next; with none before it, this run's own beginning. */
  singlesFromMs: number;
}

/**
 * v1.225.0 — the run with one more NEW body (the caller leaves out a repeat, and an old copy served again: they say nothing
 * new). `lastRead`: the pool's last reading before this body. A run begun after a SINGLE body that nothing bore out takes over
 * the reading of before that one: the first body after an outage is a false one often enough, and counted as a reading it
 * would make the outage a minute long. Handed on so for ten minutes at the most: where no two bodies ever agree, each is a run of
 * one, and a reading of hours ago would let the first three that do bear out a fall the minutes before them deny. A clock set back
 * begins a run. PURE.
 */
export function advancePoolRun(prev: PoolRun | null, { pct, fullCapWh }: { pct: number; fullCapWh: number }, nowMs: number, lastRead: PoolReading | null): PoolRun {
  if (prev != null && nowMs >= prev.atMs && nowMs - prev.atMs <= BACKUP_POOL_SLEW_MAX_AGE_MS
    && Math.abs(pct - prev.pct) <= BACKUP_POOL_COHERENCE_SLACK_PCT && samePool(fullCapWh, prev.fullCapWh)
    && (prev.bodies >= POOL_FALL_BODIES || Math.abs(pct - prev.firstPct) <= POOL_FALL_SPREAD_PCT)) {
    return { ...prev, pct, fullCapWh, bodies: prev.bodies + 1, atMs: nowMs };
  }
  const first = { pct, fullCapWh, firstPct: pct, bodies: 1, firstAtMs: nowMs, atMs: nowMs };
  const single = prev != null && prev.bodies === 1 && nowMs >= prev.atMs && nowMs - prev.singlesFromMs <= BACKUP_POOL_SLEW_MAX_AGE_MS;
  return single ? { ...first, before: prev.before, singlesFromMs: prev.singlesFromMs } : { ...first, before: lastRead, singlesFromMs: nowMs };
}

/**
 * v1.225.0 — IS A FALL TO THIS RUN'S PERCENT BORNE OUT? POOL_FALL_BODIES different bodies over POOL_FALL_STOOD_MS give it, the
 * pool had not been read for longer than the guard's ten minutes when the first of them came (a pool read a minute ago cannot
 * have fallen that far; not known: no), and it is a percent of the same capacity as before: with a Core out of the pool the
 * percent is the mean of the others (2026-11-14 23:35: 67 % became 64 with one of three gone). Asked by the store's guard
 * (backupPoolWithGraceHold) and, with the reading (DeviceSnapshot.poolRead), by the SoC ladder's (batterySocAlarm.ts). PURE.
 */
export function poolFallBorneOut(run: PoolRun | null): boolean {
  return run != null && run.bodies >= POOL_FALL_BODIES && run.atMs - run.firstAtMs >= POOL_FALL_STOOD_MS
    && run.before != null && run.firstAtMs - run.before.atMs > BACKUP_POOL_SLEW_MAX_AGE_MS && samePool(run.fullCapWh, run.before.fullCapWh);
}

/** Every one of these is a number in it. */
const given = (o: unknown, keys: string[]): boolean => o != null && keys.every((k) => Number.isFinite((o as Record<string, unknown>)[k]));

/**
 * v1.225.0 — A RESTART CHANGES NOTHING OF WHAT THE NEXT BODY IS JUDGED BY: what is held, and the run, as the witness file gives them back
 * (snapshot.ts loadContentFreshness). With nothing held after one, the first answer was, whatever its age: a copy of 54 % from hours ago kept
 * the panel's own 28 % out for ten minutes, though 29 had been read a minute before the restart; a false zero as the first was believed; and
 * a false 57 %, refused until then, was shown over the true 9 for as long as the cloud served the two in turn. The figures are not shown
 * again (`expired`): the body they are of is not there to be shown with them. `placeOf`: the number that a body on file has now. A time
 * ahead of this host's clock is now. What is damaged is left out. PURE.
 */
export function holdFromFile(v: unknown, placeOf: (n: number) => number, nowMs: number): BackupPoolHold | null {
  if (!given(v, ['pct', 'fullCapWh', 'remainWh', 'atMs'])) return null;
  const { pct, fullCapWh, remainWh, atMs, refused, ...h } = v as BackupPoolHold;
  const hold: BackupPoolHold = { pct, fullCapWh, remainWh, atMs: Math.min(atMs, nowMs), expired: true };
  for (const k of ['n', 'aside'] as const) if (given(h, [k])) hold[k] = placeOf(h[k]!);
  for (const k of ['aloneSinceMs', 'agreedAtMs'] as const) if (given(h, [k])) hold[k] = Math.min(h[k]!, nowMs);
  if (given(refused, ['pct', 'atMs', 'guardMs'])) hold.refused = { pct: refused!.pct, atMs: Math.min(refused!.atMs, nowMs), guardMs: Math.min(refused!.guardMs, nowMs) };
  return hold;
}
export function runFromFile(v: unknown): PoolRun | null {
  const run = v as PoolRun | undefined;
  const whole = given(run, ['pct', 'fullCapWh', 'firstPct', 'bodies', 'firstAtMs', 'atMs', 'singlesFromMs']) && (run!.before === null || given(run!.before, ['atMs', 'fullCapWh']));
  return whole ? run! : null;
}

/**
 * v0.56.0 — apply the grace-hold over the coherence-gated trio. `live` is the freshly-gated result
 * from `coherentBackupPool`; `held` is the last coherent trio we stashed (or null). A held value is,
 * by construction, a previously-COHERENT trio — so it can never reintroduce the incoherent zero
 * v0.54.4 was built to suppress, and feeding the SoC alarm a steady held value cannot cascade.
 *   - live coherent          → publish live, refresh the hold (anchor atMs = nowMs).
 *   - live incoherent, hold within window → publish HELD, carry the SAME hold (atMs unchanged so the
 *                                            window keeps closing — else a sustained outage holds forever).
 *   - live incoherent, hold absent/expired → publish null, DROP the hold (gauge goes unknown). v1.225.0 — figures of a body whose place in
 *                                            the order is known stay in the hold, not shown (`expired`), and every rule below goes on by
 *                                            them, with "unknown" in the place of the figure held. Dropped, the next older body with a
 *                                            percent was shown whole, and 30 % of before it ended a critical 9 %.
 * v1.225.0 — `fallBorneOut`: a far fall to this body's percent is borne out (poolFallBorneOut), so the guard does not refuse
 * it. `older`: a newer body has come since this one first did (shp2Shadow.ts advanceBodies): what is held is not replaced by it, with
 * two exceptions. (1) The figure held is of a body older still, taken by (2). (2) The figure held is of one body or two that no third has borne
 * out in ten minutes, and the older body says LESS:
 * a false 80 % as the panel's last word stayed on show for as long as the cloud went on with the true 9 % of before it. That body is
 * then set `aside` until a new one comes: served by turns with the older ones it was back on show every ten minutes, and each fall from it
 * was announced again. An older body that agrees with what is held (to within the guard's own 25 points) keeps the guard on, and the
 * window open, as it did when it still replaced the figure: without it one false answer after an hour of old copies was believed at
 * once. For a body that says again what was refused so, the ten minutes count from the copy before the first of them (`refused`): a true
 * fall would never be believed while old copies come in between.
 * What is held outlives a restart so, out of sight (holdFromFile).
 */
export function backupPoolWithGraceHold(
  live: { pct: number | null; fullCapWh: number | null; remainWh: number | null },
  held: BackupPoolHold | null,
  nowMs: number,
  windowMs: number = BACKUP_POOL_GRACE_HOLD_MS,
  { fallBorneOut = false, older = false, n, sinceMs, alone = false }: PoolBodyWorth = {},
): {
  out: { pct: number | null; fullCapWh: number | null; remainWh: number | null };
  hold: BackupPoolHold | null;
  source: 'live' | 'held' | 'none';
} {
  const coherent = live.pct != null && live.fullCapWh != null && live.remainWh != null;
  const none = (hold: BackupPoolHold | null) => ({ out: { pct: null, fullCapWh: null, remainWh: null }, hold, source: 'none' as const });
  const keep = (h: BackupPoolHold) => (h.expired ? none(h) : { out: { pct: h.pct, fullCapWh: h.fullCapWh, remainWh: h.remainWh }, hold: h, source: 'held' as const });
  // v1.225.0 — a body that says nothing beside the figures held: an older one than theirs, or the one they were preferred to.
  const spent = held != null && ((older && !(n != null && held.n != null && n > held.n)) || (held.aside != null && n === held.aside));
  const likelier = spent && coherent && held?.aloneSinceMs != null && nowMs - held.aloneSinceMs > BACKUP_POOL_SLEW_MAX_AGE_MS && live.pct! < held.pct; // exception (2) above
  if (held != null && coherent && spent && !likelier) {
    return keep(Math.abs(live.pct! - held.pct) <= BACKUP_POOL_MAX_SLEW_PCT ? { ...held, agreedAtMs: nowMs } : held);
  }
  if (coherent) {
    // v0.81.0 — a coherent read can still be a stale cloud-reconnect ARTIFACT: an
    // internally-consistent pct/remain/full trio that plummets implausibly in one
    // poll (live 2026-07-02: the SHP2 aggregate blipped 44→17→57→35% during a DPU
    // cloud-resync). The coherence gate above can't catch it (all three fields ARE
    // present + consistent). It used to slip through as 'live' → recorded to history
    // AND fed forecast-runtime (which fired a false "1h 21m to reserve" push) — while
    // batterySocAlarm's OWN identical guard correctly rejected it for the SoC ladder.
    // Applying the guard HERE, at the seam every consumer reads, gives the recorder /
    // gauge / forecast the SAME held value the alarm already used — one plausibility
    // guard, not an alarm-only one. It fires only against a FRESH (< max-age) held
    // baseline: a real discharge is gradual and never trips it; a real deep discharge
    // reaches low from an already-low baseline where the DROP half is inactive; and
    // after a genuine long SHP2 offline the held baseline is STALE (> max-age), so a
    // real low-SoC reconnect is HONORED (re-baselined), never masked. `hold` is
    // returned UNCHANGED (atMs not advanced) so a sustained bad value keeps being
    // rejected and it self-heals the instant a real read returns.
    //
    // The guard is SYMMETRIC — it rejects an implausible RISE as well as a drop — but
    // the two directions are gated differently, and that asymmetry is safety-critical:
    //   • DROP (masks a low): allowed to reject ONLY from a HEALTHY baseline
    //     (held.pct ≥ 30). Below the healthy floor we NEVER mask a drop — fail toward
    //     alarming near the danger zone, where a masked low would be an emergency.
    //   • RISE (rejects a high): rejected REGARDLESS of baseline health, no healthy
    //     gate. A > MAX_SLEW rise on the ~92 kWh pool is non-physical (≈1.4 MW), and
    //     holding the LOWER prior value is the conservative direction — it can only
    //     over-alarm, never mask a low. This gate is what stops the v0.81.0 seam
    //     regression an adversarial review found: WITHOUT it, a stale-HIGH cloud
    //     reconnect replay (e.g. the pool genuinely at 8% but the SHP2 backupIncreInfo
    //     replays a coherent 40%) sails through unpoliced (the 8% baseline is below
    //     the healthy floor, so the drop guard is inactive), BECOMES the fresh
    //     "healthy" held, and then arms the drop guard to mask every subsequent REAL
    //     low (6/4/2%) — and because snapshot.ts mutates backupRemainWh through this
    //     seam, that would silence the off-grid runway/floor CRITICAL for up to 10 min
    //     (the last independent low-pool alarm channel).
    // v1.225.0 — the same again. A RISE goes by it only where POOL_FALL_BODIES agree: of two false ones ten minutes apart the second was shown
    // over the 13 % that the older bodies still gave, and the panel's own 9 % after it was refused.
    const movedPct = held?.refused == null ? 0 : (POOL_PACE_PCT * Math.max(0, nowMs - held.refused.atMs)) / 60_000;
    const again = held?.refused != null && Math.abs(live.pct! - held.refused.pct) <= POOL_FALL_SPREAD_PCT + movedPct ? held.refused : null;
    const guardMs = again != null && (live.pct! < held!.pct || !alone) ? again.guardMs : Math.max(held?.atMs ?? -Infinity, held?.agreedAtMs ?? -Infinity);
    if (held != null && !likelier && nowMs - guardMs <= BACKUP_POOL_SLEW_MAX_AGE_MS) {
      const drop = held.pct - live.pct!; // > 0 when live is LOWER than the baseline
      const implausibleDrop = held.pct >= BACKUP_POOL_HEALTHY_BASELINE_PCT && drop > BACKUP_POOL_MAX_SLEW_PCT && !fallBorneOut;
      const implausibleRise = -drop > BACKUP_POOL_MAX_SLEW_PCT; // live is > MAX above baseline
      const byAnOlderOne = nowMs - held.atMs > BACKUP_POOL_SLEW_MAX_AGE_MS; // v1.225.0 — no reading of the panel's own keeps the guard on
      if (implausibleDrop || implausibleRise) return keep(n != null && byAnOlderOne ? { ...held, refused: { pct: live.pct!, atMs: nowMs, guardMs: again?.guardMs ?? guardMs } } : held);
    }
    const hold: BackupPoolHold = { pct: live.pct!, fullCapWh: live.fullCapWh!, remainWh: live.remainWh!, atMs: nowMs };
    if (n != null) hold.n = n;
    if (alone) hold.aloneSinceMs = sinceMs ?? nowMs;
    const aside = likelier ? held?.n : older ? held?.aside : undefined;
    if (aside != null) hold.aside = aside;
    return { out: live, hold, source: 'live' };
  }
  if (held && nowMs - Math.max(held.atMs, held.agreedAtMs ?? -Infinity) <= windowMs) return keep(held);
  return none(held?.n == null ? null : { ...held, expired: true });
}

/**
 * v0.33.0 — derive a Delta Pro Ultra's WHOLE-UNIT battery DC current from its
 * per-pack power. The `hs_yj751_pd_backend_addr.batAmp` register reads only a
 * fraction of the true current (live: ~3–7 A while the packs were delivering
 * ~28 A worth of AC; the ratio isn't even a clean per-pack divisor, so it can't
 * just be scaled). The per-pack `inputWatts`/`outputWatts` ARE accurate — they
 * sum to the unit's AC output — so net battery DC power = Σ(inputWatts) −
 * Σ(outputWatts) and batAmp = that ÷ batVol. Sign matches the register: charging
 * (input dominant) → positive, discharging → negative. Falls back to the raw
 * register only when pack power or batVol is unavailable. This is the series the
 * internal-resistance model reads (`bat_amp`), which the under-read register was
 * skewing ~4–7×.
 */
export function deriveWholeUnitBatAmp(
  packInOut: Array<{ inputWatts: number | null; outputWatts: number | null }>,
  batVol: number | null,
  fallbackAmp: number | null,
): number | null {
  let netW = 0;
  let have = false;
  for (const p of packInOut) {
    if (p.inputWatts != null) { netW += p.inputWatts; have = true; }
    if (p.outputWatts != null) { netW -= p.outputWatts; have = true; }
  }
  if (have && batVol != null && batVol > 1) return Math.round((netW / batVol) * 100) / 100;
  return fallbackAmp;
}

export interface DpuPack {
  num: number;
  soc: number | null;
  soh: number | null;
  actSoh: number | null;        // float SoH (e.g. 98.00781) — more precise than soh integer
  inputWatts: number | null;
  outputWatts: number | null;
  /** v1.186.2 — this pack's in/out watts as the Core's MQTT stream last delivered them, when
   *  that reading is at most STREAM_FLOW_WINDOW_MS old (snapshot.ts). DISPLAY ONLY: the cloud
   *  REST poll replays the last NON-ZERO value of each field, so at a handover to the grid it
   *  re-injects the pre-handover discharge once a minute. A field the stream did not deliver in
   *  the window falls back to the POLLED value here, so no alarm may read it; the alarm path
   *  keeps the raw fields, and its one stream-flow consumer reads streamInputW below. */
  liveFlow?: { inputWatts: number | null; outputWatts: number | null; atMs: number };
  /** v1.187.0 — ALARM INPUT: this pack's inputWatts exactly as the MQTT stream ITSELF last
   *  delivered it, with its arrival time, at any age (never the polled value, never a fallback).
   *  Its one reader, alerts.vdiffKneeChargeW (end-of-charge knee evidence for vdiff-crit), judges
   *  freshness itself (VDIFF_KNEE_STREAM_FRESH_MS) and must fail toward NO charge evidence —
   *  absent or old ⇒ null ⇒ the cell-spread critical keeps only its balancing grace. */
  streamInputW?: { w: number; atMs: number };
  /** v1.221.0 — ALARM INPUT, the pair of streamInputW: this pack's outputWatts exactly as the MQTT stream itself last
   *  delivered it, at any age. Its one reader, gridState.ts coresMeasureDrain, judges the freshness of both itself. The
   *  polled outputWatts cannot be read there: the cloud's REST body replays each pack's last NON-ZERO reading. */
  streamOutputW?: { w: number; atMs: number };
  temp: number | null;
  cycles: number | null;
  remainTimeMin: number | null;
  packSn: string | null;
  // Capacity (single-string mAh). Each pack is 32S1P (~104 V nominal; 32 series
  // cells whose mV sum to packVoltageMv). Wh = mAh × (32 × 3.2 V) / 1000 = mAh × 0.1024.
  // v1.187.19 — fullCapMah is the BMS full-charge capacity, and the pack/Core/pool SoC
  // percent is a fraction of IT (not of designCapMah): the measured runway basis
  // (poolEnergyBasis.ts) is Σ fullCapMah / Σ designCapMah over the panel's connected Cores.
  designCapMah: number | null;
  fullCapMah: number | null;
  remainCapMah: number | null;
  accuChgMah: number | null;    // lifetime mAh charged
  accuDsgMah: number | null;    // lifetime mAh discharged
  // Thermal detail (Celsius — UI converts to Fahrenheit)
  cellTemps: number[];      // 7 cells per pack
  mosTemps: number[];       // 4 MOSFETs
  ptcTemps: number[];       // 4 PTC heaters
  hwBoardTemp: number | null;
  curResTemp: number | null;
  minCellTemp: number | null;
  maxCellTemp: number | null;
  minMosTemp: number | null;
  maxMosTemp: number | null;
  // Per-cell voltage detail (millivolts — UI converts to V).
  // DPU packs report 32 cells (32S1P: 32 series cells whose mV sum to packVoltageMv).
  cellVoltagesMv: number[];
  minCellVoltageMv: number | null;
  maxCellVoltageMv: number | null;
  maxVolDiffMv: number | null;   // BMS-reported (≈ max - min)
  balanceState: number | null;   // 0 = idle, non-zero = balancing (bitmask of which cells)
  packVoltageMv: number | null;  // pack-level vol field
  adBatVoltageMv: number | null; // measured battery vol
  ocvMv: number | null;          // open-circuit voltage (65535 when unknown)
}

export interface DpuProjection {
  kind: 'dpu';
  soc: number | null;
  packCount: number | null;
  packs: DpuPack[];
  pvHighWatts: number | null;
  pvLowWatts: number | null;
  pvTotalWatts: number | null;
  pvHighVolts: number | null;
  pvHighAmps: number | null;
  pvLowVolts: number | null;
  pvLowAmps: number | null;
  pvHighErrCode: number | null;
  pvLowErrCode: number | null;
  acInWatts: number | null;
  acOutWatts: number | null;
  acOutFreq: number | null;
  acOutVol: number | null;
  batVol: number | null;
  batAmp: number | null;
  totalInWatts: number | null;
  totalOutWatts: number | null;
  remainTimeMin: number | null;
  mpptHvTemp: number | null;
  mpptLvTemp: number | null;
  splitPhase: { L11: number | null; L12: number | null; L14: number | null; L21: number | null; L22: number | null };
  sysErrCode: number | null;
  // EcoFlow-provided operating limits (not health alarms — those are internal to the BMS)
  emsParaVolMaxMv: number | null; // EMS parallel-operation pack-voltage ceiling
  emsParaVolMinMv: number | null; // EMS parallel-operation pack-voltage floor
  chgMaxSoc: number | null;       // configured charge ceiling %
  dsgMinSoc: number | null;       // configured discharge floor %
  /** v1.80.0 — task mode (0 default, 1 self-powered, 2 scheduled, 3 TOU). */
  sysWordMode: number | null;
  /** v1.80.0 — this unit's own backup reserve level. */
  sysBackupSoc: number | null;
  /** v1.80.0 — configured AC (C20) input charging power, W. High while grid-charging
   *  on-peak = the Charge Now fingerprint on the unit side. */
  chgC20SetWatts: number | null;
  /** v1.80.0 — configured POWER IN/OUT (5.8kW port) charging power, W. */
  chg5p8SetWatts: number | null;
}

export function projectDpu(q: Quota): DpuProjection {
  const packs: DpuPack[] = [];
  for (let i = 1; i <= DPU_MAX_PACKS; i++) {
    const base = `hs_yj751_bms_slave_addr.${i}.`;
    if (q[`${base}soc`] === undefined && q[`${base}packSn`] === undefined) continue;
    const cellTempsRaw = q[`${base}cellTemp`];
    const mosTempsRaw = q[`${base}mosTemp`];
    const ptcTempsRaw = q[`${base}ptcTemp`];
    const cellVolRaw = q[`${base}cellVol`];
    // OCV often arrives as 65535 (uint16 "unknown" sentinel); normalize to null.
    const rawOcv = num(q, `${base}ocv`);
    const ocvMv = rawOcv != null && rawOcv < 65000 ? rawOcv : null;
    packs.push({
      num: i,
      soc: num(q, `${base}soc`),
      soh: num(q, `${base}soh`),
      actSoh: num(q, `${base}actSoh`),
      inputWatts: num(q, `${base}inputWatts`),
      outputWatts: num(q, `${base}outputWatts`),
      temp: num(q, `${base}temp`),
      cycles: num(q, `${base}cycles`),
      remainTimeMin: num(q, `${base}remainTime`),
      packSn: str(q, `${base}packSn`),
      designCapMah: num(q, `${base}designCap`),
      fullCapMah: num(q, `${base}fullCap`),
      remainCapMah: num(q, `${base}remainCap`),
      accuChgMah: num(q, `${base}accuChgCap`),
      accuDsgMah: num(q, `${base}accuDsgCap`),
      cellTemps: Array.isArray(cellTempsRaw) ? (cellTempsRaw as number[]) : [],
      mosTemps: Array.isArray(mosTempsRaw) ? (mosTempsRaw as number[]) : [],
      ptcTemps: Array.isArray(ptcTempsRaw) ? (ptcTempsRaw as number[]) : [],
      hwBoardTemp: num(q, `${base}hwBoardTemp`),
      curResTemp: num(q, `${base}curResTemp`),
      minCellTemp: num(q, `${base}minCellTemp`),
      maxCellTemp: num(q, `${base}maxCellTemp`),
      minMosTemp: num(q, `${base}minMosTemp`),
      maxMosTemp: num(q, `${base}maxMosTemp`),
      cellVoltagesMv: Array.isArray(cellVolRaw) ? (cellVolRaw as number[]) : [],
      minCellVoltageMv: num(q, `${base}minCellVol`),
      maxCellVoltageMv: num(q, `${base}maxCellVol`),
      maxVolDiffMv: num(q, `${base}maxVolDiff`),
      balanceState: num(q, `${base}balanceState`),
      packVoltageMv: num(q, `${base}vol`),
      adBatVoltageMv: num(q, `${base}adBatVol`),
      ocvMv,
    });
  }
  const pvHigh = num(q, 'hs_yj751_pd_appshow_addr.inHvMpptPwr');
  const pvLow = num(q, 'hs_yj751_pd_appshow_addr.inLvMpptPwr');
  return {
    kind: 'dpu',
    soc: num(q, DPU_UNIT_SOC_KEY),
    packCount: num(q, 'hs_yj751_pd_appshow_addr.bpNum'),
    packs,
    pvHighWatts: pvHigh,
    pvLowWatts: pvLow,
    pvTotalWatts: pvHigh != null || pvLow != null ? (pvHigh ?? 0) + (pvLow ?? 0) : null,
    pvHighVolts: num(q, 'hs_yj751_pd_backend_addr.inHvMpptVol'),
    pvHighAmps: num(q, 'hs_yj751_pd_backend_addr.inHvMpptAmp'),
    pvLowVolts: num(q, 'hs_yj751_pd_backend_addr.inLvMpptVol'),
    pvLowAmps: num(q, 'hs_yj751_pd_backend_addr.inLvMpptAmp'),
    pvHighErrCode: num(q, 'hs_yj751_pd_backend_addr.hvPvErrCode'),
    pvLowErrCode: num(q, 'hs_yj751_pd_backend_addr.lvPvErrCode'),
    acInWatts: (num(q, 'hs_yj751_pd_appshow_addr.inAc5p8Pwr') ?? 0) + (num(q, 'hs_yj751_pd_appshow_addr.inAcC20Pwr') ?? 0),
    acOutWatts: num(q, 'hs_yj751_pd_appshow_addr.outAc5p8Pwr'),
    acOutFreq: num(q, 'hs_yj751_pd_backend_addr.acOutFreq'),
    acOutVol: num(q, 'hs_yj751_pd_backend_addr.outAc5p8Vol'),
    batVol: num(q, 'hs_yj751_pd_backend_addr.batVol'),
    // v0.33.0 — whole-unit current derived from per-pack power; the raw
    // hs_yj751_pd_backend_addr.batAmp register under-reads by ~4–7×.
    batAmp: deriveWholeUnitBatAmp(packs, num(q, 'hs_yj751_pd_backend_addr.batVol'), num(q, 'hs_yj751_pd_backend_addr.batAmp')),
    totalInWatts: num(q, 'hs_yj751_pd_appshow_addr.wattsInSum'),
    totalOutWatts: num(q, 'hs_yj751_pd_appshow_addr.wattsOutSum'),
    remainTimeMin: num(q, 'hs_yj751_pd_appshow_addr.remainTime'),
    mpptHvTemp: num(q, 'hs_yj751_pd_backend_addr.mpptHvTemp'),
    mpptLvTemp: num(q, 'hs_yj751_pd_backend_addr.mpptLvTemp'),
    splitPhase: {
      L11: num(q, 'hs_yj751_pd_appshow_addr.outAcL11Pwr'),
      L12: num(q, 'hs_yj751_pd_appshow_addr.outAcL12Pwr'),
      L14: num(q, 'hs_yj751_pd_appshow_addr.outAcL14Pwr'),
      L21: num(q, 'hs_yj751_pd_appshow_addr.outAcL21Pwr'),
      L22: num(q, 'hs_yj751_pd_appshow_addr.outAcL22Pwr'),
    },
    sysErrCode: num(q, 'hs_yj751_pd_appshow_addr.sysErrCode'),
    emsParaVolMaxMv: num(q, 'hs_yj751_pd_backend_addr.emsParaVolMax'),
    emsParaVolMinMv: num(q, 'hs_yj751_pd_backend_addr.emsParaVolMin'),
    chgMaxSoc: num(q, 'hs_yj751_pd_app_set_info_addr.chgMaxSoc'),
    dsgMinSoc: num(q, 'hs_yj751_pd_app_set_info_addr.dsgMinSoc'),
    sysWordMode: num(q, 'hs_yj751_pd_app_set_info_addr.sysWordMode'),
    sysBackupSoc: num(q, 'hs_yj751_pd_app_set_info_addr.sysBackupSoc'),
    chgC20SetWatts: num(q, 'hs_yj751_pd_app_set_info_addr.chgC20SetWatts'),
    chg5p8SetWatts: num(q, 'hs_yj751_pd_app_set_info_addr.chg5p8SetWatts'),
  };
}

export interface Shp2Circuit {
  ch: number;
  name: string;
  watts: number | null;
  setAmp: number | null;
  linkCh: number | null;     // sibling channel for a double-pole 240V load (null when single-pole)
  linkMark: boolean;          // SHP2-reported "this is a paired leg" flag
  loadPriority: number | null;
  loadIsEnable: boolean | null;
}

export interface Shp2PairedCircuit {
  primaryCh: number;          // smaller channel number; carries the user-set name
  secondaryCh: number | null; // null for true single-pole circuits
  name: string;               // name from primary leg
  watts: number | null;       // sum of both legs
  breakerAmps: number | null; // breaker rating from primary leg
  // SHP2 native loadPriority: ASCENDING = most-protected (shed LAST); the HIGHEST
  // number sheds FIRST. Verified empirically against live data: Pool Pump — the
  // canonical least-essential load, currently SHP2-disabled — carries loadPriority
  // 25, while a subpanel carries 1. This is the OPPOSITE polarity of
  // loadShedRegistry.ts's internal HA shed-list convention (priority 1 = shed-FIRST).
  // They are DIFFERENT priority systems — do NOT unify them or "fix" one to match
  // the other.
  loadPriority: number | null;
  loadIsEnable: boolean | null;
  isSplitPhase: boolean;
}

export interface Shp2EnergySource {
  slot: number;
  sn: string | null;
  batteryPercentage: number | null;
  isConnected: boolean;
  /** v1.219.0 — true when the panel REPORTED this slot as not connected (isConnect 0). `isConnected` is also false for a
   *  body that leaves the key out, which says nothing about the slot (panelSlotTemp.ts slotNow). */
  disconnectReported?: boolean;
  isAcOpen: boolean;
  fullCap: number | null;
  ratePower: number | null;
  emsBatTemp: number | null;
  hwConnect: boolean;
  errorCodeNum: number | null;
  /** v1.80.0 — the vendor's per-channel "charge strength" switch, which IS the
   *  EcoFlow app's "Charge Now" (FORCE_CHARGE_ON / FORCE_CHARGE_OFF). The July
   *  on-peak grid-draw incident was this setting; until the PD303 doc named
   *  `ch{n}ForceCharge` the alert could only infer it from power flow. */
  forceCharge: string | null;
  /** v1.188.1 — the panel's own per-source power fields (pd303_mc.backupIncreInfo.Energy{n}Info,
   *  REST-only, ~60 s), read by the energy bridge (energyBridge.ts) while this slot's Core is
   *  cloud-offline. null when the payload omits them; optional so older fixtures stay valid.
   *  pvWatts = pvChargeWatts, pvHighWatts = pvHeightChargeWatts, pvLowWatts = pvLowChargeWatts,
   *  inputWatts = lcdInputWatts, outputWatts = outputPower (the magnitude of the slot's chWatt
   *  while the Core supplies the panel, checked live 2026-10-16). Whether the three PV fields
   *  populate in daylight was unverified when they were added: the bridge uses them only for a
   *  slot whose field has passed its check against the inferred lower bound (energyBridge.ts,
   *  pvFieldVerdict, the 'measured' basis). */
  pvWatts?: number | null;
  pvHighWatts?: number | null;
  pvLowWatts?: number | null;
  inputWatts?: number | null;
  outputWatts?: number | null;
  /** v0.40.1 — OBSERVABILITY ONLY (set by snapshotForClient / read inline by the
   *  TUI via isSourceDpuStale): the SHP2 still counts this slot's battery in the
   *  backup pool, but the slot's underlying DPU is itself cloud-offline (its own
   *  telemetry is stale). Does NOT affect backup-capacity or the floor alarm. */
  dpuStale?: boolean;
  /** v1.188.1 — set by snapshotForClient (shp2Membership.ts isSourceDpuFrozen): the slot's Core is
   *  listed ONLINE but its own meter is frozen (content unchanged for SHP2_READBACK_STALE_MS). The
   *  Energy flow card reads such a Core from this slot, as it does a dpuStale one. */
  dpuFrozen?: boolean;
  /** v1.188.1 (review) — set by snapshotForClient from the energy bridge (shp2Membership.ts
   *  BridgeVerdicts): the two power sensors count this slot's Core at its OWN reading (a Core the
   *  cloud lists offline whose MQTT data still arrives included). Absent: no verdict was sent. */
  ownReading?: boolean;
  /** v1.188.1 (review) — set with ownReading: this dark slot's PV (W) where the bridge reads the
   *  panel's PV field as measured (trusted, the sun up), else null. */
  pvMeasuredW?: number | null;
}

export interface Shp2ChargeWindow {
  startMinute: number; // minutes from local midnight
  endMinute: number;
}

export interface Shp2TimeTask {
  type: string | null;        // e.g. CHARGE_TIME_TASK
  isEnabled: boolean;         // whole task on/off
  rangeEnabled: boolean;      // time-range enabled
  timeMode: string | null;    // e.g. STARTEGY_EVERY_DAY
  chargeWatts: number | null;
  chargeCeilingSoc: number | null; // hightBattery
  chargeFloorSoc: number | null;   // lowBattery
  windows: Shp2ChargeWindow[];     // decoded active windows
  slotMinutes: number;             // resolution of each bitmap slot
}

export interface Shp2Strategy {
  loadShedEnabled: boolean;
  loadShedConfigured: boolean;
  midPriorityDischargeFloorSoc: number | null;
  backupMode: number | null;
  overloadMode: number | null;
  smartBackupMode: number | null;
  backupReserveSoc: number | null;
  backupReserveEnabled: boolean;
  solarBackupReserveSoc: number | null;
  timeTask: Shp2TimeTask | null;
}

export interface Shp2Projection {
  kind: 'shp2';
  area: string | null;
  backupBatPercent: number | null;
  /** NAMEPLATE energy: 30,720 Wh per connected Core (5 × 6,144), and remain = percent × it.
   *  The percent is a fraction of the packs' BMS full-charge capacity, so these read high by
   *  the packs' capacity ratio (0.944 at 2026-10-01). Published unchanged (HA Backup Capacity /
   *  Backup Remaining); the runway and the forecast SoC trajectory scale them by the measured
   *  ratio (v1.187.19, poolEnergyBasis.ts). */
  backupFullCapWh: number | null;
  backupRemainWh: number | null;
  backupChargeTimeMin: number | null;
  backupDischargeTimeMin: number | null;
  backupReserveSoc: number | null;
  chargeWattPower: number | null;
  /** v1.80.0 — `foceChargeHight` (sic, vendor key): force-charge SOC ceiling (80-100). */
  forceChargeCeilingSoc: number | null;
  /** v1.80.0 — `stormIsEnable`: EcoFlow's own storm-watch feature toggle. */
  stormWatchEnabled: boolean | null;
  /** v1.80.0 — `epsModeInfo`: EPS (fast-switchover) mode. */
  epsMode: boolean | null;
  circuits: Shp2Circuit[];
  pairedCircuits: Shp2PairedCircuit[];
  sources: Shp2EnergySource[];
  sourceWatts: number[];
  /** v0.34.0 — total grid power into the home at the SHP2 main (wattInfo.gridWatt).
   *  The authoritative whole-home grid import. DPU `ac_in` only captures grid that
   *  charges the DPUs, missing grid that serves home loads directly through the
   *  panel — which is why home load didn't reconcile against PV + DPU-ac_in grid. */
  gridWatt: number | null;
  /** v0.89.0 — the SHP2's OWN direct grid-presence flag (pd303_mc.masterIncreInfo.gridSta).
   *  Raw enum for observability: 0 = grid volt. not detected (islanded), 1 = Grid OK,
   *  2 = grid overvolt./overfreq (energized but out of spec → SHP2 islands onto EPS).
   *  null = field absent/unparsable (older firmware / partial /quota/all) ⇒ UNKNOWN.
   *  Unlike gridWatt (which reads 0 in the gaps between the SHP2's 8 kW charge bursts)
   *  this is the panel master controller's live line-sensing flag — grid PRESENT even
   *  when momentarily not drawing. */
  gridSta: number | null;
  /** v0.89.0 — the ALARM-facing grid-present signal derived from gridSta. VALUE-1-ONLY:
   *  true IFF gridSta === 1 (Grid OK). 0 (gone) and 2 (energized-but-out-of-spec → the
   *  SHP2 islands onto battery, NOT a safe backstop) → false; null → null. Consumed by
   *  gridState.computeShp2GridConnected as an additive, online-gated backstop signal (true),
   *  and — its LAST value, not online-gated — by the v1.178.0 declared-grid veto (false). */
  gridConnected: boolean | null;
  strategy: Shp2Strategy;
}

/**
 * Decode the SHP2 timeScale.sta bitmap — an array of base64-encoded bytes,
 * each bit a time slot across the 24h day, into contiguous active windows.
 * 18 bytes × 8 bits = 144 slots → 10-minute resolution. Bits are MSB-first
 * within each byte (bit 7 = earliest slot of that byte).
 */
function decodeTimeScale(sta: unknown): { windows: Shp2ChargeWindow[]; slotMinutes: number } {
  if (!Array.isArray(sta) || sta.length === 0) return { windows: [], slotMinutes: 10 };
  const bits: boolean[] = [];
  for (const entry of sta) {
    if (typeof entry !== 'string') continue;
    // Iterate EVERY byte of the decoded entry, not just the first — a multi-byte
    // base64 entry must contribute all its slots. Bit order is preserved MSB-first
    // within each byte (bit 7 = earliest slot). For today's single-byte entries this
    // is identical to the old `[0]`-only path (verified against the live timeScale.sta
    // bitmap: windows decode the same 640–880 / 940–960).
    const buf = Buffer.from(entry, 'base64');
    for (const byte of buf) {
      for (let b = 7; b >= 0; b--) bits.push(((byte >> b) & 1) === 1);
    }
  }
  const totalSlots = bits.length || 144;
  const slotMinutes = Math.round((24 * 60) / totalSlots) || 10;
  const windows: Shp2ChargeWindow[] = [];
  let runStart: number | null = null;
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] && runStart == null) runStart = i;
    if (!bits[i] && runStart != null) {
      windows.push({ startMinute: runStart * slotMinutes, endMinute: i * slotMinutes });
      runStart = null;
    }
  }
  if (runStart != null) {
    windows.push({ startMinute: runStart * slotMinutes, endMinute: bits.length * slotMinutes });
  }
  return { windows, slotMinutes };
}

function projectShp2Strategy(q: Quota): Shp2Strategy {
  const taskType = str(q, 'pd303_mc.TimeTaskCfg1.comCfg.type');
  let timeTask: Shp2TimeTask | null = null;
  if (taskType || q['pd303_mc.TimeTaskCfg1.comCfg.isCfg'] === true) {
    const decoded = decodeTimeScale(q['pd303_mc.TimeTaskCfg1.comCfg.timeScale.sta']);
    timeTask = {
      type: taskType,
      isEnabled: q['pd303_mc.TimeTaskCfg1.comCfg.isEnable'] === true,
      rangeEnabled: q['pd303_mc.TimeTaskCfg1.comCfg.timeRange.isEnable'] === true,
      timeMode: str(q, 'pd303_mc.TimeTaskCfg1.comCfg.timeRange.timeMode'),
      chargeWatts: num(q, 'pd303_mc.TimeTaskCfg1.chargeCfg.chChargeWatt'),
      chargeCeilingSoc: num(q, 'pd303_mc.TimeTaskCfg1.chargeCfg.hightBattery'),
      chargeFloorSoc: num(q, 'pd303_mc.TimeTaskCfg1.chargeCfg.lowBattery'),
      windows: decoded.windows,
      slotMinutes: decoded.slotMinutes,
    };
  }
  return {
    loadShedEnabled: q['pd303_mc.LoadStrategyCfg.isEnable'] === true,
    loadShedConfigured: num(q, 'pd303_mc.LoadStrategyCfg.isCfg') === 1,
    midPriorityDischargeFloorSoc: num(q, 'pd303_mc.LoadStrategyCfg.midPriorityChDischargeLow'),
    backupMode: num(q, 'pd303_mc.LoadStrategyCfg.backupMode'),
    overloadMode: num(q, 'pd303_mc.LoadStrategyCfg.overloadMode'),
    smartBackupMode: num(q, 'pd303_mc.smartBackupMode') ?? num(q, 'smartBackupMode'),
    // MUST decode the SAME reserve the floor alarm defends with. The alarm
    // (alerts.ts), grid-backstop (gridState.ts), the HA backup_reserve_percent
    // sensor and analytics all read the top-level projection.backupReserveSoc,
    // which is the FLAT `backupReserveSoc` key only (see projectShp2 below). Keep
    // this strategy-tile field decoded identically so the Strategy page can never
    // show a reserve different from the one actually protecting the home — do NOT
    // re-introduce a pd303_mc.* preference here without changing the alarm too.
    backupReserveSoc: num(q, 'backupReserveSoc'),
    backupReserveEnabled: num(q, 'pd303_mc.backupReserveEnable') === 1,
    solarBackupReserveSoc: num(q, 'pd303_mc.solarBackupReserveSoc'),
    timeTask,
  };
}

export function projectShp2(q: Quota): Shp2Projection {
  // Live per-circuit watts come as a JSON array (already an array from REST).
  const hall1Watt = Array.isArray(q['loadInfo.hall1Watt'])
    ? (q['loadInfo.hall1Watt'] as number[])
    : [];
  const strategyCfg = Array.isArray(q['pd303_mc.LoadStrategyCfg.hall1ChInfo'])
    ? (q['pd303_mc.LoadStrategyCfg.hall1ChInfo'] as Array<{ loadPriority?: number; loadIsEnable?: boolean }>)
    : [];
  const circuits: Shp2Circuit[] = [];
  for (let i = 1; i <= SHP2_CIRCUIT_COUNT; i++) {
    const base = `loadIncreInfo.hall1IncreInfo.ch${i}Info.`;
    const splitBase = `pd303_mc.loadIncreInfo.hall1IncreInfo.ch${i}Info.splitphase.`;
    const name = str(q, `${base}chName`) ?? `Circuit ${i}`;
    const linkCh = num(q, `${splitBase}linkCh`);
    const cfg = strategyCfg[i - 1];
    circuits.push({
      ch: i,
      name,
      watts: typeof hall1Watt[i - 1] === 'number' ? hall1Watt[i - 1] : null,
      setAmp: num(q, `${base}setAmp`),
      linkCh: linkCh && linkCh > 0 && linkCh !== i ? linkCh : null,
      linkMark: q[`${splitBase}linkMark`] === true,
      loadPriority: cfg?.loadPriority ?? null,
      loadIsEnable: cfg?.loadIsEnable ?? null,
    });
  }
  // Build paired-circuit groups. Primary = smaller ch in a linked pair.
  const handled = new Set<number>();
  const pairedCircuits: Shp2PairedCircuit[] = [];
  for (const c of circuits) {
    if (handled.has(c.ch)) continue;
    if (c.linkCh != null && c.linkMark) {
      const primaryCh = Math.min(c.ch, c.linkCh);
      const secondaryCh = Math.max(c.ch, c.linkCh);
      const primary = circuits.find((x) => x.ch === primaryCh)!;
      const secondary = circuits.find((x) => x.ch === secondaryCh);
      const sumWatts =
        primary.watts != null || secondary?.watts != null
          ? (primary.watts ?? 0) + (secondary?.watts ?? 0)
          : null;
      pairedCircuits.push({
        primaryCh,
        secondaryCh,
        // v1.7.0 (security #2) — strip terminal control/ESC bytes from the
        // SHP2-configured breaker-circuit name before it reaches the TUI render.
        name: sanitizeDisplayName(primary.name),
        watts: sumWatts,
        breakerAmps: primary.setAmp,
        loadPriority: primary.loadPriority,
        loadIsEnable: primary.loadIsEnable,
        isSplitPhase: true,
      });
      handled.add(primaryCh);
      if (secondaryCh) handled.add(secondaryCh);
    } else {
      pairedCircuits.push({
        primaryCh: c.ch,
        secondaryCh: null,
        name: sanitizeDisplayName(c.name),
        watts: c.watts,
        breakerAmps: c.setAmp,
        loadPriority: c.loadPriority,
        loadIsEnable: c.loadIsEnable,
        isSplitPhase: false,
      });
      handled.add(c.ch);
    }
  }
  const sources: Shp2EnergySource[] = [];
  for (let i = 1; i <= SHP2_SOURCE_SLOTS; i++) {
    const base = `pd303_mc.backupIncreInfo.Energy${i}Info.`;
    const connect = num(q, `${base}isConnect`);
    sources.push({
      slot: i,
      sn: str(q, `${base}devInfo.modelInfo.sn`),
      batteryPercentage: num(q, `${base}batteryPercentage`),
      isConnected: connect === 1,
      ...(connect === 0 ? { disconnectReported: true } : {}), // v1.219.0
      isAcOpen: num(q, `${base}isAcOpen`) === 1,
      fullCap: num(q, `${base}devInfo.fullCap`),
      ratePower: num(q, `${base}devInfo.ratePower`),
      emsBatTemp: num(q, `${base}emsBatTemp`),
      hwConnect: num(q, `${base}hwConnect`) === 1,
      errorCodeNum: num(q, `${base}errorCodeNum`),
      forceCharge: str(q, `ch${i}ForceCharge`) ?? str(q, `pd303_mc.ch${i}ForceCharge`),
      // v1.188.1 — the energy bridge's per-source fields (Shp2EnergySource above).
      pvWatts: num(q, `${base}pvChargeWatts`),
      pvHighWatts: num(q, `${base}pvHeightChargeWatts`),
      pvLowWatts: num(q, `${base}pvLowChargeWatts`),
      inputWatts: num(q, `${base}lcdInputWatts`),
      outputWatts: num(q, `${base}outputPower`),
    });
  }
  const sourceWatts = Array.isArray(q['backupInfo.chWatt'])
    ? (q['backupInfo.chWatt'] as number[])
    : [];

  // v0.54.4 — gate the backup-pool trio on mutual coherence before it reaches any consumer,
  // so a transient stale/zero member on an SHP2 cloud reconnect can't fire a false SoC-alarm
  // cascade / runway-critical / reserve alert. Incoherent ⇒ all-null (unknown), self-heals.
  const pool = coherentBackupPool(
    num(q, 'backupIncreInfo.backupBatPer'),
    num(q, 'backupIncreInfo.backupFullCap'),
    num(q, 'backupIncreInfo.backupDischargeRmainBatCap'),
  );

  return {
    kind: 'shp2',
    area: str(q, 'pd303_mc.area'),
    backupBatPercent: pool.pct,
    backupFullCapWh: pool.fullCapWh,
    backupRemainWh: pool.remainWh,
    backupChargeTimeMin: num(q, 'backupInfo.backupChargeTime'),
    backupDischargeTimeMin: num(q, 'backupInfo.backupDischargeTime'),
    backupReserveSoc: num(q, 'backupReserveSoc'),
    forceChargeCeilingSoc: num(q, 'foceChargeHight') ?? num(q, 'pd303_mc.foceChargeHight'),
    stormWatchEnabled: typeof q['stormIsEnable'] === 'boolean' ? q['stormIsEnable'] as boolean : (typeof q['pd303_mc.stormIsEnable'] === 'boolean' ? q['pd303_mc.stormIsEnable'] as boolean : null),
    epsMode: typeof q['epsModeInfo'] === 'boolean' ? q['epsModeInfo'] as boolean : (typeof q['pd303_mc.epsModeInfo'] === 'boolean' ? q['pd303_mc.epsModeInfo'] as boolean : null),
    chargeWattPower: num(q, 'chargeWattPower'),
    circuits,
    pairedCircuits,
    sources,
    sourceWatts,
    gridWatt: num(q, 'wattInfo.gridWatt'),
    gridSta: num(q, 'pd303_mc.masterIncreInfo.gridSta'),
    gridConnected: (() => {
      const s = num(q, 'pd303_mc.masterIncreInfo.gridSta');
      // v0.89.0 VALUE-1-ONLY. 1 = Grid OK → connected. 2 = grid energized but OUT OF
      // SPEC → the SHP2 islands onto EPS (running off battery) → NOT a safe backstop →
      // treat as NOT connected for the alarm. 0 = grid gone. null = unknown. Any OTHER
      // code is not "Grid OK" and maps to false (never fabricate presence) — and since
      // v1.178.0 false vetoes a declared grid (gridState.ts), so mapping other codes to
      // null would let an undocumented status silence the outage alarm again.
      return s == null ? null : s === 1 ? true : false;
    })(),
    strategy: projectShp2Strategy(q),
  };
}

/** Generic small-device projection used for D3+, R3+, EVSE, and anything else we don't have a tailored shape for. */
export interface GenericProjection {
  kind: 'generic';
  soc: number | null;
  inWatts: number | null;
  outWatts: number | null;
  pvWatts: number | null;
  acInWatts: number | null;
  acOutWatts: number | null;
  remainTimeMin: number | null;
  temp: number | null;
  raw: Quota;
}

export function projectGeneric(q: Quota): GenericProjection {
  // Try a handful of common field names across small EcoFlow units.
  const findFirst = (...keys: string[]): number | null => {
    for (const k of keys) {
      const v = num(q, k);
      if (v != null) return v;
    }
    return null;
  };
  return {
    kind: 'generic',
    soc: findFirst('bmsMaster.soc', 'bms_bmsStatus.soc', 'pd.soc', 'bmsBattSoc'),
    inWatts: findFirst('pd.wattsInSum', 'inv.inputWatts', 'pd.inWatts'),
    outWatts: findFirst('pd.wattsOutSum', 'inv.outputWatts', 'pd.outWatts'),
    pvWatts: findFirst('mppt.inWatts', 'pd.solarInWatts'),
    acInWatts: findFirst('inv.acInWatts', 'inv.inAcWatts'),
    acOutWatts: findFirst('inv.outputWatts', 'inv.acOutWatts'),
    remainTimeMin: findFirst('pd.remainTime', 'bmsMaster.remainCap'),
    temp: findFirst('bmsMaster.temp', 'pd.tempSys', 'inv.tempInv'),
    raw: q,
  };
}

export type Projection = DpuProjection | Shp2Projection | GenericProjection;

export function projectByProduct(productName: string | null | undefined, q: Quota): Projection {
  // v1.191.0 (S8) — topology.ts productKind: the same two substring tests, in the same order.
  const kind = productKind(productName);
  if (kind === 'dpu') return projectDpu(q);
  if (kind === 'shp2') return projectShp2(q);
  return projectGeneric(q);
}
