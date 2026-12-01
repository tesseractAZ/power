#!/usr/bin/env node
/**
 * mutate-session-self-heal.mjs — committed harness for the v1.76.0 cloud-session
 * self-heal decision (server/src/sessionSelfHeal.ts).
 *
 * WHY COMMITTED: this module autonomously tears down and rebuilds the MQTT
 * session on a live alarm plant. The guards (multi-device threshold, dwell,
 * cooldown, daily cap) are what keep it from becoming its own flap storm — the
 * 08-08 13:1x presence-flap is the sizing case. Each guard must be demonstrably
 * load-bearing, not decorative.
 *
 * v1.210.3 — and the PLANNED daily rebuild (server/src/plannedSessionRebuild.ts, its readings in
 * index.ts, the write counter in ecoflow/commands.ts, the blind phase in blindRemediation.ts): the
 * same teardown, run on purpose once a day, so each of its timing bounds and safety guards, the
 * planned hour it is read in, and the rule that it books nothing against the heal budget, must be
 * load-bearing too (group P).
 *
 *   node scripts/mutate-session-self-heal.mjs
 *
 * ★ Anchor-asserted; restores in finally; do not touch the tree while running.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const MOD = resolve(SERVER, 'src/sessionSelfHeal.ts');
const PL = resolve(SERVER, 'src/plannedSessionRebuild.ts');
const BRM = resolve(SERVER, 'src/blindRemediation.ts');
const CMD = resolve(SERVER, 'src/ecoflow/commands.ts');
const IDX = resolve(SERVER, 'src/index.ts');
const SUBSET = ['test/sessionSelfHeal.test.ts', 'test/plannedSessionRebuild.test.ts'];

const MUTANTS = [
  {
    id: 'i. ★ single-device transient heals (threshold removed)',
    // v1.129.0 — repointed. The threshold moved out of an `if` and into a
    // `quorumMet` binding when the alarm-critical override was added; the old
    // anchor stopped matching and this harness aborted on its FIRST mutant,
    // silently uncovering all eight.
    // v1.191.0 (Z5) — the setting bounded by the account's device count (effectiveQuorum).
    find: '  const quorumMet = starvedCount >= quorum || opts?.alarmCriticalStarved === true;',
    to: '  const quorumMet = true; /* MUTANT */',
    why: 'One flaky device would trigger session rebuilds — churn on the healthiest fleet.',
  },
  {
    id: 'ii. onset never resets on recovery (transients accumulate into a heal)',
    find: '    state.starvedSinceMs = null;\n    return { heal: false, reason: `only ${starvedCount} device(s) starved',
    to: '    return { heal: false, reason: `only ${starvedCount} device(s) starved',
    why: 'Disjoint 5-minute blips hours apart would sum to a dwell and rebuild a healthy session.',
  },
  {
    id: 'iii. dwell removed (heals on the first starved tick)',
    find: '  if (starvedFor < cfg.starvedForMs) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A compressor-cycle transient would trigger an immediate rebuild.',
  },
  {
    id: 'iv. ★ cooldown removed (the healer becomes the flap storm)',
    find: '  if (state.lastHealMs != null && nowMs - state.lastHealMs < cfg.cooldownMs) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A persistent cloud outage would rebuild the session every dwell interval forever.',
  },
  {
    id: 'v. rolling cap removed',
    find: '  if (state.healTimesMs.length >= cfg.maxPerDay) {',
    to: '  if (false) { /* MUTANT */',
    why: 'The bounded-blast-radius promise (max 6 per rolling 24h) silently evaporates.',
  },
  {
    id: 'vi. ★ onset NOT reset after healing (immediate re-heal at cooldown expiry)',
    find: '  state.starvedSinceMs = null;\n  return {\n    heal: true,',
    to: '  return {\n    heal: true,',
    why: 'The rebuild never gets its own dwell to prove itself; heals chain at exactly cooldown period.',
  },
  {
    id: 'viii. ★ heals never recorded (the cap counts nothing — unbounded rebuilds)',
    // v1.166.0 — scoped to evaluateSelfHeal: recordRemediationHeal has the same line.
    find: '  // the cooldown before the next attempt — the rebuild deserves time to work.\n  state.lastHealMs = nowMs;\n  state.healTimesMs.push(nowMs);',
    to: '  // the cooldown before the next attempt — the rebuild deserves time to work.\n  state.lastHealMs = nowMs;\n  /* MUTANT */',
    why: 'Every cap check sees an empty window; the 6-per-24h promise is a no-op.',
  },
  {
    id: 'vii. ★ the window never prunes (healer permanently dead after 6 heals ever)',
    find: '  state.healTimesMs = state.healTimesMs.filter((t) => nowMs - t < HEAL_BUDGET_WINDOW_MS);',
    to: '  /* MUTANT */',
    why: 'After the first bad day the self-heal would be silently disabled for the lifetime of the process.',
  },
  // ── P. v1.210.3 — the planned daily session rebuild ──
  // when
  {
    id: 'P1. ★ the window opens a minute early (19:59)',
    file: PL,
    find: '  if (nowMin < startMin || nowMin >= endMin) return null;',
    to: '  if (nowMin < startMin - 1 || nowMin >= endMin) return null; /* MUTANT */',
    why: 'The rebuild starts before the documented quiet window.',
  },
  {
    id: 'P2. ★ the window still open at 21:00',
    file: PL,
    find: '  if (nowMin < startMin || nowMin >= endMin) return null;',
    to: '  if (nowMin < startMin || nowMin > endMin) return null; /* MUTANT */',
    why: 'The window runs a minute past its end, toward the evening plan.',
  },
  {
    id: 'P3. ★★ a scheduler started inside the window rebuilds that day',
    file: PL,
    find: '  if (a.ymd === p.ymd && a.hour * 60 + a.minute >= startMin) return null;',
    to: '  /* MUTANT */',
    why: 'Behaviour changes before the first planned time after start-up.',
  },
  {
    id: 'P4. a scheduler started exactly at 20:00 counts that day',
    file: PL,
    find: '  if (a.ymd === p.ymd && a.hour * 60 + a.minute >= startMin) return null;',
    to: '  if (a.ymd === p.ymd && a.hour * 60 + a.minute > startMin) return null; /* MUTANT */',
    why: 'A planned time AT start-up is treated as after it.',
  },
  {
    id: 'P5. ★★★ more than one planned rebuild a day',
    file: PL,
    find: '  if (lastRebuildDay === p.ymd) return null;',
    to: '  /* MUTANT */',
    why: 'A second rebuild the same evening whenever the new session reads old; the one-a-day rule is the guarantee, not the age guard.',
  },
  // guards
  {
    id: 'P6. ★★ no session: rebuilt anyway (a second retry chain)',
    file: PL,
    find: '  if (i.sessionOpenedAtMs == null) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A rebuild while a heal\'s connect is retrying, or with no session at all.',
  },
  {
    id: 'P7. ★★★ rebuilt while the telemetry-blind path owns the session',
    file: PL,
    find: "  if (i.selfHeal.blindPhase !== 'idle') {",
    to: '  if (false) { /* MUTANT */',
    why: 'An unbooked heal during an outage, racing the remediation the alarm hold waits on.',
  },
  {
    id: 'P8. ★★ rebuilt while the self-heal times a collapse (an unbooked heal)',
    file: PL,
    find: '  if (i.selfHeal.starvedSinceMs != null) {',
    to: '  if (false) { /* MUTANT */',
    why: 'The planned path becomes a way around the six-a-day heal budget.',
  },
  {
    id: 'P9. ★★★ rebuilt with a write call outstanding',
    file: PL,
    find: '  if (i.writes.inFlight > 0 || i.writes.actuationTick || i.writes.chargeNowVerify) {',
    to: '  if (i.writes.actuationTick || i.writes.chargeNowVerify) { /* MUTANT */',
    why: 'The session drops while a device write waits on its answer.',
  },
  {
    id: 'P10. ★★ rebuilt while the actuation tick runs',
    file: PL,
    find: '  if (i.writes.inFlight > 0 || i.writes.actuationTick || i.writes.chargeNowVerify) {',
    to: '  if (i.writes.inFlight > 0 || i.writes.chargeNowVerify) { /* MUTANT */',
    why: 'The night-charge tick between its writes loses its readings.',
  },
  {
    id: 'P11. ★★ rebuilt while a Charge Now readback is pending',
    file: PL,
    find: '  if (i.writes.inFlight > 0 || i.writes.actuationTick || i.writes.chargeNowVerify) {',
    to: '  if (i.writes.inFlight > 0 || i.writes.actuationTick) { /* MUTANT */',
    why: 'The OFF readback the responder verifies runs on a session being torn down.',
  },
  {
    id: 'P12. ★★ rebuilt while a write that just returned is still settling',
    file: PL,
    find: '  if (i.writes.lastEndedAtMs != null && i.nowMs - i.writes.lastEndedAtMs < WRITE_SETTLE_MS) {',
    to: '  if (false) { /* MUTANT */',
    why: 'The readback that verifies the write is taken across the rebuild.',
  },
  {
    id: 'P13. the settle bound held one millisecond longer',
    file: PL,
    find: '  if (i.writes.lastEndedAtMs != null && i.nowMs - i.writes.lastEndedAtMs < WRITE_SETTLE_MS) {',
    to: '  if (i.writes.lastEndedAtMs != null && i.nowMs - i.writes.lastEndedAtMs <= WRITE_SETTLE_MS) { /* MUTANT */',
    why: 'The documented bound is 5 min, not 5 min and a tick.',
  },
  {
    id: 'P14. ★★★ rebuilt while a panel slot force-charges',
    file: PL,
    find: "  if (i.forceChargeOn) return skip('force-charge',",
    to: "  if (false) return skip('force-charge', /* MUTANT */",
    why: 'A force-charge whose stop depends on fresh readings runs on a session that may not come back.',
  },
  {
    id: 'P15. ★★★ rebuilt while the night-charge record is open',
    file: PL,
    find: "  if (i.nightCharge != null) return skip('night-charge', i.nightCharge);",
    to: "  if (false) return skip('night-charge', i.nightCharge); /* MUTANT */",
    why: 'An armed or unrestored night loses its readings at the moment they may be needed.',
  },
  {
    id: 'P16. ★★ rebuilt inside a tariff window',
    file: PL,
    find: "  if (i.tariffWindow != null) return skip('tariff', i.tariffWindow);",
    to: "  if (false) return skip('tariff', i.tariffWindow); /* MUTANT */",
    why: 'The quiet hour is not quiet on a plan whose window covers it.',
  },
  {
    id: 'P17. ★★ rebuilt against the evening plan',
    file: PL,
    find: '  if (i.evening != null && nowMin + marginMin >= i.evening.fireMin && nowMin < i.evening.cutoffMin) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A failed rebuild is still being detected when the evening plan reads the panel.',
  },
  {
    id: 'P18. the evening margin dropped',
    file: PL,
    find: '  if (i.evening != null && nowMin + marginMin >= i.evening.fireMin && nowMin < i.evening.cutoffMin) {',
    to: '  if (i.evening != null && nowMin >= i.evening.fireMin && nowMin < i.evening.cutoffMin) { /* MUTANT */',
    why: 'A rebuild a minute before the plan has no time to be caught failing.',
  },
  {
    id: 'P19. the evening margin one minute short',
    file: PL,
    find: '  if (i.evening != null && nowMin + marginMin >= i.evening.fireMin && nowMin < i.evening.cutoffMin) {',
    to: '  if (i.evening != null && nowMin + marginMin > i.evening.fireMin && nowMin < i.evening.cutoffMin) { /* MUTANT */',
    why: 'The documented margin is 30 min, not 29.',
  },
  {
    id: 'P20. the evening hold runs through its cut-off minute',
    file: PL,
    find: '  if (i.evening != null && nowMin + marginMin >= i.evening.fireMin && nowMin < i.evening.cutoffMin) {',
    to: '  if (i.evening != null && nowMin + marginMin >= i.evening.fireMin && nowMin <= i.evening.cutoffMin) { /* MUTANT */',
    why: 'The evening job\'s catch-up ends at its cut-off.',
  },
  {
    id: 'P21. ★★ a young session rebuilt',
    file: PL,
    find: '  if (ageMs < PLANNED_REBUILD_MIN_AGE_MS) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A session a heal or a restart just opened is torn down for nothing.',
  },
  {
    id: 'P22. a session of exactly 6 h counts as young',
    file: PL,
    find: '  if (ageMs < PLANNED_REBUILD_MIN_AGE_MS) {',
    to: '  if (ageMs <= PLANNED_REBUILD_MIN_AGE_MS) { /* MUTANT */',
    why: 'The documented threshold is "under 6 h".',
  },
  // the constants
  {
    id: 'P23. ★ the window opens at 19:00',
    file: PL,
    find: 'export const PLANNED_REBUILD_START_MIN = 20 * 60;',
    to: 'export const PLANNED_REBUILD_START_MIN = 19 * 60; /* MUTANT */',
    why: 'The rebuild lands at the end of on-peak.',
  },
  {
    id: 'P24. ★ the window stays open two hours',
    file: PL,
    find: 'export const PLANNED_REBUILD_WINDOW_MS = 60 * MINUTE_MS;',
    to: 'export const PLANNED_REBUILD_WINDOW_MS = 120 * MINUTE_MS; /* MUTANT */',
    why: 'The window runs into the evening plan.',
  },
  {
    id: 'P25. ★★ the young threshold doubles (the age bound becomes 36 h)',
    file: PL,
    find: 'export const PLANNED_REBUILD_MIN_AGE_MS = 6 * HOUR_MS;',
    to: 'export const PLANNED_REBUILD_MIN_AGE_MS = 12 * HOUR_MS; /* MUTANT */',
    why: 'The stated 30 h bound no longer holds.',
  },
  {
    id: 'P26. ★ no margin before a window or the evening plan',
    file: PL,
    find: 'export const PLANNED_REBUILD_MARGIN_MS = 30 * MINUTE_MS;',
    to: 'export const PLANNED_REBUILD_MARGIN_MS = 0; /* MUTANT */',
    why: 'A rebuild that fails a minute before a charge window is still blind in it.',
  },
  {
    id: 'P27. ★ no settle time after a write',
    file: PL,
    find: 'export const WRITE_SETTLE_MS = REVERT_READBACK_GRACE_MS;',
    to: 'export const WRITE_SETTLE_MS = 0; /* MUTANT */',
    why: 'The rebuild follows a write before its readback.',
  },
  // the night-charge record
  {
    id: 'P28. ★★★ a force-charge of ours ON does not hold it by itself',
    file: PL,
    find: "  if (forceChargeInFlight(a)) return 'a night-charge force-charge is ON or its OFF has not verified';",
    to: '  /* MUTANT */',
    why: 'Only the leg rule is left to see a force-charge, and not on a record without a day.',
  },
  {
    id: 'P29. ★★★ an armed or unrestored leg does not hold it',
    file: PL,
    find: '  if (a.day != null && !legResolved(a, nowMs, liveReservePct) && !legDormant(a, nowMs)) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A raised reserve waiting on its restore loses its readings.',
  },
  {
    id: 'P30. ★★ a pending leg does not hold it',
    file: PL,
    find: '  if (c.pendingLegs.some((l) => !legDormant(l, nowMs))) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A leg armed behind the active one is invisible.',
  },
  {
    id: 'P31. ★★ a trailing leg does not hold it',
    file: PL,
    find: '  if (c.trailing != null && !trailingResolved(c.trailing)) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A previous leg still confirming its OFF loses its readings.',
  },
  {
    id: 'P32. ★ a ceiling restore owed does not hold it',
    file: PL,
    find: '  if (ceilingRestorePending(a) && a.forceChargeCeilingRestoreAttempts < FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS) {',
    to: '  if (false) { /* MUTANT */',
    why: 'The restore write and its readback run on a session being torn down.',
  },
  {
    id: 'P33. a ceiling restore with its attempts spent holds it for good',
    file: PL,
    find: '  if (ceilingRestorePending(a) && a.forceChargeCeilingRestoreAttempts < FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS) {',
    to: '  if (ceilingRestorePending(a) && a.forceChargeCeilingRestoreAttempts <= FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS) { /* MUTANT */',
    why: 'A restore that waits for the next leg blocks every planned rebuild until then.',
  },
  // the tariff
  {
    id: 'P34. ★★ a tariff period is not a window',
    file: PL,
    find: '  if (slice.periodId !== model.offPeak.id) return slice.periodId;',
    to: '  /* MUTANT */',
    why: 'On-peak and the charge windows stop holding the rebuild.',
  },
  {
    id: 'P35. ★ the plan\'s own cheap window counted on days it is not cheap',
    file: PL,
    find: '  if (cheap != null && cheap.periodId === model.offPeak.id) {',
    to: '  if (cheap != null) { /* MUTANT */',
    why: 'The overnight hours hold the rebuild on a weekend night that is off-peak.',
  },
  {
    id: 'P36. ★ every off-peak hour is the charge window',
    file: PL,
    find: '    if (inHourWindow(hour, cheap.startHour, (cheap.startHour + cheap.lengthHours) % 24)) return `${cheap.periodId} charge`;',
    to: '    if (true) return `${cheap.periodId} charge`; /* MUTANT */',
    why: 'An off-peak hour outside the charge run holds the rebuild.',
  },
  {
    id: 'P37. ★★ a window opening within the margin is not seen',
    file: PL,
    find: '  if (soon != null) return',
    to: '  if (false) return /* MUTANT */',
    why: 'A rebuild at 22:31 fails into the 23:00 overnight window.',
  },
  // the panels
  {
    id: 'P38. a Core\'s reading counts as a panel slot',
    file: PL,
    find: "    if (proj?.kind !== 'shp2') continue;",
    to: '    /* MUTANT */',
    why: 'Only smart-panel slots carry the force-charge state.',
  },
  {
    id: 'P39. ★ any reported force-charge state reads as ON',
    file: PL,
    find: "    if ((proj.sources ?? []).some((s) => s?.forceCharge === 'FORCE_CHARGE_ON')) return true;",
    to: '    if ((proj.sources ?? []).some((s) => s?.forceCharge != null)) return true; /* MUTANT */',
    why: 'A panel with every slot OFF holds the rebuild every day.',
  },
  // the log
  {
    id: 'P40. other days are never forgotten',
    file: PL,
    find: '  for (const k of [...logged]) if (!k.startsWith(`${day}|`)) logged.delete(k);',
    to: '  /* MUTANT */',
    why: 'The logged set grows by a key a day for the life of the process.',
  },
  {
    id: 'P41. ★ a skip line every minute',
    file: PL,
    find: '  if (logged.has(key)) return false;',
    to: '  /* MUTANT */',
    why: 'Sixty identical lines an evening instead of one per reason.',
  },
  // the scheduler
  {
    id: 'P42. ★★★ the scheduler never records the day',
    file: PL,
    find: '      this.lastRebuildDay = d.day; // the day is spent before the rebuild runs: a throw is not retried',
    to: '      /* MUTANT */',
    why: 'A rebuild each minute for the hour: sixty teardowns of the alarm data path.',
  },
  {
    id: 'P43. ★ the planned rebuild leaves no line',
    file: PL,
    find: '      this.deps.log(plannedRebuildLine(d.ageMs));',
    to: '      /* MUTANT */',
    why: 'A session teardown with no trace in the log.',
  },
  {
    id: 'P44. ★ a rebuild that throws is swallowed silently',
    file: PL,
    find: '        this.deps.log(`mqtt: planned session rebuild failed to start (${e?.message ?? e})`);',
    to: '        /* MUTANT */',
    why: 'A failed start reads as a planned rebuild that ran.',
  },
  {
    id: 'P45. ★★ a rebuild that throws escapes into the tick',
    file: PL,
    find: '      try {\n        this.deps.rebuild();\n      } catch (e: any) {',
    to: '      try {\n        this.deps.rebuild();\n      } catch (e: any) {\n        if (e) throw e; /* MUTANT */',
    why: 'The throw reaches the caller instead of the log.',
  },
  {
    id: 'P46. ★ every skip is logged, not once per reason',
    file: PL,
    find: "    } else if (d.kind === 'skip' && skipLogDue(this.logged, d.day, d.reason)) {",
    to: "    } else if (d.kind === 'skip') { /* MUTANT */",
    why: 'A line each minute a guard holds.',
  },
  // the blind phase, the write counter
  {
    id: 'P47. ★★★ the blind phase always reads idle',
    file: BRM,
    find: 'export function blindRemediationPhase(): BlindRemediationPhase {\n  return lastPhase;',
    to: "export function blindRemediationPhase(): BlindRemediationPhase {\n  return 'idle'; /* MUTANT */",
    why: 'The planned rebuild never sees the outage path owning the session.',
  },
  {
    id: 'P48. ★★★ a write is never counted',
    file: CMD,
    find: '  writesInFlight++;',
    to: '  /* MUTANT */',
    why: 'A write in flight is invisible to the planned rebuild.',
  },
  {
    id: 'P49. ★★ a returned write stays counted',
    file: CMD,
    find: '    writesInFlight--;',
    to: '    /* MUTANT */',
    why: 'After the first write every planned rebuild is held for the life of the process.',
  },
  {
    id: 'P50. ★ the end of a write is not stamped',
    file: CMD,
    find: '    lastWriteEndedAtMs = Date.now();',
    to: '    /* MUTANT */',
    why: 'The settle guard never sees a write that just returned.',
  },
  // index.ts — the readings and the rebuild
  {
    id: 'P51. ★★★ the session open time is never stamped',
    file: IDX,
    find: '    mqttSessionOpenedAtMs = Date.now();\n    mqttSessionClient = mqttHandle.client;',
    to: '    mqttSessionClient = mqttHandle.client; /* MUTANT */',
    why: 'No session ever reads as open: the planned rebuild never runs.',
  },
  {
    id: 'P52. ★★ a torn-down session keeps its open time',
    file: IDX,
    find: '  mqttSessionOpenedAtMs = null; // v1.210.3',
    to: '  /* MUTANT */ // v1.210.3',
    why: 'A heal\'s retry chain reads as an open session.',
  },
  {
    id: 'P53. ★★ a disconnected client reads as an open session',
    file: IDX,
    find: '      sessionOpenedAtMs: mqttSessionClient?.connected === true ? mqttSessionOpenedAtMs : null,',
    to: '      sessionOpenedAtMs: mqttSessionOpenedAtMs, /* MUTANT */',
    why: 'A session that is down is rebuilt by the planned path, unbooked.',
  },
  {
    id: 'P54. ★★★ the planned rebuild books a heal',
    file: IDX,
    find: '  rebuild: () => rebuildMqttSession(),',
    to: '  rebuild: () => { recordRemediationHeal(selfHealState, Date.now()); rebuildMqttSession(); }, /* MUTANT */',
    why: 'Each planned rebuild spends one of the six heals the outage path needs.',
  },
  {
    id: 'P55. ★★ the collapse clock is not read',
    file: IDX,
    find: 'starvedSinceMs: selfHealState.starvedSinceMs, canRemediate:',
    to: 'starvedSinceMs: null, /* MUTANT */ canRemediate:',
    why: 'The planned path rebuilds a starving session as an unbooked heal.',
  },
  {
    id: 'P56. ★★★ the night-charge record is not read',
    file: IDX,
    find: '      nightCharge: nightChargeHold(nightCycleView(), nowMs, liveReserveSocPct()),',
    to: '      nightCharge: null, /* MUTANT */',
    why: 'The night-charge guard is a no-op in production.',
  },
  {
    id: 'P57. ★★★ device writes are not read',
    file: IDX,
    find: '      writes: { ...deviceWriteActivity(), actuationTick: nightActuationInFlight, chargeNowVerify: chargeNowState.pendingVerify != null },',
    to: '      writes: { inFlight: 0, lastEndedAtMs: null, actuationTick: false, chargeNowVerify: false }, /* MUTANT */',
    why: 'The write guards are no-ops in production.',
  },
  {
    id: 'P58. ★★ the panels are not read',
    file: IDX,
    find: '      forceChargeOn: panelForceChargeOn(store.get().devices),',
    to: '      forceChargeOn: false, /* MUTANT */',
    why: 'A slot force-charging is invisible in production.',
  },
  {
    id: 'P59. ★ an unreadable tariff reads as quiet',
    file: IDX,
    find: "catch { tariffWindow = 'the tariff could not be read'; }",
    to: 'catch { tariffWindow = null; } /* MUTANT */',
    why: 'The quiet-hour check fails open.',
  },
  {
    id: 'P60. ★★ the scheduler reads every minute of the day',
    file: PL,
    find: '    if (day == null) return NOT_YET;\n    let d: PlannedRebuildDecision;',
    to: '    let d: PlannedRebuildDecision; /* MUTANT */',
    why: 'Before the first planned time the add-on no longer behaves exactly as it did: every guard is read all day.',
  },
  {
    id: 'P61. ★★ the decision ignores its own window',
    file: PL,
    find: '  const day = plannedWindowDay(i.nowMs, i.zone, i.armedAtMs, i.lastRebuildDay, i.windowStartMin);\n  if (day == null) return NOT_YET;',
    to: '  const day = zonedParts(i.nowMs, i.zone).ymd; /* MUTANT */',
    why: 'The pure decision says rebuild at any hour.',
  },
  {
    id: 'P62. ★★ readings that cannot be taken escape into the tick',
    file: PL,
    find: "      } catch (e: any) {\n        d = { kind: 'skip', day, reason: 'unreadable',",
    to: "      } catch (e: any) {\n        if (e) throw e; /* MUTANT */\n        d = { kind: 'skip', day, reason: 'unreadable',",
    why: 'A failed reading is a warn every minute of the window instead of a held rebuild logged once.',
  },
  // v1.210.3 (review) — the remedy, the dormant leg, the planned hour
  {
    id: 'P63. ★★★ rebuilt with no remedy left for a rebuild that fails',
    file: PL,
    find: '  if (!i.selfHeal.canRemediate) {',
    to: '  if (false) { /* MUTANT */',
    why: 'A working session is torn down with the heal budget spent: if the new one brings no data back the alarm sounds with no remedy tried.',
  },
  {
    id: 'P64. ★★★ the remedy is not read',
    file: IDX,
    find: 'canRemediate: canRemediateNow(selfHealState, nowMs) },',
    to: 'canRemediate: true }, /* MUTANT */',
    why: 'The no-remedy guard is a no-op in production.',
  },
  {
    id: 'P65. ★★ the planned hour is not worked out in production',
    file: IDX,
    find: '  hourOf: (ymd) => plannedHourStart(ymd, siteTimeZone(), tariffModelFromEnv(), plannedEveningSpan()),',
    to: '  /* MUTANT */',
    why: 'Every day is tried at 20:00 whatever the tariff and the evening time: an earlier evening time or a window over 20:00 skips every day.',
  },
  {
    id: 'P66. ★ the evening span read with night charge off',
    file: IDX,
    find: '  if (!nightChargeEnabled) return null;\n  const sched = nightScheduleNow();',
    to: '  const sched = nightScheduleNow(); /* MUTANT */',
    why: 'A disabled evening job still keeps the planned hour away from its time.',
  },
  {
    id: 'P67. ★ an unreadable evening schedule reads as no evening job',
    file: IDX,
    find: "try { evening = plannedEveningSpan(); } catch { tariffWindow ??= 'the night-charge schedule could not be read'; }",
    to: 'try { evening = plannedEveningSpan(); } catch { /* MUTANT */ }',
    why: 'The evening guard fails open.',
  },
  {
    id: 'P68. ★★★ a leg with a reserve write attempted reads dormant',
    file: PL,
    find: '  if (l.applyAttemptedAtMs != null || l.appliedAtMs != null) return false;',
    to: '  if (l.appliedAtMs != null) return false; /* MUTANT */',
    why: 'A write whose answer is not in releases the rebuild.',
  },
  {
    id: 'P69. ★★★ a leg with a reserve write applied reads dormant',
    file: PL,
    find: '  if (l.applyAttemptedAtMs != null || l.appliedAtMs != null) return false;',
    to: '  if (l.applyAttemptedAtMs != null) return false; /* MUTANT */',
    why: 'A raised reserve releases the rebuild before its window.',
  },
  {
    id: 'P70. ★★★ a leg with a force-charge ON reads dormant',
    file: PL,
    find: '  if (l.forceChargeOnAtMs != null) return false;',
    to: '  /* MUTANT */',
    why: 'A force-charge of ours releases the rebuild.',
  },
  {
    id: 'P71. ★★ a leg with a ceiling sync sent reads dormant',
    file: PL,
    find: '  if (l.forceChargeCeilingAttemptedAtMs != null) return false;',
    to: '  /* MUTANT */',
    why: 'A ceiling write awaiting its readback releases the rebuild.',
  },
  {
    id: 'P72. ★★★ a leg reads dormant up to its write',
    file: PL,
    find: '  return l.windowStartMs != null && l.windowStartMs - APPLY_LEAD_MS > nowMs + PLANNED_REBUILD_MARGIN_MS;',
    to: '  return l.windowStartMs != null && l.windowStartMs - APPLY_LEAD_MS > nowMs; /* MUTANT */',
    why: 'A rebuild a minute before a reserve write has no time to be caught failing.',
  },
  {
    id: 'P73. a leg exactly 30 min before its write reads dormant',
    file: PL,
    find: '  return l.windowStartMs != null && l.windowStartMs - APPLY_LEAD_MS > nowMs + PLANNED_REBUILD_MARGIN_MS;',
    to: '  return l.windowStartMs != null && l.windowStartMs - APPLY_LEAD_MS >= nowMs + PLANNED_REBUILD_MARGIN_MS; /* MUTANT */',
    why: 'The documented margin is more than 30 min.',
  },
  {
    id: 'P74. ★★ a leg with no window reads dormant',
    file: PL,
    find: '  return l.windowStartMs != null && l.windowStartMs - APPLY_LEAD_MS > nowMs + PLANNED_REBUILD_MARGIN_MS;',
    to: '  return l.windowStartMs == null || l.windowStartMs - APPLY_LEAD_MS > nowMs + PLANNED_REBUILD_MARGIN_MS; /* MUTANT */',
    why: 'A record whose window is unknown is assumed far away: fail open.',
  },
  {
    id: 'P75. ★★★ an armed leg holds however far its write (the APS weekend)',
    file: PL,
    find: '  if (a.day != null && !legResolved(a, nowMs, liveReservePct) && !legDormant(a, nowMs)) {',
    to: '  if (a.day != null && !legResolved(a, nowMs, liveReservePct)) { /* MUTANT */',
    why: 'Saturday\'s plan arms Monday 00:00, Sunday is held every week, and a session reaches the ~48 h expiry every Monday.',
  },
  {
    id: 'P76. ★★ a pending leg holds however far its write',
    file: PL,
    find: '  if (c.pendingLegs.some((l) => !legDormant(l, nowMs))) {',
    to: '  if (c.pendingLegs.length > 0) { /* MUTANT */',
    why: 'A leg queued behind a dormant one holds the day the dormant one does not.',
  },
  {
    id: 'P77. a pending leg due holds only when every pending leg is due',
    file: PL,
    find: '  if (c.pendingLegs.some((l) => !legDormant(l, nowMs))) {',
    to: '  if (c.pendingLegs.every((l) => !legDormant(l, nowMs))) { /* MUTANT */',
    why: 'A due leg beside a dormant one is missed, and an empty queue holds every day.',
  },
  {
    id: 'P78. ★★ the planned hour ignores the evening plan',
    file: PL,
    find: '    const nearEvening = evening != null && m + marginMin >= evening.fireMin && m < evening.cutoffMin;',
    to: '    const nearEvening = false; /* MUTANT */',
    why: 'An evening time before 21:30 holds the 20:00 hour every day: no rebuild ever runs.',
  },
  {
    id: 'P79. the planned hour keeps no margin before the evening plan',
    file: PL,
    find: '    const nearEvening = evening != null && m + marginMin >= evening.fireMin && m < evening.cutoffMin;',
    to: '    const nearEvening = evening != null && m >= evening.fireMin && m < evening.cutoffMin; /* MUTANT */',
    why: 'The hour runs up to the evening plan, which the dynamic guard then holds.',
  },
  {
    id: 'P80. the planned hour\'s evening margin one minute short',
    file: PL,
    find: '    const nearEvening = evening != null && m + marginMin >= evening.fireMin && m < evening.cutoffMin;',
    to: '    const nearEvening = evening != null && m + marginMin > evening.fireMin && m < evening.cutoffMin; /* MUTANT */',
    why: 'The hour\'s last minute is the dynamic guard\'s, so its last try is always held.',
  },
  {
    id: 'P81. the evening cut-off minute counted as the plan\'s',
    file: PL,
    find: '    const nearEvening = evening != null && m + marginMin >= evening.fireMin && m < evening.cutoffMin;',
    to: '    const nearEvening = evening != null && m + marginMin >= evening.fireMin && m <= evening.cutoffMin; /* MUTANT */',
    why: 'The catch-up ends at its cut-off.',
  },
  {
    id: 'P82. ★★ the planned hour ignores the tariff',
    file: PL,
    find: '    const quiet = !nearEvening && tariffWindowNear(model, zonedWallTimeMs(ymd, Math.floor(m / 60), m % 60, zone)) == null;',
    to: '    const quiet = !nearEvening; /* MUTANT */',
    why: 'A plan whose on-peak or charge window covers 20:00 holds the hour every day.',
  },
  {
    id: 'P83. ★ a quiet minute counts as a quiet hour',
    file: PL,
    find: '    quietRun[m] = quiet ? quietRun[m + 1] + 1 : 0;',
    to: '    quietRun[m] = quiet ? lenMin : 0; /* MUTANT */',
    why: 'The hour runs into the evening plan or a window.',
  },
  {
    id: 'P84. 59 quiet minutes count as an hour',
    file: PL,
    find: '    if (quietRun[m] < lenMin) continue;',
    to: '    if (quietRun[m] < lenMin - 1) continue; /* MUTANT */',
    why: 'The hour\'s last minute is not quiet.',
  },
  {
    id: 'P85. ★ the earliest clear hour of the day is taken',
    file: PL,
    find: '    if (m <= PLANNED_REBUILD_START_MIN) atOrBefore = m;',
    to: '    if (m <= PLANNED_REBUILD_START_MIN) atOrBefore ??= m; /* MUTANT */',
    why: 'On the APS preset the rebuild runs at 05:00, beside the overnight restore, not at 20:00.',
  },
  {
    id: 'P86. 20:00 itself is not preferred',
    file: PL,
    find: '    if (m <= PLANNED_REBUILD_START_MIN) atOrBefore = m;',
    to: '    if (m < PLANNED_REBUILD_START_MIN) atOrBefore = m; /* MUTANT */',
    why: 'The documented 20:00 becomes 19:59.',
  },
  {
    id: 'P87. ★ no clear hour after 20:00 is taken',
    file: PL,
    find: '  return atOrBefore ?? after;',
    to: '  return atOrBefore; /* MUTANT */',
    why: 'A plan clear only late in the evening gets no rebuild.',
  },
  {
    id: 'P88. the latest clear hour after 20:00 is taken',
    file: PL,
    find: '    else if (after == null) after = m;',
    to: '    else after = m; /* MUTANT */',
    why: 'The hour drifts toward midnight.',
  },
  {
    id: 'P89. the day\'s last hour never counts',
    file: PL,
    find: '  for (let m = 0; m + lenMin <= DAY_MIN; m++) {',
    to: '  for (let m = 0; m + lenMin < DAY_MIN; m++) { /* MUTANT */',
    why: 'A plan clear only from 23:00 gets no rebuild.',
  },
  {
    id: 'P90. ★★★ the scheduler ignores the planned hour',
    file: PL,
    find: '        this.hour = { startMin: this.deps.hourOf != null ? this.deps.hourOf(ymd) : PLANNED_REBUILD_START_MIN, error: null };',
    to: '        this.hour = { startMin: PLANNED_REBUILD_START_MIN, error: null }; /* MUTANT */',
    why: 'Every day is tried at 20:00 whatever the tariff and the evening time.',
  },
  {
    id: 'P91. ★ the planned hour worked out every minute',
    file: PL,
    find: '    if (this.hourDay !== ymd) {',
    to: '    if (true) { /* MUTANT */',
    why: 'A whole day of tariff lookups each minute.',
  },
  {
    id: 'P92. ★★ the decision is not given the planned hour',
    file: PL,
    find: '          windowStartMin: hour.startMin,',
    to: '          /* MUTANT */',
    why: 'The scheduler reads in the moved hour and the decision says not yet: no rebuild.',
  },
  {
    id: 'P93. ★★ a day with no planned hour reads and decides anyway',
    file: PL,
    find: '    if (hour.startMin == null) {',
    to: '    if (false) { /* MUTANT */',
    why: 'Readings are taken, and the decision runs, on a day with no clear hour.',
  },
  {
    id: 'P94. ★ a planned hour that cannot be worked out reads as no clear hour',
    file: PL,
    find: '      d = hour.error == null',
    to: '      d = true /* MUTANT */',
    why: 'A failure is logged as the tariff having no quiet hour.',
  },
  {
    id: 'P95. ★★ a planned hour that cannot be worked out escapes into the tick',
    file: PL,
    find: '      } catch (e: any) {\n        this.hour = { startMin: null, error: String(e?.message ?? e) };',
    to: '      } catch (e: any) {\n        if (e) throw e; /* MUTANT */\n        this.hour = { startMin: null, error: String(e?.message ?? e) };',
    why: 'A warn every minute of the day instead of one held day.',
  },
  {
    id: 'P96. ★ a day with no planned hour logged as a guard that may clear',
    file: PL,
    find: '      this.deps.log(hour.startMin == null ? plannedNoHourLine(d.text) : plannedSkipLine(d.text, hour.startMin));',
    to: '      this.deps.log(plannedSkipLine(d.text, startMin)); /* MUTANT */',
    why: 'The line says the day is checked again each minute when nothing will clear.',
  },
  {
    id: 'P97. the skip line names 21:00 whatever the hour',
    file: PL,
    find: '      this.deps.log(hour.startMin == null ? plannedNoHourLine(d.text) : plannedSkipLine(d.text, hour.startMin));',
    to: '      this.deps.log(hour.startMin == null ? plannedNoHourLine(d.text) : plannedSkipLine(d.text)); /* MUTANT */',
    why: 'The line names the wrong end of a moved hour.',
  },
  {
    id: 'P98. a day with no planned hour logs at midnight',
    file: PL,
    find: '    const startMin = hour.startMin ?? PLANNED_REBUILD_START_MIN;',
    to: '    const startMin = hour.startMin ?? 0; /* MUTANT */',
    why: 'Behaviour before the first preferred time after start-up changes.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant (subset, then the full suite on a subset pass) is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-session-self-heal', mutants: MUTANTS.map((m) => ({ file: MOD, ...m })), subset: SUBSET, root: REPO });
