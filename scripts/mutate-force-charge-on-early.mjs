#!/usr/bin/env node
/**
 * mutate-force-charge-on-early.mjs — committed harness for v1.214.0: the EARLY re-issue of the force-charge ON.
 *
 * Over the 21 nights to 2026-12-11 a slot missed the first ON on 10 of the 20 force-charged nights; a slot that takes the ON
 * reads ON within one to two minutes, and the re-issue at the 15-minute check recovered 12 of 13. A slot of ours in the pool
 * still reading OFF under the ceiling FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS (6 min) after the ON's writes finished is now
 * sent the ON again, once, while less than FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS (9 min) has passed since them; the
 * re-issue at the 15-minute check (FORCE_CHARGE_ON_VERIFY_AFTER_MS, still timed from the ON's writes) and its budget
 * (FORCE_CHARGE_ON_MAX_RETRIES) stand. Each mutant below removes or moves one rule of that.
 *
 * (W) THE WINDOW (nightForceCharge.ts forceChargeOnEarlyRetryDue and its constants): from 6 min after the ON's writes
 *     finished, never at or past 9; past the ON's own write cooldown by a tick; measured from the writes' finish, as the
 *     15-minute check measures it, never from the ON's write-ahead stamp.
 * (G) THE GATES: the re-issue's own: the grid known present, the host healthy, not inside FORCE_CHARGE_ON_RETRY_CUTOFF_MS
 *     of the write window's end (writeWindowEndMs: the on-peak guard included).
 * (O) ONCE: one early re-issue per ON; none once a re-issue of the 15-minute check is on the record.
 * (S) THE SLOTS: `notOn` only (slots of ours in the pool reading OFF under the ceiling): never a slot reading ON, at the
 *     ceiling or out of the pool, and none at all in the all-exempt doubt (every slot OFF at the ceiling, none ON), where
 *     the 15-minute check re-issues to all of them as before.
 * (D) THE DECISION (verifyForceChargeOn): the early re-issue returned when due; the 15-minute re-issue waits out the early
 *     writes' cooldown, and its budget does not count the early one.
 * (R) THE RECORD across a restart (nightChargeActuator.ts coerceActuationState).
 * (C) THE COUNT (forceChargeOnReissuesMade) and its texts: the early one and those of the 15-minute check together; NaN
 *     where the record's count is not a non-negative integer (the morning account then says nothing of re-issues); the
 *     failure handler shows such a count as it stands; the push says "again" after a re-issue.
 * (L) THE LEDGER (forceChargeOnReissueColumns): 'omit' leaves out the NULLs; each column from its own field.
 * (H) THE HANDLER (index.ts runForceChargeTick, onEarlyRetry; and the slots onRetry records): spent before its writes,
 *     re-stamped when they finished, handed back when every write was rate-limited; it never touches the 15-minute
 *     check's anchor or budget; logged at info; the 15-minute re-issue's slots recorded, and cleared on its hand-back.
 * (F) WHETHER A SECOND RE-ISSUE FITS (forceChargeOnSecondReissueFits) and the early line that says so: (review) the 15-min
 *     check predicted on the 60-s tick, after the early writes' cooldown, from the write window's end (the on-peak guard
 *     included; none with no window end); 'fits' only with a whole tick to spare before the cutoff, 'may' within a tick of
 *     it, 'none' where no tick can send it; judged on the live record after the early writes, and worded each way.
 * (V) THE v1.214.0 REVIEW's other holds: the write block refuses the early re-issue before anything is spent or written; a
 *     rate-limited early write is counted (one rate-limited on every slot is handed back); the ON-failure log's cut-off
 *     note, word for word (lineForceCharge.test.ts T24).
 *
 * FCE-i … FCE-xxvii are the design's E-i … E-xxvii, each anchored on the code as it shipped: the early re-issue goes to
 * `notOn` (not `pending`), the test that a 15-minute re-issue is on the record is `forceChargeOnRetries !== 0` (the
 * design's `nowMs - forceChargeOnAtMs >= VERIFY` is gone), and the failure handler reads the count through `made`.
 * FCE-xxviii onward hold the rules the shipped code added; FCE-xl onward, the rules the v1.214.0 review found unheld
 * (FCE-xxxv … FCE-xxxix re-anchored on the review's forceChargeOnSecondReissueFits).
 *
 *   node scripts/mutate-force-charge-on-early.mjs [--only <id prefix>]
 *
 * ★ Every id starts FCE- (no other harness uses it). Anchor-asserted (each anchor matches exactly once); every mutant must
 *   TYPECHECK; each mutant names the test files that must kill it, and only those run for it (no full-suite step). Run with
 *   MUTATE_CONCURRENCY=4, on a GREEN tree.
 *
 * index.ts starts a server when imported, so no test can import it: the handler (H) and the failure's count are held by the
 * source checks of test/forceChargeOnEarly.test.ts E12, and the failure's cut-off note by test/lineForceCharge.test.ts T24.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NFC = resolve(REPO, 'server/src/nightForceCharge.ts');
const ACT = resolve(REPO, 'server/src/nightChargeActuator.ts');
const IDX = resolve(REPO, 'server/src/index.ts');
const NT = resolve(REPO, 'server/src/notify.ts');

const T_EARLY = 'test/forceChargeOnEarly.test.ts';
const T_ON = 'test/forceChargeOn.test.ts';
const T_EDGES = 'test/edges.test.ts';
const T_LINE = 'test/lineForceCharge.test.ts';
const TESTS = [T_EARLY, T_ON, T_EDGES];

// ── anchors more than one mutant changes ──
const WINDOW = '  if (since < FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS || since >= FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS) return null;';
const CUTOFF = '  if (s.windowEndMs == null || nowMs >= writeWindowEndMs(s)! - FORCE_CHARGE_ON_RETRY_CUTOFF_MS) return null;';
const CALL = '  const early = forceChargeOnEarlyRetryDue(s, nowMs, o, notOn, since);';
const RESTAMP = '      : { ...nightActuationMem, forceChargeOnEarlyRetryAtMs: Date.now() });';
const COUNT_GUARD = "  if (!(typeof late === 'number' && Number.isInteger(late) && late >= 0)) return Number.NaN;";
const FAILED_COUNT = '    const reissues = Number.isNaN(made) ? state.forceChargeOnRetries : made;';
const FITS = "  return checkAtMs + FORCE_CHARGE_TICK_MS < cutoffAtMs ? 'fits' : 'may';";
const FITS_GUARD = "  if (anchor == null || s.windowEndMs == null || s.forceChargeOnRetries >= FORCE_CHARGE_ON_MAX_RETRIES) return 'none';";
const CHECK_AT = '  const checkAtMs = nowMs + Math.ceil((dueAtMs - nowMs) / FORCE_CHARGE_TICK_MS) * FORCE_CHARGE_TICK_MS;';

const MUTANTS = [
  /* ── W: the window ── */
  {
    id: 'FCE-i. ★★★ the early re-issue falls due inside the ON\'s own write cooldown',
    file: NFC, tests: TESTS,
    find: 'export const FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS = 6 * 60_000;',
    to: 'export const FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS = 4 * 60_000; /* MUTANT */',
    why: 'The early write to a slot whose ON went out under 5 min before comes back rate-limited: it never reaches the panel, and it is handed back to repeat on the next tick.',
  },
  {
    id: 'FCE-ii. ★★★ the window has no lower bound',
    file: NFC, tests: TESTS,
    find: WINDOW,
    to: '  if (since >= FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS) return null; /* MUTANT */',
    why: 'The tick after the ON re-issues it to every slot whose readback has not caught up: the writes fall inside the ON\'s cooldown and are rate-limited.',
  },
  {
    id: 'FCE-iii. ★★★ the window has no latest bound',
    file: NFC, tests: TESTS,
    find: WINDOW,
    to: '  if (since < FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS || nowMs < 0) return null; /* MUTANT */',
    why: 'An early re-issue held by a gate goes at +14: the 15-min re-issue a minute later falls inside its cooldown and waits, and the warning moves with it.',
  },
  {
    id: 'FCE-iv. ★★ the latest bound is the 15-min check itself',
    file: NFC, tests: TESTS,
    find: 'export const FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS = FORCE_CHARGE_ON_VERIFY_AFTER_MS - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS;',
    to: 'export const FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS = FORCE_CHARGE_ON_VERIFY_AFTER_MS; /* MUTANT */',
    why: 'See FCE-iii: the 15-min re-issue is no longer a cooldown and a tick clear of the latest early one.',
  },
  {
    id: 'FCE-xxviii. ★★★ the window is measured from the ON\'s write-ahead stamp, not from its writes\' finish',
    file: NFC, tests: TESTS,
    find: CALL,
    to: '  const early = forceChargeOnEarlyRetryDue(s, nowMs, o, notOn, nowMs - s.forceChargeOnAtMs!); /* MUTANT */',
    why: 'ON writes that took minutes (a PUT has no timeout of its own; a hanging one is a likely reason a slot missed the ON) shrink the window or leave none: the early re-issue is lost where it is likeliest to be needed.',
  },
  /* ── G: the gates ── */
  {
    id: 'FCE-vii. ★★★ the early re-issue ignores the cutoff before the window end',
    file: NFC, tests: TESTS,
    find: CUTOFF,
    to: '  if (s.windowEndMs == null) return null; /* MUTANT */',
    why: 'An ON written in the last 20 min is re-issued inside them: its write shares the per-slot cooldown with the window-end OFF, which can then come back rate-limited while the slot charges past the close.',
  },
  {
    id: 'FCE-viii. ★★★ the cutoff runs from the window close, not the write window\'s end (the on-peak guard lost)',
    file: NFC, tests: TESTS,
    find: CUTOFF,
    to: '  if (s.windowEndMs == null || nowMs >= s.windowEndMs - FORCE_CHARGE_ON_RETRY_CUTOFF_MS) return null; /* MUTANT */',
    why: 'On a night whose on-peak hour starts before the window close, a grid charge is started inside the hour before on-peak.',
  },
  {
    id: 'FCE-ix. ★★★ the early re-issue skips the grid and vitals gates',
    file: NFC, tests: TESTS,
    find: '  if (o.gridPresent !== true || o.vitalsRed) return null;',
    to: '  if (nowMs < 0) return null; /* MUTANT */',
    why: 'A grid charge is started with the grid unknown or the host unhealthy, which the start and the 15-min re-issue both refuse.',
  },
  /* ── O: once ── */
  {
    id: 'FCE-v. ★★★ the early re-issue is not one-shot',
    file: NFC, tests: TESTS,
    find: '  if (s.forceChargeOnEarlyRetryAtMs != null || notOn.length === 0) return null;',
    to: '  if (nowMs < 0 || notOn.length === 0) return null; /* MUTANT */',
    why: 'The ON is re-sent every tick from +6 to +9 to a slot that keeps reading OFF: three writes, two of them rate-limited by the first.',
  },
  {
    id: 'FCE-vi. ★★★ the 15-min re-issue\'s record no longer stops an early one',
    file: NFC, tests: TESTS,
    find: '  if (s.forceChargeOnRetries !== 0) return null;',
    to: '  /* MUTANT */',
    why: 'After a 15-min re-issue that reached the panel, its own grace re-opens an early window 6-9 min later: a third write, which the budget of one re-issue at the check was meant to bound.',
  },
  /* ── S: the slots ── */
  {
    id: 'FCE-x. ★★★ the early re-issue goes to every slot of ours',
    file: NFC, tests: TESTS,
    find: CALL,
    to: '  const early = forceChargeOnEarlyRetryDue(s, nowMs, o, ours, since); /* MUTANT */',
    why: 'Slots already reading ON, at the panel\'s ceiling, or out of the pool are written again: a Core the panel stopped at its ceiling is switched back on.',
  },
  {
    id: 'FCE-xxix. ★★★ the early re-issue goes to `pending` (the all-exempt doubt re-issued early)',
    file: NFC, tests: TESTS,
    find: CALL,
    to: '  const early = forceChargeOnEarlyRetryDue(s, nowMs, o, pending, since); /* MUTANT */',
    why: 'With every slot OFF at the ceiling and none ON (far likelier a bad reading), all three are re-issued at +6 on that reading: the early re-issue is to wait for the 15-min check, which re-issues to them as before.',
  },
  /* ── D: the decision ── */
  {
    id: 'FCE-xi. ★★★ the early re-issue is never sent',
    file: NFC, tests: TESTS,
    find: '  if (early != null) return early;',
    to: '  if (early != null && nowMs < 0) return early; /* MUTANT */',
    why: 'The release before: a slot that missed the ON waits 15 min for its one re-issue.',
  },
  {
    id: 'FCE-xii. ★★★ the 15-min re-issue ignores the cooldown of a slow early one',
    file: NFC, tests: TESTS,
    find: '    if (s.forceChargeOnEarlyRetryAtMs != null && nowMs - s.forceChargeOnEarlyRetryAtMs < FORCE_CHARGE_ON_WRITE_COOLDOWN_MS) return { kind: \'none\' };',
    to: '    if (s.forceChargeOnEarlyRetryAtMs != null && nowMs < 0) return { kind: \'none\' }; /* MUTANT */',
    why: 'An early write that took minutes leaves the 15-min re-issue rate-limited on that slot: it never reaches the panel and the warning follows.',
  },
  {
    id: 'FCE-xiii. ★★★ the early re-issue is counted against the 15-min check\'s budget',
    file: NFC, tests: TESTS,
    find: '  if (s.forceChargeOnRetries < FORCE_CHARGE_ON_MAX_RETRIES) {',
    to: '  if (s.forceChargeOnRetries + (s.forceChargeOnEarlyRetryAtMs != null ? 1 : 0) < FORCE_CHARGE_ON_MAX_RETRIES) { /* MUTANT */',
    why: 'After an early re-issue the 15-min check fails the ON instead of re-issuing it: the re-issue that recovered 12 of 13 is lost on every night the early one went.',
  },
  /* ── R: the record ── */
  {
    id: 'FCE-xiv. ★★★ a restart loses the early re-issue\'s stamp',
    file: ACT, tests: TESTS,
    find: '    forceChargeOnEarlyRetryAtMs: num(o.forceChargeOnEarlyRetryAtMs),',
    to: '    forceChargeOnEarlyRetryAtMs: null, /* MUTANT */',
    why: 'A restart inside the window sends the early re-issue again, and the ledger and the count lose the one that went.',
  },
  /* ── C: the count and its texts ── */
  {
    id: 'FCE-xv. ★★★ the count leaves out the early re-issue',
    file: NFC, tests: TESTS,
    find: '  return (s.forceChargeOnEarlyRetryAtMs != null ? 1 : 0) + late;',
    to: '  return late; /* MUTANT */',
    why: 'The warning, the push and the morning account say "after 1 re-issue" on a night two went, or "none sent" after one.',
  },
  {
    id: 'FCE-xxx. ★★ a count that is not a count reads as none made',
    file: NFC, tests: TESTS,
    find: COUNT_GUARD,
    to: "  if (!(typeof late === 'number' && Number.isInteger(late) && late >= 0)) return 0; /* MUTANT */",
    why: 'A damaged record\'s count prints ", with no re-issue of the ON" on a failed night: the morning account is to say nothing of re-issues it cannot count.',
  },
  {
    id: 'FCE-xxxi. ★★ the record\'s count is taken as it stands',
    file: NFC, tests: TESTS,
    find: COUNT_GUARD,
    to: '  /* MUTANT */',
    why: 'A count of -1 beside an early re-issue sums to 0 ("no re-issue"), and 1.5 to 2.5: a figure no night had.',
  },
  {
    id: 'FCE-xxxii. ★★ a fractional count is a count',
    file: NFC, tests: TESTS,
    find: COUNT_GUARD,
    to: "  if (!(typeof late === 'number' && Number.isFinite(late) && late >= 0)) return Number.NaN; /* MUTANT */",
    why: 'See FCE-xxxi: 2.5 re-issues.',
  },
  {
    id: 'FCE-xxxiii. ★★ a negative count is a count',
    file: NFC, tests: TESTS,
    find: COUNT_GUARD,
    to: "  if (!(typeof late === 'number' && Number.isInteger(late))) return Number.NaN; /* MUTANT */",
    why: 'See FCE-xxxi: -1 beside an early re-issue reads as none made.',
  },
  {
    id: 'FCE-xvi. ★★ the push loses "again"',
    file: NT, tests: TESTS,
    find: "re-issue(s)${o.noRetry ? (o.retries > 0 ? ' (too close to the window end to re-issue again)' : ' (too close to the window end to re-issue)') : ''}. `;",
    to: "re-issue(s)${o.noRetry ? ' (too close to the window end to re-issue)' : ''}. `; /* MUTANT */",
    why: '"after 1 re-issue(s) (too close to the window end to re-issue)" reads as a contradiction on a night the early one went.',
  },
  {
    id: 'FCE-xxiii. ★★ the failure says "none sent" after an early re-issue',
    file: IDX, tests: TESTS,
    find: "${reissues > 0 ? 'no second one' : 'none sent'}",
    to: "${'none sent' /* MUTANT */}",
    why: 'The warning says no re-issue was sent on a night the early one went and the 15-min one was cut off by the window end.',
  },
  {
    id: 'FCE-xxiv. ★★★ the failure counts the 15-min re-issues only',
    file: IDX, tests: TESTS,
    find: FAILED_COUNT,
    to: '    const reissues = state.forceChargeOnRetries; /* MUTANT */',
    why: 'See FCE-xv, in the warning and the push.',
  },
  {
    id: 'FCE-xxxiv. ★★ the failure shows a count that is not a count as none',
    file: IDX, tests: TESTS,
    find: FAILED_COUNT,
    to: '    const reissues = Number.isNaN(made) ? 0 : made; /* MUTANT */',
    why: 'A damaged record\'s count is shown as 0 instead of as it stands, as the release before showed it.',
  },
  /* ── L: the ledger ── */
  {
    id: 'FCE-xvii. ★★★ \'omit\' writes the NULLs',
    file: NFC, tests: TESTS,
    find: '  return Object.fromEntries(Object.entries(all).filter(([, v]) => v != null)) as Partial<ForceChargeOnReissueColumns>;',
    to: '  return all; /* MUTANT */',
    why: 'Every later stamp writes NULL over what the row holds: the early re-issue a restart lost from the record is erased from the ledger.',
  },
  {
    id: 'FCE-xviii. ★★★ the retry-slots column reads the early slots',
    file: NFC, tests: TESTS,
    find: '    force_charge_on_retry_slots: slotColumnText(s.forceChargeOnRetrySlots),',
    to: '    force_charge_on_retry_slots: slotColumnText(s.forceChargeOnEarlyRetrySlots), /* MUTANT */',
    why: 'The ledger says a slot took the 15-min re-issue on a night only the early one went: which re-issue recovers a slot is what the columns are for.',
  },
  /* ── H: the handler ── */
  {
    id: 'FCE-xix. ★★★ the early handler moves the 15-min check\'s anchor',
    file: IDX, tests: TESTS,
    find: RESTAMP,
    to: '      : { ...nightActuationMem, forceChargeOnEarlyRetryAtMs: Date.now(), forceChargeOnLastAttemptMs: Date.now() }); /* MUTANT */',
    why: 'The 15-min re-issue and the failure move 6-9 min later on every night an early one went.',
  },
  {
    id: 'FCE-xx. ★★★ the early handler spends the 15-min check\'s budget',
    file: IDX, tests: TESTS,
    find: '    persistNightActuation({ ...nightActuationMem, forceChargeOnEarlyRetryAtMs: nowMs, forceChargeOnEarlyRetrySlots: [...action.slots] });',
    to: '    persistNightActuation({ ...nightActuationMem, forceChargeOnEarlyRetryAtMs: nowMs, forceChargeOnEarlyRetrySlots: [...action.slots], forceChargeOnRetries: nightActuationMem.forceChargeOnRetries + 1 }); /* MUTANT */',
    why: 'See FCE-xiii, in the handler: the 15-min check fails the ON instead of re-issuing it.',
  },
  {
    id: 'FCE-xxi. ★★★ an early re-issue rate-limited on every slot is still spent',
    file: IDX, tests: TESTS,
    find: '    const handBack = limited === action.slots.length;',
    to: '    const handBack = limited < 0; /* MUTANT */',
    why: 'A re-issue that never reached the panel is on the record and the ledger as made, and no other early one may follow.',
  },
  {
    id: 'FCE-xxii. ★★★ the early re-issue is stamped at its start only',
    file: IDX, tests: TESTS,
    find: RESTAMP,
    to: '      : { ...nightActuationMem }); /* MUTANT */',
    why: 'The 15-min re-issue waits out a cooldown measured from before a slow early write: it can still be rate-limited on that slot.',
  },
  {
    id: 'FCE-xxv. ★★★ the 15-min re-issue records no slots',
    file: IDX, tests: TESTS,
    find: "      forceChargeOnRetrySlots: [...action.slots], // v1.214.0 — the slots it goes to (the ledger's force_charge_on_retry_slots)",
    to: '      /* MUTANT */',
    why: 'The ledger cannot say which slot took the 15-min re-issue: the spacing of the two re-issues cannot be judged.',
  },
  {
    id: 'FCE-xxvi. ★★★ a handed-back 15-min re-issue keeps its slots',
    file: IDX, tests: TESTS,
    find: '      ...(unspent ? { forceChargeOnRetrySlots: null } : {}), // v1.214.0 — it never reached the panel: no slot was re-issued',
    to: '      /* MUTANT */',
    why: 'The ledger names slots for a re-issue the panel never received.',
  },
  {
    id: 'FCE-xxvii. ★★ the early re-issue is logged as a warning',
    file: IDX, tests: TESTS,
    find: '    app.log.info(`night-charge: force-charge ON not yet applied',
    to: '    app.log.warn(/* MUTANT */ `night-charge: force-charge ON not yet applied',
    why: 'A slot missed the first ON on 10 of 20 nights and a re-issue took it: a warning on each is noise beside the one that comes after the last re-issue the window allows.',
  },
  /* ── F: whether a second re-issue fits ── */
  {
    id: 'FCE-xxxv. ★★ a second re-issue always fits',
    file: NFC, tests: TESTS,
    find: FITS,
    to: "  return 'fits'; /* MUTANT */",
    why: 'Within a tick of the cutoff the early line promises a 15-min re-issue that a tick read early, or lost, leaves to fall inside the last 20 min of the window: the warning minutes later says "no second one".',
  },
  {
    id: 'FCE-xxxvi. ★★ a second re-issue never fits',
    file: NFC, tests: TESTS,
    find: FITS,
    to: "  return 'none'; /* MUTANT */",
    why: 'Every early line says no second re-issue follows, on nights the 15-min check sends one.',
  },
  {
    id: 'FCE-xxxvii. ★★ a 15-min check due AT the cutoff may still go',
    file: NFC, tests: TESTS,
    find: "  if (dueAtMs >= cutoffAtMs) return 'none';",
    to: "  if (dueAtMs > cutoffAtMs) return 'none'; /* MUTANT */",
    why: 'verifyForceChargeOn declares the failure (noRetry) at the cutoff itself: the line would say a re-issue may follow where no tick can send one.',
  },
  {
    id: 'FCE-xxxviii. ★★ a second re-issue fits after the 15-min one is spent',
    file: NFC, tests: TESTS,
    find: FITS_GUARD,
    to: "  if (anchor == null || s.windowEndMs == null) return 'none'; /* MUTANT */",
    why: 'The record\'s answer ignores the budget: a re-issue promised where none can be sent.',
  },
  {
    id: 'FCE-xxxix. ★★ the early line always promises the second re-issue',
    file: IDX, tests: TESTS,
    find: "    const next = second === 'fits'",
    to: '    const next = nowMs >= 0 /* MUTANT */',
    why: 'See FCE-xxxv, in the log line itself.',
  },
  /* ── F (review): the check on its tick, after the early writes' cooldown ── */
  {
    id: 'FCE-xl. ★★★ the 15-min check is predicted at its instant, not on a tick',
    file: NFC, tests: TESTS,
    find: CHECK_AT,
    to: '  const checkAtMs = dueAtMs; /* MUTANT */',
    why: 'The review\'s night: an ON 35m30s before the close, its check due 28 s before the cutoff, comes on the 60-s tick 30 s past it and fails with no re-issue, after a line that promised one.',
  },
  {
    id: 'FCE-xli. ★★ the check is counted to the tick before it is due',
    file: NFC, tests: TESTS,
    find: CHECK_AT,
    to: '  const checkAtMs = nowMs + Math.floor((dueAtMs - nowMs) / FORCE_CHARGE_TICK_MS) * FORCE_CHARGE_TICK_MS; /* MUTANT */',
    why: 'See FCE-xl: a tick before the check is due sends nothing, and the one that does is a tick later than the line counted.',
  },
  {
    id: 'FCE-xlii. ★★★ no tick of margin before the cutoff',
    file: NFC, tests: TESTS,
    find: FITS,
    to: "  return checkAtMs < cutoffAtMs ? 'fits' : 'may'; /* MUTANT */",
    why: 'A check whose tick is under a tick before the cutoff is promised: that tick read a few seconds early (or lost to the in-flight lock) falls short of the check, and the next is inside the last 20 min.',
  },
  {
    id: 'FCE-xliii. ★★ the margin\'s tick AT the cutoff still fits',
    file: NFC, tests: TESTS,
    find: FITS,
    to: "  return checkAtMs + FORCE_CHARGE_TICK_MS <= cutoffAtMs ? 'fits' : 'may'; /* MUTANT */",
    why: 'See FCE-xlii: the tick after the check\'s, at the cutoff itself, re-issues nothing (verifyForceChargeOn).',
  },
  {
    id: 'FCE-xliv. ★★★ the check does not wait out the early writes\' cooldown',
    file: NFC, tests: TESTS,
    find: '  const dueAtMs = Math.max(anchor + FORCE_CHARGE_ON_VERIFY_AFTER_MS, earlyAt != null ? earlyAt + FORCE_CHARGE_ON_WRITE_COOLDOWN_MS : anchor);',
    to: '  const dueAtMs = anchor + FORCE_CHARGE_ON_VERIFY_AFTER_MS; /* MUTANT */',
    why: 'Early writes that took minutes hold the 15-min re-issue until their cooldown has run (verifyForceChargeOn): the line promises one that then falls inside the last 20 min.',
  },
  {
    id: 'FCE-xlv. ★★★ the line is judged on the record the tick read, before the early writes',
    file: IDX, tests: TESTS,
    find: '    const second = forceChargeOnSecondReissueFits(nightActuationMem, nowMs);',
    to: '    const second = forceChargeOnSecondReissueFits(state, nowMs); /* MUTANT */',
    why: 'That record holds no early re-issue yet: the cooldown of the writes just made is not waited out (see FCE-xliv).',
  },
  {
    id: 'FCE-xlvi. ★★ a check within a tick of the cutoff is said to send none',
    file: IDX, tests: TESTS,
    find: "      : second === 'may'",
    to: '      : nowMs < 0 /* MUTANT */',
    why: 'The line says "no second re-issue" where a tick read late sends one, and the warning later counts it.',
  },
  {
    id: 'FCE-xlvii. ★★★ the cutoff runs from the window close, not the write window\'s end (the on-peak guard lost)',
    file: NFC, tests: TESTS,
    find: '  const cutoffAtMs = writeWindowEndMs(s)! - FORCE_CHARGE_ON_RETRY_CUTOFF_MS;',
    to: '  const cutoffAtMs = s.windowEndMs - FORCE_CHARGE_ON_RETRY_CUTOFF_MS; /* MUTANT */',
    why: 'On a night whose on-peak guard ends the write window first, the line promises a re-issue that verifyForceChargeOn refuses (noRetry), and the warning says "no second one".',
  },
  {
    id: 'FCE-xlviii. ★★ with no window end the on-peak guard stands in',
    file: NFC, tests: TESTS,
    find: FITS_GUARD,
    to: "  if (anchor == null || s.forceChargeOnRetries >= FORCE_CHARGE_ON_MAX_RETRIES) return 'none'; /* MUTANT */",
    why: 'verifyForceChargeOn sends no re-issue on a record with no window end; the line would promise one from the guard alone.',
  },
  /* ── V: the review's other holds ── */
  {
    id: 'FCE-xlix. ★★★ the write block does not stop the early re-issue',
    file: IDX, tests: TESTS,
    find: 'early re-issue refused — ${blocked}`); return; }',
    to: 'early re-issue refused — ${blocked}`); /* MUTANT */ }',
    why: 'With two panels visible and none pinned (or the pinned one gone), the early re-issue logs "refused" and still writes Charge Now to a panel that may not be the house\'s, and is spent.',
  },
  {
    id: 'FCE-l. ★★★ a rate-limited early write is not counted',
    file: IDX, tests: TESTS,
    find: "source: { ua: 'night-force-charge-retry-early' } });\n      if (r.rateLimited === true) limited++;",
    to: "source: { ua: 'night-force-charge-retry-early' } });\n      /* MUTANT */",
    why: 'An early re-issue rate-limited on every slot never reached the panel but stays on the record and the ledger as made: the warning and the push count it, and no other early one may follow.',
  },
  {
    id: 'FCE-li. ★★ the ON-failure\'s cut-off note on the wrong failures',
    file: IDX, tests: [T_LINE],
    find: "    const cutNote = !action.noRetry ? ''",
    to: "    const cutNote = action.noRetry ? '' /* MUTANT */",
    why: 'The warning says "under 20 min of the window left" after a 15-min re-issue that went, and nothing on a failure the window end did cut off.',
  },
  {
    id: 'FCE-lii. ★★ the ON-failure\'s cut-off note loses its reason',
    file: IDX, tests: [T_LINE],
    find: ': under ${Math.round(FORCE_CHARGE_ON_RETRY_CUTOFF_MS / 60_000)} min of the window left, so the window-end OFF is never held behind one)',
    to: ') /* MUTANT */',
    why: 'The warning says "(none sent)" with no reason: a forfeit cut off by the window end reads as a re-issue that was skipped.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-force-charge-on-early', mutants: MUTANTS, subset: [], root: REPO, perMutantTests: true, typecheck: true, fullSuite: false });
