#!/usr/bin/env node
/**
 * mutate-blind-remediation.mjs — committed harness for v1.166.0 REMEDIATE FIRST, ALARM
 * ONLY IF IT FAILS (server/src/blindRemediation.ts, the shared heal budget in
 * sessionSelfHeal.ts, the gate in alertMonitor.ts and the hooks in index.ts).
 *
 * WHY COMMITTED: this gates the telemetry-blind CRITICAL — the alarm that says the
 * system cannot see. Policy (2026-09-17): sound it only once an immediate
 * remediation has been tried and has failed. Each rail below is one comparison wide,
 * and each failure mode is either a false alarm the policy exists to eliminate, or —
 * worse — a genuine blind alarm that never sounds. Each mutant must die by a named
 * assertion.
 *
 *   node scripts/mutate-blind-remediation.mjs
 *
 * ★ Anchor-asserted; a red subset baseline aborts; restores in a finally block and on
 *   SIGINT/SIGTERM/SIGHUP; refuses to start over a leftover mutant marker.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const BR = resolve(SERVER, 'src/blindRemediation.ts');
const SH = resolve(SERVER, 'src/sessionSelfHeal.ts');
const MON = resolve(SERVER, 'src/alertMonitor.ts');
const IDX = resolve(SERVER, 'src/index.ts');
const BC = resolve(SERVER, 'src/broadcast.ts');

// v1.225.0 (harness) — the two v1.173.1 mutants of the boot yellow confirmation lived through the first two files:
// test/broadcastBootHoldLog.test.ts plays that hold, and kills both without the whole suite.
const SUBSET = ['test/blindRemediation.test.ts', 'test/blindPanelWording.test.ts', 'test/broadcastBootHoldLog.test.ts'];

const MUTANTS = [
  {
    id: 'v1.173.1 ★★ the boot yellow confirmation never holds',
    file: BC,
    find: '  return yellowSinceMs == null || nowMs - yellowSinceMs < BOOT_YELLOW_CONFIRM_MS;',
    to: '  return false; /* MUTANT */',
    why: 'Every restart speaks a yellow ~20-60 s after boot for a transient that clears on its own.',
  },
  {
    id: 'v1.173.1 ★★ the monitor skips the boot yellow confirmation',
    file: BC,
    find: "    if (holdBootYellow(level === 'yellow' && transitioned, Date.now() - bootMs, warmupYellowSinceMs, Date.now())) {",
    to: '    if (false) { /* MUTANT */',
    why: 'The hold exists and never runs — the restart announcements come back.',
  },
  {
    id: 'v1.173.0 ★★ the Telemetry stale warning speaks again',
    file: BC,
    // v1.187.0 — re-pointed: the peak-idle-pool exclusion now follows this line.
    find: "      !a.id.startsWith('stale-') &&",
    to: '      true && /* MUTANT */',
    why: 'A yellow is spoken ~20 s after every restart, and at every stale episode — before the remediation runs.',
  },
  {
    id: 'v1.173.0 ★★★ the rate-collapse warning speaks again at the onset',
    file: BC,
    find: "      !a.id.startsWith('msg-rate-floor-') &&",
    to: '      true && /* MUTANT */',
    why: 'Every cloud stale-shadow episode speaks a yellow ~4 min before the remediation even starts — against the remediate-first policy.',
  },
  {
    id: 'i. ★★★ the hold never expires (a blind alarm that never sounds)',
    file: BR,
    find: '  if (s.remediatedAtMs != null && nowMs - s.remediatedAtMs < BLIND_REMEDIATION_VERIFY_MS) {',
    to: '  if (s.remediatedAtMs != null) { /* MUTANT */',
    why: 'A remediation that fails holds the telemetry-blind CRITICAL forever — the system is blind and says nothing. The one failure worse than a false alarm.',
  },
  {
    id: 'ii. ★★★ it holds even when NO remediation is available',
    file: BR,
    find: "      : { phase: 'unavailable', hold: false, triggerHeal: false, next: { episodeStartMs: nowMs, remediatedAtMs: null } };",
    to: "      : { phase: 'unavailable', hold: true, triggerHeal: false, next: { episodeStartMs: nowMs, remediatedAtMs: null } }; /* MUTANT */",
    why: 'With the heal budget spent there is nothing to wait for, yet the alarm is silenced — "alarm after remediation failed" becomes "never alarm".',
  },
  {
    id: 'iii. ★★★ the remediation is not fired immediately',
    file: BR,
    find: "      ? { phase: 'remediating', hold: true, triggerHeal: true, next: { episodeStartMs: nowMs, remediatedAtMs: nowMs } }",
    to: "      ? { phase: 'remediating', hold: true, triggerHeal: false, next: { episodeStartMs: nowMs, remediatedAtMs: nowMs } } /* MUTANT */",
    why: 'The alarm is held for a remediation that never happens — five silent minutes bought for nothing, then the 20-minute healer again.',
  },
  {
    id: 'iv. ★★ the remediation re-fires every tick of an episode',
    file: BR,
    find: "    return { phase: 'remediating', hold: true, triggerHeal: false, next: s };",
    to: "    return { phase: 'remediating', hold: true, triggerHeal: true, next: s }; /* MUTANT */",
    why: 'Five MQTT rebuilds in five minutes — the 08-08 flap-storm thrash the heal budget exists to prevent, spent in one episode.',
  },
  {
    id: 'v. ★★★ the gate is not applied to the alert',
    file: MON,
    find: '        if (remediation.hold) for (const a of blindAlerts) a.annunciate = false;',
    to: '        /* MUTANT */',
    why: 'The remediation runs but the alarm still speaks at once — the remediate-first policy is not in force at all.',
  },
  {
    id: 'vi. ★★★ with no remedy registered it holds (fails toward SILENCE)',
    file: BR,
    find: '  try { healAvailable = hooks?.canHeal() === true; } catch { healAvailable = false; }',
    to: '  try { healAvailable = true; } catch { healAvailable = false; } /* MUTANT */',
    why: 'A boot-order slip or a missing registration silences the blind alarm with no remediation behind it.',
  },
  {
    id: 'vii. ★★ a remedy that cannot start still holds',
    file: BR,
    find: "      lastPhase = 'unavailable';\n      return { hold: false, phase: 'unavailable' };",
    to: "      lastPhase = 'unavailable'; /* MUTANT */",
    why: 'The MQTT rebuild throws, nothing is repairing anything, and the alarm is held for five minutes anyway.',
  },
  {
    id: 'viii. ★★ the heal budget is not shared (no daily cap)',
    file: SH,
    find: '  if (inWindow >= cfg.maxPerDay) return false;',
    to: '  /* MUTANT */',
    why: 'Blind remediations bypass the six-a-day cap — a flapping cloud drives unbounded session rebuilds.',
  },
  {
    id: 'ix. ★★ no minimum gap between remediations',
    file: SH,
    find: '  if (state.lastHealMs != null && nowMs - state.lastHealMs < BLIND_REMEDIATION_MIN_GAP_MS) return false;',
    to: '  /* MUTANT */',
    why: 'A remedy that did not hold is tried again and again, holding the alarm each time — a recurring blind condition never sounds promptly.',
  },
  {
    id: 'x. ★★★ the rebuild runs BEFORE the budget is persisted',
    file: IDX,
    find: '    saveSelfHealState(selfHealState); // persist the budget BEFORE the rebuild\n    app.log.warn(`self-heal: ${reason}',
    to: '    /* MUTANT */\n    app.log.warn(`self-heal: ${reason}',
    why: 'A crash mid-rebuild hands back a free heal: the cap is really "six per process lifetime", the v1.93.0 defect.',
  },
  {
    id: 'xi. ★★ a critical held silent by policy leaves no trace',
    file: MON,
    find: "    a.severity === 'critical' && a.annunciate === false && a.id !== TELEMETRY_BLIND_ALERT_ID);",
    to: "    false && a.id !== TELEMETRY_BLIND_ALERT_ID); /* MUTANT */",
    why: 'A bench-spare critical is on-screen but silent, and the log gives no sign it was a choice — "chose not to" reads as "broke".',
  },
  // ── pre-merge review fixes ──
  {
    id: 'xii. ★★★ "All clear" is spoken while the blind alert is held',
    file: BC,
    // v1.197.0 — repointed: the gate also reads a maintenance window's shelvedUntilMs; the mutant
    // still drops only the telemetry-blind exemption.
    find: '    a.severity === \'critical\' && (a.annunciate !== false || a.id === TELEMETRY_BLIND_ALERT_ID || a.shelvedUntilMs != null));',
    to: '    a.severity === \'critical\' && (a.annunciate !== false || a.shelvedUntilMs != null)); /* MUTANT */',
    why: 'A warning clearing during the hold announces "All clear. All stations report normal." while the system is blind.',
  },
  {
    id: 'xiii. ★★ the hold deadline stretches to 50 minutes',
    file: BR,
    find: 'export const BLIND_REMEDIATION_VERIFY_MS = 5 * 60_000;',
    to: 'export const BLIND_REMEDIATION_VERIFY_MS = 50 * 60_000; /* MUTANT */',
    why: 'A genuine blind alarm is silenced for 50 minutes — the documented bound is at most 5.',
  },
  {
    id: 'xiv. ★★ the minimum gap drops to zero',
    file: SH,
    find: 'export const BLIND_REMEDIATION_MIN_GAP_MS = 15 * 60_000;',
    to: 'export const BLIND_REMEDIATION_MIN_GAP_MS = 0; /* MUTANT */',
    why: 'A remedy that just failed to hold is retried at once, holding a recurring blind alarm again and again.',
  },
  {
    id: 'xv. ★★★ v1.230.1 an episode is given no further rebuild (every release before)',
    file: BR,
    find: '  if (i.retryAvailable === true && retries < BLIND_RETRIES_MAX) {',
    to: '  if (false) { /* MUTANT */',
    why: 'THE CASE: blind for 58 minutes, where a rebuild brought the readings back within one.',
  },
  {
    id: 'xvi. ★★★ v1.230.1 a further rebuild holds the alarm',
    file: BR,
    find: '    return { phase, hold: false, triggerHeal: true, next: { ...s, retries: retries + 1, retriedAtMs: nowMs } };',
    to: '    return { phase, hold: true, triggerHeal: true, next: { ...s, retries: retries + 1, retriedAtMs: nowMs } }; /* MUTANT */',
    why: 'An alarm that already sounds goes quiet, and comes again as a new one.',
  },
  {
    id: 'xvii. ★★ v1.230.1 no end to the rebuilds of one episode',
    file: BR,
    find: '  if (i.retryAvailable === true && retries < BLIND_RETRIES_MAX) {',
    to: '  if (i.retryAvailable === true) { /* MUTANT */',
    why: 'What three did not repair, a fourth and a fifth do not either.',
  },
  {
    id: 'xviii. ★★★ v1.230.1 the further rebuilds are taken from the six of the day',
    file: IDX,
    find: '    if (retry) booked = ',
    to: '    if (false) booked = /* MUTANT */ ',
    why: 'THE FINDING: quick at the start of a long stall and then blind until the next day, the hourly ones being spent.',
  },
  {
    id: 'xix. ★★ v1.230.1 rebuilds are spent while the cloud does not answer',
    file: SH,
    find: '  return nowMs - cloudAnsweredAtMs < CLOUD_ANSWERS_MS\n    && ',
    to: '  return /* MUTANT */ ',
    why: 'With the house\'s internet line down there is nobody to connect to, and no budget is left when it is back.',
  },
  {
    id: 'xx. ★★★ v1.230.1 the further rebuilds are not wired up',
    file: IDX,
    find: '  canRetry: () => canRetryWhileBlind(selfHealState, Date.now(), store.lastDeviceListSuccessAt),',
    to: '  /* MUTANT */',
    why: 'The rule exists and is never asked.',
  },
  {
    id: 'xxi. ★★ v1.230.1 no end to the further rebuilds of a day',
    file: SH,
    find: '    && retries.length < BLIND_RETRIES_MAX\n',
    to: '    /* MUTANT */\n',
    why: 'Three for every episode: a feed that comes and goes would have the session rebuilt every quarter of an hour.',
  },
  {
    id: 'xxii. ★★ v1.230.1 the quarter of an hour is not counted from a further rebuild',
    file: SH,
    find: 'Math.max(state.lastHealMs ?? -Infinity, ...retries)',
    to: '(state.lastHealMs ?? -Infinity) /* MUTANT */',
    why: 'All three within a minute.',
  },
  {
    id: 'xxiii. ★★ v1.230.1 the further rebuilds are not on file',
    file: SH,
    find: 'lastHealMs: state.lastHealMs, retryTimesMs: state.retryTimesMs,',
    to: 'lastHealMs: state.lastHealMs, /* MUTANT */',
    why: 'Every restart would give three new ones.',
  },
  {
    id: 'xxiv. ★★ v1.230.1 … or not read from it',
    file: SH,
    find: '    if (Array.isArray(raw?.retryTimesMs)) {',
    to: '    if (false) { /* MUTANT */',
    why: 'The same.',
  },
  {
    id: 'xxv. ★★★ v1.230.1 a further rebuild moves the cooldown of the hourly ones',
    file: SH,
    find: '  state.retryTimesMs = [...retriesOfTheDay(state, nowMs), nowMs];',
    to: '  state.retryTimesMs = [...retriesOfTheDay(state, nowMs), nowMs]; state.lastHealMs = nowMs; /* MUTANT */',
    why: 'The next hourly one would come 45 minutes later than without them.',
  },
  {
    id: 'xxvi. ★★ v1.230.1 the log credits a rebuild of hours ago',
    file: BR,
    find: '  return afterMs >= 0 && afterMs <= BLIND_REMEDIATION_VERIFY_MS\n',
    to: '  return afterMs >= 0 /* MUTANT */\n',
    why: 'Who reads the log would take for the remedy what had failed.',
  },
  {
    id: 'xxvii. ★★★ v1.230.1 a session that a newer rebuild has replaced is kept open',
    file: IDX,
    find: '    if (chain !== mqttChain) { mqttHandle.stop(); return; }',
    to: '    /* MUTANT */',
    why: 'Two sessions under one client id throw each other out, in turn, for good.',
  },
  {
    id: 'xxviii. ★★ v1.230.1 a replaced attempt goes on beside the newer one',
    file: IDX,
    find: '  if (stopMqtt || chain !== mqttChain) return;',
    to: '  if (stopMqtt) return; /* MUTANT */',
    why: 'Each rebuild of an outage would leave another chain of attempts.',
  },
  {
    id: 'xxix. ★★ v1.230.1 a next attempt counts as a newer rebuild',
    file: IDX,
    find: 'void startMqttWithRetry(attempt + 1, chain);',
    to: 'void startMqttWithRetry(attempt + 1); /* MUTANT */',
    why: 'The older one would take the place of the newer one.',
  },
  {
    id: 'xxx. ★★★ v1.230.1 a further rebuild does not count in the gap of the one that holds the alarm',
    file: SH,
    find: '  if (retriesOfTheDay(state, nowMs).some((t) => nowMs - t < BLIND_REMEDIATION_MIN_GAP_MS)) return false;',
    to: '  /* MUTANT */',
    why: 'THE FINDING: where each one helps for some minutes only, the alarm would be held back anew each time, and the six of the day be spent on it.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant (subset, then the full suite on a subset pass) is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-blind-remediation', mutants: MUTANTS, subset: SUBSET, root: REPO });
