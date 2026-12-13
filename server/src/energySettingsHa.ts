/**
 * energySettingsHa.ts — the Energy-settings check at run time: one read of Home Assistant's Energy settings and of
 * the registry entries they name (haCoreWs.ts, two read-only commands), the rules (energySettingsCheck.ts), the
 * one-time card, the ledger of what was announced, and the cadence.
 *
 * THE CARD. One Home Assistant notification per check that finds problems not announced before, created through
 * callHaService('persistent_notification', 'create') whatever NOTIFY_CHANNEL is set to: it is not an alert and does
 * not go through notify.ts. A problem's row is written only after Home Assistant took the card; a card is marked
 * dismissed only after Home Assistant took the dismissal, so a failed create or dismissal is tried again on the next
 * check. The card's id is recorded when its create is sent, whatever the answer, so a create Home Assistant took but
 * answered too late for is dismissed like any other card once no open problem names it. Home Assistant keeps these
 * notifications in memory only: one lost to a Home Assistant restart is not created again, and the Energy Settings
 * Problem sensor keeps listing what is open.
 *
 * THE LEDGER. /data/energy-settings-check.json: each announced fingerprint (its card, when raised, when verified
 * fixed, the ids it names now, its texts as last found) and each card (created, dismissed). An unreadable or wrong-version file is kept as
 * `.bad` and the check starts afresh (an open problem may be announced once more).
 *
 * THE CADENCE. 90 s after the add-on starts, then every 6 hours; after a failure 5, 15 and 45 minutes, then 6 hours
 * again. A manual run (runNow) counts as one of these: the next check is armed from the same failure count. Not run
 * at all without the Supervisor's token (a run outside the add-on): the sensor reads unknown and says why.
 */
import WebSocket from 'ws';
import { readFileSync, renameSync } from 'node:fs';
import {
  checkEnergyPrefs, collectStatIds, chunkIds, planNotices, cardBody, emptyLedger, openRefs, openProblems, energySettingsStateFields,
  CIRCUIT_E, CIRCUIT_P,
  type CheckOutput, type Ledger, type NoticePlan, type PowerCatalog, type RegEntry, type View,
} from './energySettingsCheck.js';
import { openHaWs, type HaWsSession, type WsLike } from './haCoreWs.js';
import { SENSORS, discoveryUniqueIds } from './mqttDiscovery.js';
import { VENDOR_STAT_SERIES } from './haStatistics.js';
import { SHP2_CIRCUIT_COUNT } from './hwSpec.js';
import { callHaService, isSupervised } from './haService.js';
import { maskDeviceSerials } from './notify.js';
import { atomicWriteFileSync } from './atomicWrite.js';
import { singleFlight } from './singleFlight.js';
import { option } from './config.js';

/** Every id Power publishes, over every channel the panel can have (not only the circuits seen so far). */
export function buildPowerCatalog(): PowerCatalog {
  const channels = Array.from({ length: SHP2_CIRCUIT_COUNT }, (_, i) => ({ ch: i + 1 }));
  const uids = new Set(discoveryUniqueIds(channels));
  const names = new Map<string, string>(SENSORS.map((s) => [s.unique_id, s.name] as [string, string]));
  for (const u of uids) {
    const e = CIRCUIT_E.exec(u); if (e) names.set(u, `circuit ${e[1]} energy`);
    const p = CIRCUIT_P.exec(u); if (p) names.set(u, `circuit ${p[1]} power`);
  }
  return { uids, names, vendor: new Map(VENDOR_STAT_SERIES.map((s) => [s.id, s.name] as [string, string])) };
}

/** One check over an open session. Sends nothing beyond the auth frame to a Home Assistant older than 2026.3. */
export async function readAndCheck(s: HaWsSession, catalog: PowerCatalog, watchRefs?: ReadonlySet<string>): Promise<CheckOutput> {
  const pre = checkEnergyPrefs({ prefs: null, registry: {}, haVersion: s.haVersion, catalog });
  if (pre.status === 'unsupported') return pre;
  const p = await s.call('energy/get_prefs');
  let prefs: unknown = null;
  if (p.success) prefs = p.result ?? null;
  else if (p.error?.code !== 'not_found') throw new Error(`energy/get_prefs failed: ${p.error?.code ?? 'error'}`);
  const registry: Record<string, RegEntry | null> = {};
  for (const ids of chunkIds(collectStatIds(prefs))) {
    const r = await s.call('config/entity_registry/get_entries', { entity_ids: ids });
    if (!r.success || !r.result || typeof r.result !== 'object') throw new Error(`config/entity_registry/get_entries failed: ${r.error?.code ?? 'error'}`);
    Object.assign(registry, r.result as Record<string, RegEntry | null>);
  }
  return checkEnergyPrefs({ prefs, registry, haVersion: s.haVersion, catalog, watchRefs });
}

/* ── notices ───────────────────────────────────────────────────────────────────────────────────────── */
export const CARD_TITLE = 'Power: Energy settings';
export type CallService = (domain: string, service: string, data: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }>;
export const PRUNE_AFTER_MS = 30 * 86_400_000;

const sortedRefs = (fs: ReadonlyArray<{ refs: readonly string[] }>) => [...new Set(fs.flatMap((f) => f.refs))].sort();

/** Applies the plan to the ledger (in place). Not gated on NOTIFY_CHANNEL. */
export async function applyNotices(
  ledger: Ledger, out: CheckOutput, nowMs: number, call: CallService, log: (m: string) => void, opts: { sensorPublished: boolean },
): Promise<{ changed: boolean; created: string | null; dismissed: string[]; plan: NoticePlan }> {
  const plan = planNotices(ledger, out);
  let changed = false;
  for (const fp of plan.fixFps) { ledger.fps[fp]!.fixedAtMs = nowMs; changed = true; }
  // An open problem keeps the ids it names now, so one that leaves the registry holds the next check, and the texts it
  // reads now, which the sensor lists while it reads unknown.
  const newFps = new Set(plan.newFindings.map((f) => f.fp));
  const byFp = new Map<string, typeof out.findings>();
  for (const f of out.findings) byFp.set(f.fp, [...(byFp.get(f.fp) ?? []), f]);
  for (const [fp, fs] of byFp) {
    const row = ledger.fps[fp];
    if (!row || row.fixedAtMs != null || newFps.has(fp)) continue;
    const refs = sortedRefs(fs);
    if (refs.join('\n') !== row.refs.join('\n')) { row.refs = refs; changed = true; }
    const texts = fs.map((f) => f.text);
    if (JSON.stringify(texts) !== JSON.stringify(row.texts)) { row.texts = texts; changed = true; }
  }
  let created: string | null = null;
  if (plan.cardId) {
    // The id is recorded before the create is sent, whatever the answer: Home Assistant may take a create whose answer
    // does not arrive in time. A card no open problem names is dismissed on a later check (Home Assistant's dismissal
    // of an id it does not hold does nothing); the same set of problems is created again under the same id.
    ledger.cards[plan.cardId] = { createdAtMs: nowMs, dismissedAtMs: null };
    changed = true;
    const res = await call('persistent_notification', 'create', {
      notification_id: plan.cardId, title: CARD_TITLE, message: maskDeviceSerials(cardBody(plan.newFindings, opts)),
    });
    if (res.ok) {
      for (const fp of newFps) ledger.fps[fp] = { cardId: plan.cardId, code: byFp.get(fp)![0]!.code, raisedAtMs: nowMs, fixedAtMs: null, refs: sortedRefs(byFp.get(fp)!), texts: byFp.get(fp)!.map((f) => f.text) };
      created = plan.cardId;
      log(`energy-settings: a Home Assistant notification names ${plan.newFindings.length} new problem${plan.newFindings.length === 1 ? '' : 's'} (${plan.cardId})`);
    } else log(maskDeviceSerials(`energy-settings: the notification was not created (${res.error ?? 'error'}); it is tried again on the next check`));
  }
  const dismissed: string[] = [];
  for (const id of plan.dismissCards) {
    const res = await call('persistent_notification', 'dismiss', { notification_id: id });
    if (res.ok) { ledger.cards[id]!.dismissedAtMs = nowMs; dismissed.push(id); changed = true; log(`energy-settings: every problem on ${id} is fixed; its notification is dismissed`); }
    else log(maskDeviceSerials(`energy-settings: dismissing ${id} failed (${res.error ?? 'error'}); it is tried again on the next check`));
  }
  for (const [fp, r] of Object.entries(ledger.fps)) if (r.fixedAtMs != null && nowMs - r.fixedAtMs > PRUNE_AFTER_MS) { delete ledger.fps[fp]; changed = true; }
  for (const [id, c] of Object.entries(ledger.cards)) {
    if (c.dismissedAtMs != null && nowMs - c.dismissedAtMs > PRUNE_AFTER_MS && !Object.values(ledger.fps).some((r) => r.cardId === id)) { delete ledger.cards[id]; changed = true; }
  }
  return { changed, created, dismissed, plan };
}

/* ── the ledger file ───────────────────────────────────────────────────────────────────────────────── */
function isLedger(j: any): j is Ledger {
  if (!j || j.v !== 1 || typeof j.fps !== 'object' || typeof j.cards !== 'object' || !j.fps || !j.cards || Array.isArray(j.fps) || Array.isArray(j.cards)) return false;
  for (const r of Object.values(j.fps) as any[]) {
    if (!r || typeof r.cardId !== 'string' || typeof r.code !== 'string' || typeof r.raisedAtMs !== 'number'
      || !(r.fixedAtMs === null || typeof r.fixedAtMs === 'number')
      || !Array.isArray(r.refs) || !r.refs.every((x: unknown) => typeof x === 'string')
      || !Array.isArray(r.texts) || !r.texts.every((x: unknown) => typeof x === 'string')) return false;
  }
  for (const c of Object.values(j.cards) as any[]) if (!c || typeof c.createdAtMs !== 'number' || !(c.dismissedAtMs === null || typeof c.dismissedAtMs === 'number')) return false;
  return true;
}
export function loadLedger(path: string, log: (m: string) => void): Ledger {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e: any) {
    if (e?.code === 'ENOENT') return emptyLedger();
    log(`energy-settings: the record of announced problems could not be read (${e?.code ?? e?.message ?? e}); started afresh`);
    return emptyLedger();
  }
  try {
    const j = JSON.parse(text);
    if (isLedger(j)) return j;
  } catch { /* fall through */ }
  try { renameSync(path, `${path}.bad`); } catch { /* best effort */ }
  log('energy-settings: the record of announced problems was unreadable; kept as .bad and started afresh (an open problem may be announced once more)');
  return emptyLedger();
}
export function saveLedgerSafe(path: string, ledger: Ledger, log: (m: string) => void): void {
  try { atomicWriteFileSync(path, JSON.stringify(ledger)); } catch (e: any) {
    log(`energy-settings: the record of announced problems was not saved (${e?.message ?? e}); a problem may be announced once more after a restart`);
  }
}

/* ── cadence ───────────────────────────────────────────────────────────────────────────────────────── */
export const FIRST_RUN_MS = 90_000;
export const EVERY_MS = 6 * 3600_000;
export const BACKOFF_MS: readonly number[] = [5, 15, 45].map((m) => m * 60_000);
export function nextDelayMs(consecutiveFailures: number): number {
  return consecutiveFailures === 0 || consecutiveFailures > BACKOFF_MS.length ? EVERY_MS : BACKOFF_MS[consecutiveFailures - 1]!;
}
export const NO_SUPERVISOR = 'This check needs the add-on\'s Supervisor access';

export type Schedule = (fn: () => void, ms: number) => { cancel(): void };
const defaultSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return { cancel: () => clearTimeout(t) };
};
const defaultOpenSession = () => openHaWs({
  token: option<string | undefined>('SUPERVISOR_TOKEN') ?? '',
  factory: (url) => new WebSocket(url) as unknown as WsLike,
});

export interface EnergySettingsCheck {
  start(): void;
  stop(): void;
  /** Runs a check now (sharing one already in flight) and returns the report. */
  runNow(): Promise<Record<string, unknown>>;
  /** What the sensor reads (in memory). */
  view(): View;
  report(): Record<string, unknown>;
}

export function createEnergySettingsCheck(o: {
  log: (m: string) => void;
  dataPath: string;
  now?: () => number;
  openSession?: () => Promise<HaWsSession>;
  callService?: CallService;
  supervised?: () => boolean;
  /** MQTT discovery publishes the Energy Settings Problem sensor (the card points there, else to the API) */
  sensorPublished?: boolean;
  schedule?: Schedule;
  catalog?: PowerCatalog;
}): EnergySettingsCheck {
  const now = o.now ?? Date.now;
  const log = (m: string) => o.log(maskDeviceSerials(m));
  const openSession = o.openSession ?? defaultOpenSession;
  const call = o.callService ?? callHaService;
  const supervised = o.supervised ?? isSupervised;
  const schedule = o.schedule ?? defaultSchedule;
  const sensorPublished = o.sensorPublished ?? false;
  const catalog = o.catalog ?? buildPowerCatalog();
  const ledger = loadLedger(o.dataPath, log);
  const flight = singleFlight<boolean>();
  let lastSuccess: View['lastSuccess'] = null;
  let lastAttempt: View['lastAttempt'] = null;
  let blocked: string | null = null;
  let consecutiveFailures = 0;
  let timer: { cancel(): void } | null = null;
  let nextRunAtMs: number | null = null;
  let started = false;
  let stopped = false;
  let loggedKey: string | null = null;

  const view = (): View => ({ lastSuccess, lastAttempt, blocked, open: openProblems(ledger) });

  const runOnce = async (): Promise<boolean> => {
    const at = now();
    let out: CheckOutput | null = null;
    let failure: string | null = null;
    let session: HaWsSession | null = null;
    try {
      session = await openSession();
      out = await readAndCheck(session, catalog, openRefs(ledger));
    } catch (e: any) {
      failure = `The last check could not read Home Assistant (${String(e?.message ?? e).slice(0, 200)})`;
    } finally {
      try { session?.close(); } catch { /* already closed */ }
    }
    const ok = out != null;
    consecutiveFailures = ok ? 0 : consecutiveFailures + 1;
    lastAttempt = { atMs: at, ok, failure };
    if (ok) {
      lastSuccess = { atMs: at, out: out! };
      try {
        const res = await applyNotices(ledger, out!, at, call, log, { sensorPublished });
        if (res.changed) saveLedgerSafe(o.dataPath, ledger, log);
      } catch (e: any) {
        log(`energy-settings: the notifications were not updated (${e?.message ?? e})`);
      }
    } else if (consecutiveFailures === 1) log(`energy-settings: ${failure}`);
    const f = energySettingsStateFields(view(), now());
    const key = `${f.energy_settings_problem}|${f.energy_settings_reason}`;
    if (key !== loggedKey) { loggedKey = key; log(`energy-settings: ${f.energy_settings_problem ?? 'unknown'} — ${f.energy_settings_reason}`); }
    return ok;
  };

  const arm = (ms: number) => {
    timer?.cancel();
    nextRunAtMs = now() + ms;
    timer = schedule(() => { void tick(); }, ms);
  };
  const tick = async () => {
    if (stopped) return;
    timer = null;
    nextRunAtMs = null;
    await flight.run(runOnce);
    if (!stopped) arm(nextDelayMs(consecutiveFailures));
  };

  const report = (): Record<string, unknown> => {
    const n = now();
    const s = lastSuccess;
    return {
      ...energySettingsStateFields(view(), n),
      findings: s ? s.out.findings.map((f) => ({ code: f.code, fingerprint: f.fp, text: f.text })) : [],
      unjudged: s ? s.out.unjudged : [],
      judged: s ? s.out.judged : null,
      uses_power: s ? s.out.usesPower : null,
      last_attempt: lastAttempt ? { at: new Date(lastAttempt.atMs).toISOString(), ok: lastAttempt.ok, failure: lastAttempt.failure } : null,
      next_run_at: nextRunAtMs != null ? new Date(nextRunAtMs).toISOString() : null,
      open_problems: Object.values(ledger.fps).filter((r) => r.fixedAtMs == null).length,
      open_cards: Object.values(ledger.cards).filter((c) => c.dismissedAtMs == null).length,
    };
  };

  return {
    start() {
      if (started) return;
      started = true;
      if (!supervised()) {
        blocked = NO_SUPERVISOR;
        log('energy-settings: not running — it reads Home Assistant through the Supervisor, which only the add-on can reach');
        return;
      }
      arm(FIRST_RUN_MS);
    },
    stop() {
      stopped = true;
      timer?.cancel();
      timer = null;
      nextRunAtMs = null;
    },
    async runNow() {
      if (blocked != null || !supervised()) return report();
      await flight.run(runOnce);
      // A manual run counts in the cadence as a scheduled one does: the next check is armed from the shared failure
      // count (a run that joined a scheduled one arms the same delay; arm() keeps one timer). Before start() and after
      // stop(), nothing is armed.
      if (started && !stopped) arm(nextDelayMs(consecutiveFailures));
      return report();
    },
    view,
    report,
  };
}
