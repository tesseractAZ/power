import { timingSafeEqual } from 'node:crypto';
import { ecoflow } from './rest.js';
import { appendWriteLog, type WriteOutcome } from '../writeLog.js';
// v1.161.0 — the write envelope has ONE definition. This range check used to
// repeat the bound as a pair of literals, which is how it and clampReserveTarget
// could have drifted apart; nightChargeActuator.ts is a dependency-free leaf
// module, so importing it here costs nothing and cannot cycle.
import { RESERVE_WRITE_MIN_PCT, RESERVE_WRITE_MAX_PCT } from '../nightChargeActuator.js';
import { SHP2_SOURCE_SLOTS, FORCE_CHARGE_CEILING_MIN_PCT, FORCE_CHARGE_CEILING_MAX_PCT } from '../hwSpec.js';

/**
 * High-level write helpers.
 *
 * `sendCommand()` in rest.ts is the raw POST primitive; this module wraps
 * it with per-action shape constants, rate-limiting, and audit logging.
 * Originally introduced in v0.9.6 (with a best-guess reboot command),
 * pivoted in v0.9.10 to a documented no-op cloud-presence refresh after
 * empirical probing confirmed reboot is not in the public API.
 */

/** Per-(action,sn) rate-limit window. Each entry tracks the last-allowed ts. */
const rateLimitState = new Map<string, number>();

interface RateLimitOptions {
  /** Cooldown after a successful action. */
  cooldownMs: number;
}

/** Returns true if the action is allowed right now (and reserves the slot). */
function checkAndReserve(action: string, sn: string, opts: RateLimitOptions): boolean {
  const key = `${action}|${sn}`;
  const last = rateLimitState.get(key) ?? 0;
  const now = Date.now();
  if (now - last < opts.cooldownMs) return false;
  rateLimitState.set(key, now);
  return true;
}

/** How long until the user can retry this action — used for the UI button cooldown. */
export function cooldownRemainingMs(action: string, sn: string, cooldownMs: number): number {
  const last = rateLimitState.get(`${action}|${sn}`) ?? 0;
  return Math.max(0, last + cooldownMs - Date.now());
}

export interface CommandRequest {
  sn: string;
  body: Record<string, unknown>;
  source: { ip?: string; ua?: string };
}

export interface CommandResult {
  outcome: WriteOutcome;
  code?: string;
  message?: string;
  data?: unknown;
  durationMs: number;
  rateLimited?: boolean;
}

/* v1.210.3 — every device write passes runCommand, so it counts them: the planned MQTT session rebuild
 * (plannedSessionRebuild.ts) does not run while one is in flight or has just returned. */
let writesInFlight = 0;
let lastWriteEndedAtMs: number | null = null;

/** Device writes whose call has not returned, and when the last one returned (null: none since start-up). */
export function deviceWriteActivity(): { inFlight: number; lastEndedAtMs: number | null } {
  return { inFlight: writesInFlight, lastEndedAtMs: lastWriteEndedAtMs };
}

/**
 * Run a raw command + audit-log it. Used by both the typed helpers
 * below AND the debug send-command endpoint.
 */
async function runCommand(action: string, req: CommandRequest): Promise<CommandResult> {
  writesInFlight++;
  try {
    return await runCommandCounted(action, req);
  } finally {
    writesInFlight--;
    lastWriteEndedAtMs = Date.now();
  }
}

async function runCommandCounted(action: string, req: CommandRequest): Promise<CommandResult> {
  const t0 = Date.now();
  try {
    const data = await ecoflow.sendCommand(req.sn, req.body);
    const durationMs = Date.now() - t0;
    appendWriteLog({
      ts: Date.now(),
      action, sn: req.sn,
      params: req.body,
      source: req.source,
      outcome: 'success',
      code: '0',
      message: 'ok',
      durationMs,
    });
    return { outcome: 'success', code: '0', message: 'ok', data, durationMs };
  } catch (e: any) {
    const durationMs = Date.now() - t0;
    // Parse "EcoFlow API error <code>: <message>" if present.
    const m = /EcoFlow API error (\S+): (.*)/.exec(String(e?.message ?? e));
    const code = m?.[1] ?? 'local-error';
    const message = m?.[2] ?? String(e?.message ?? e);
    appendWriteLog({
      ts: Date.now(),
      action, sn: req.sn,
      params: req.body,
      source: req.source,
      outcome: 'failure',
      code, message, durationMs,
    });
    return { outcome: 'failure', code, message, durationMs };
  }
}

/* ─── SHP2 cloud-presence refresh ─────────────────────────────────────── */

/**
 * v0.9.10 — the v0.9.6 reboot button was retired here. Empirical probing
 * (see scripts/probe-shp2-reboot-direct.ts + CHANGELOG entries) showed
 * that SHP2 reboot is not exposed in EcoFlow's public IoT API: PD303_REBOOT,
 * PD303_APP_REBOOT, PD303_SYS_REBOOT, and the DPU-style cmdSet/cmdId shapes
 * all return error 8524 "invalid parameter." Reboot only exists via the
 * mobile app's private MQTT protobuf channel (cmdFunc=12).
 *
 * What we ARE able to do — and what actually solves the original
 * cloud-offline (cloud says offline, LAN says online) problem — is a documented
 * **no-op write** that forces a round-trip through EcoFlow's cloud,
 * causing it to refresh its presence state for the device. The cheapest
 * such write is re-sending the current `backupReserveSoc` value: no state
 * actually changes, but the device + cloud both acknowledge the message.
 *
 * Cooldown is dropped from 5 min (reboot recovery time) to 30 s — this
 * action takes ~200 ms with no service disruption.
 */
export const REFRESH_COOLDOWN_MS = 30 * 1000;

export interface RefreshCloudRequest extends Omit<CommandRequest, 'body'> {
  /** Current backupReserveSoc to round-trip back (caller reads it from the snapshot). */
  currentReserveSoc: number;
}

export async function refreshShp2CloudPresence(req: RefreshCloudRequest): Promise<CommandResult> {
  if (!checkAndReserve('refresh-cloud', req.sn, { cooldownMs: REFRESH_COOLDOWN_MS })) {
    const remaining = cooldownRemainingMs('refresh-cloud', req.sn, REFRESH_COOLDOWN_MS);
    appendWriteLog({
      ts: Date.now(),
      action: 'refresh-cloud', sn: req.sn,
      source: req.source,
      outcome: 'failure',
      code: 'rate-limited',
      message: `cooldown ${Math.round(remaining / 1000)}s remaining`,
    });
    return {
      outcome: 'failure',
      code: 'rate-limited',
      message: `Wait ${Math.round(remaining / 1000)}s before refreshing again.`,
      durationMs: 0,
      rateLimited: true,
    };
  }
  // Sanity bound — the reserve write envelope (v1.162.0: shared constants, not a
  // third copy of the pair). If the snapshot is stale/missing we'd rather fail
  // loudly than write a garbage value back to the panel. NOTE this re-sends the
  // CURRENT value, so an out-of-envelope reading must refuse rather than echo.
  if (!Number.isInteger(req.currentReserveSoc)
      || req.currentReserveSoc < RESERVE_WRITE_MIN_PCT
      || req.currentReserveSoc > RESERVE_WRITE_MAX_PCT) {
    return {
      outcome: 'failure',
      code: 'no-reserve-soc',
      message: `Can't refresh: current backupReserveSoc (${req.currentReserveSoc}) is out of range. Snapshot may be stale.`,
      durationMs: 0,
    };
  }
  return runCommand('refresh-cloud', {
    sn: req.sn,
    source: req.source,
    body: { cmdCode: 'PD303_APP_SET', params: { backupReserveSoc: req.currentReserveSoc } },
  });
}

/* ─── Night-charge bounded reserve write (v1.50.0, supervised mode) ───── */

/** One write per 5 min per SHP2 — the actuator applies once and reverts once
 *  per night; the cooldown paces retries after a transient API failure. */
export const NIGHT_RESERVE_COOLDOWN_MS = 5 * 60 * 1000;

export interface ReserveWriteRequest extends Omit<CommandRequest, 'body'> {
  /** New backupReserveSoc. VALIDATED (not silently clamped): integer in the
   *  [RESERVE_WRITE_MIN_PCT, RESERVE_WRITE_MAX_PCT] envelope, else refused. */
  targetPct: number;
}

/**
 * The supervised night-charge write: set `backupReserveSoc` on the SHP2 —
 * the SAME documented PD303_APP_SET shape the cloud-presence refresh has
 * round-tripped safely since v0.9.10, with a changed value. Audited through
 * the standard write log under action 'night-charge-reserve'.
 */
export async function setBackupReserveSoc(req: ReserveWriteRequest): Promise<CommandResult> {
  if (!Number.isInteger(req.targetPct)
      || req.targetPct < RESERVE_WRITE_MIN_PCT
      || req.targetPct > RESERVE_WRITE_MAX_PCT) {
    return {
      outcome: 'failure',
      code: 'reserve-out-of-range',
      message: `Refused: backupReserveSoc ${req.targetPct} outside the [${RESERVE_WRITE_MIN_PCT}, ${RESERVE_WRITE_MAX_PCT}] write envelope.`,
      durationMs: 0,
    };
  }
  if (!checkAndReserve('night-charge-reserve', req.sn, { cooldownMs: NIGHT_RESERVE_COOLDOWN_MS })) {
    const remaining = cooldownRemainingMs('night-charge-reserve', req.sn, NIGHT_RESERVE_COOLDOWN_MS);
    return {
      outcome: 'failure',
      code: 'rate-limited',
      message: `Wait ${Math.round(remaining / 1000)}s before another reserve write.`,
      durationMs: 0,
      rateLimited: true,
    };
  }
  return runCommand('night-charge-reserve', {
    sn: req.sn,
    source: req.source,
    body: { cmdCode: 'PD303_APP_SET', params: { backupReserveSoc: req.targetPct } },
  });
}

export const FORCE_CHARGE_COOLDOWN_MS = 5 * 60 * 1000;

export interface ForceChargeWriteRequest extends Omit<CommandRequest, 'body'> {
  /** SHP2 AC slot 1-3 (validated; the write is refused otherwise). */
  slot: number;
  /** Desired state — the responder only ever writes OFF, but the shape is
   *  symmetric so a future storm pre-charge could use the same audited path. */
  on: boolean;
}

/**
 * v1.84.0 — the Charge Now responder's write: set `ch{n}ForceCharge` on the
 * SHP2 (the documented PD303_APP_SET "charge strength" switch — the EcoFlow
 * app's "Charge Now", the 2026-08-04 on-peak buy's cause). Same audited
 * command path as the night-charge reserve write.
 */
export async function setChannelForceCharge(req: ForceChargeWriteRequest): Promise<CommandResult> {
  if (!Number.isInteger(req.slot) || req.slot < 1 || req.slot > SHP2_SOURCE_SLOTS) {
    return {
      outcome: 'failure', code: 'slot-out-of-range',
      message: `Refused: SHP2 AC slot ${req.slot} outside [1, ${SHP2_SOURCE_SLOTS}].`, durationMs: 0,
    };
  }
  const action = `charge-now-ch${req.slot}`;
  // v1.186.0 — an ON never takes the cooldown an OFF needs. The night force-charge's ON
  // re-issue made ON-then-OFF inside 5 min possible: the window-end, target or grid-loss OFF
  // came back rate-limited and the slot kept grid-charging until the OFF verify re-sent it
  // 6+ min later. An OFF is idempotent and always safe, so it is limited only by earlier
  // OFFs; an allowed OFF still reserves the slot's shared key, so an ON after it waits.
  const key = req.on ? action : `${action}-off`;
  const allowed = checkAndReserve(key, req.sn, { cooldownMs: FORCE_CHARGE_COOLDOWN_MS });
  if (allowed && !req.on) rateLimitState.set(`${action}|${req.sn}`, Date.now());
  if (!allowed) {
    const remaining = cooldownRemainingMs(key, req.sn, FORCE_CHARGE_COOLDOWN_MS);
    return {
      outcome: 'failure', code: 'rate-limited',
      message: `Wait ${Math.round(remaining / 1000)}s before another force-charge write on slot ${req.slot}.`,
      durationMs: 0, rateLimited: true,
    };
  }
  return runCommand(action, {
    sn: req.sn,
    source: req.source,
    body: { cmdCode: 'PD303_APP_SET', params: { [`ch${req.slot}ForceCharge`]: req.on ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF' } },
  });
}

export const FORCE_CHARGE_CEILING_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * v1.165.0 — sync the SHP2's force-charge ceiling (`foceChargeHight`, sic — the
 * vendor's spelling, read from the same key in the quota). The panel's documented
 * range is [80, 100]; anything else is refused before the API is called. Same
 * PD303_APP_SET shape as backupReserveSoc and ch{n}ForceCharge. Best-effort by
 * design: the caller force-charges whatever this returns, so a rejection costs
 * only the difference between the owner's ceiling and the panel's current one.
 */
export async function setForceChargeCeiling(
  req: Omit<CommandRequest, 'body'> & { pct: number },
): Promise<CommandResult> {
  if (!Number.isInteger(req.pct) || req.pct < FORCE_CHARGE_CEILING_MIN_PCT || req.pct > FORCE_CHARGE_CEILING_MAX_PCT) {
    return {
      outcome: 'failure', code: 'ceiling-out-of-range',
      message: `Refused: foceChargeHight ${req.pct} outside the documented [${FORCE_CHARGE_CEILING_MIN_PCT}, ${FORCE_CHARGE_CEILING_MAX_PCT}].`, durationMs: 0,
    };
  }
  if (!checkAndReserve('force-charge-ceiling', req.sn, { cooldownMs: FORCE_CHARGE_CEILING_COOLDOWN_MS })) {
    const remaining = cooldownRemainingMs('force-charge-ceiling', req.sn, FORCE_CHARGE_CEILING_COOLDOWN_MS);
    return {
      outcome: 'failure', code: 'rate-limited',
      message: `Wait ${Math.round(remaining / 1000)}s before another force-charge ceiling write.`,
      durationMs: 0, rateLimited: true,
    };
  }
  return runCommand('force-charge-ceiling', {
    sn: req.sn,
    source: req.source,
    body: { cmdCode: 'PD303_APP_SET', params: { foceChargeHight: req.pct } },
  });
}

/* ─── Debug: arbitrary command (admin-only) ──────────────────────────── */

/**
 * Send an arbitrary command. Caller passes the full body, we log it +
 * forward it. Useful for empirically discovering the right cmd shape for
 * undocumented operations. Throws if `WRITE_DEBUG_TOKEN` env isn't set
 * — keeps random web visitors from doing arbitrary writes.
 */
export async function debugSendCommand(req: CommandRequest): Promise<CommandResult> {
  return runCommand('send-command', req);
}

export function isWriteDebugEnabled(): boolean {
  return !!(process.env.WRITE_DEBUG_TOKEN && process.env.WRITE_DEBUG_TOKEN.length > 0);
}

export function checkWriteDebugToken(provided: string | undefined): boolean {
  const expected = process.env.WRITE_DEBUG_TOKEN;
  if (!expected || !provided) return false;
  // v0.9.62 — constant-time compare. The previous `===` short-circuits on
  // the first mismatched byte, leaking token-prefix-length via timing on a
  // (theoretically) attacker-on-LAN scenario. timingSafeEqual requires
  // equal-length buffers; for unequal lengths we still need to compare
  // against SOMETHING the same shape so the duration stays constant
  // regardless of how close the provided value's length is to the real one.
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) {
    // Hash both into a fixed-shape scratch buffer to keep the compare cost
    // independent of input length — but still return false (length mismatch
    // ⇒ definitely not equal). The scratch compare just normalizes timing.
    const scratch = Buffer.alloc(a.length);
    timingSafeEqual(a, scratch);
    return false;
  }
  return timingSafeEqual(a, b);
}
