#!/usr/bin/env node
/**
 * mutate-reserve-posture.mjs — the below-reserve severity discriminator.
 *
 * WHY COMMITTED: this decides whether a pool at/below the reserve floor PAGES
 * the operator or sits silently on screen. Its failure modes are both silent
 * and opposite: key it wrong and either a genuine breach of a raised owner
 * floor goes unpushed (2026-08-28, the reason this exists), or every night's
 * charge window pages at 23:00 until the operator mutes the channel.
 *
 *   node scripts/mutate-reserve-posture.mjs
 *
 * ★ Anchor-asserted; restores in finally; do not touch the tree while running.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const ALERTS = resolve(SERVER, 'src/alerts.ts');
const ACT = resolve(SERVER, 'src/nightChargeActuator.ts');
const INDEX = resolve(SERVER, 'src/index.ts');
const BUTTON = resolve(REPO, 'web/src/components/RefreshCloudButton.tsx');
const SNAP = resolve(SERVER, 'src/snapshot.ts');
const CMD = resolve(SERVER, 'src/ecoflow/commands.ts');
const SUBSET = ['test/reserveFloorPosture.test.ts', 'test/ownerFloorAttribution.test.ts', 'test/refreshCloudReserve.test.ts', 'test/olderBodyNotShown.test.ts'];

const MUTANTS = [
  {
    id: 'i. ★ the retired magic-number proxy returns (raised owner floor goes silent)',
    file: ALERTS,
    // v1.226.0 — re-pointed: the not-on-grid arm has the steps under our own raise (scripts/mutate-held-reserve.mjs holds their mutants).
    find: "          severity: onGrid ? (arbitrageRaised ? 'info' : 'warning') : raisedUnmeasured ? (nearOwnerFloor || lowBand != null ? 'warning' : 'info') : 'critical',",
    to: "          severity: onGrid ? (reserve <= 15 ? 'warning' : 'info') : raisedUnmeasured ? (nearOwnerFloor || lowBand != null ? 'warning' : 'info') : 'critical', /* MUTANT */",
    why: 'A genuine breach of the 20% owner floor drops to silent info — exactly the regression this release prevents.',
  },
  {
    id: 'ii. ★ arbitrage window pages every night (F14 contract broken)',
    file: ALERTS,
    // v1.226.0 — re-pointed: the not-on-grid arm has the steps under our own raise (scripts/mutate-held-reserve.mjs holds their mutants).
    find: "          severity: onGrid ? (arbitrageRaised ? 'info' : 'warning') : raisedUnmeasured ? (nearOwnerFloor || lowBand != null ? 'warning' : 'info') : 'critical',",
    to: "          severity: onGrid ? 'warning' : raisedUnmeasured ? (nearOwnerFloor || lowBand != null ? 'warning' : 'info') : 'critical', /* MUTANT */",
    why: 'The charge window filling the pool pushes [Medium] nightly — the noise the F14 contract exists to prevent.',
  },
  {
    id: 'iii. ★ off-grid loses its critical',
    file: ALERTS,
    // v1.226.0 — re-pointed: the not-on-grid arm has the steps under our own raise (scripts/mutate-held-reserve.mjs holds their mutants).
    find: "          severity: onGrid ? (arbitrageRaised ? 'info' : 'warning') : raisedUnmeasured ? (nearOwnerFloor || lowBand != null ? 'warning' : 'info') : 'critical',",
    to: "          severity: arbitrageRaised ? 'info' : 'warning', /* MUTANT */",
    why: 'A real outage at the reserve floor stops being an emergency.',
  },
  {
    id: 'iv. push priority dropped from a genuine breach',
    file: ALERTS,
    find: "          ...(onGrid && !arbitrageRaised ? { priority: 'medium' as const } : {}),",
    to: '          /* MUTANT */',
    why: 'The breach is visible but never pushes — the 08-05 #3 defect restored.',
  },
  {
    id: 'v. ★ posture predicate ignores the revert (reserve looks raised forever)',
    file: ACT,
    find: '  return state.appliedAtMs != null && state.revertedAtMs == null && state.foreignSettledAtMs == null;',
    to: '  return state.appliedAtMs != null && state.foreignSettledAtMs == null; /* MUTANT */',
    why: 'After the first night-charge ever, every future floor breach is classified as arbitrage and never pages again.',
  },
  {
    id: 'vi. posture predicate always false',
    file: ACT,
    find: '  return state.appliedAtMs != null && state.revertedAtMs == null && state.foreignSettledAtMs == null;',
    to: '  return false; /* MUTANT */',
    why: 'The nightly charge window pages as a floor breach.',
  },
  {
    id: 'vii. \u2605 runway alarm reads the DEVICE reserve again (nightly phantom AT-RESERVE-FLOOR)',
    file: ACT,
    // v1.187.10 — re-pointed: the condition also holds through the revert readback lag.
    find: '  if (isReserveArbitrageRaised(s) || isRevertSettling(s, liveReservePct, nowMs)) {',
    to: '  if (false) { /* MUTANT */',
    why: 'ownerReserveFloorPct returns the actuator\u2019s own 50% instruction, so the runway alarm reports AT RESERVE FLOOR for the whole charge window every night.',
  },
  {
    id: 'viii. owner floor trusts an out-of-envelope prior',
    file: ACT,
    find: '    if (prior != null && Number.isInteger(prior) && prior >= 10 && prior <= 50) return prior;',
    to: '    if (prior != null) return prior; /* MUTANT */',
    why: 'A corrupt persisted prior becomes the floor every consumer measures against.',
  },
  // v1.231.0 — "Refresh cloud" sends the last word on the reserve.
  {
    id: "ix. ★★★ the raise goes out again after its restore",
    file: ACT,
    find: "  if (read != null && !raised && (ours == null || read.atMs > ours.untilMs)) return { pct: read.pct };\n",
    to: "  if (read != null && /* MUTANT */ (ours == null || read.atMs > ours.untilMs)) return { pct: read.pct };\n",
    why: "The restore was sent and not read back: the panel's last answer is still the raise, and the batteries charge from the grid to it.",
  },
  {
    id: "x. only the active leg is asked",
    file: ACT,
    find: "  const open = p.legs.find((leg) => leg != null && revertOutstanding(leg) && !raiseNeverWent(leg));\n",
    to: "  const open = p.legs.slice(0, 1).find((leg) => leg != null && revertOutstanding(leg) && !raiseNeverWent(leg)); /* MUTANT */\n",
    why: "A charge whose restore is still going on behind the next one holds the reserve, too.",
  },
  {
    id: "xi. ★★ an order of ours is no word",
    file: ACT,
    find: "  let ours = order == null ? null : { pct: order.pct, untilMs: order.atMs + RESERVE_TAKEN_MS };",
    to: "  let ours = null; /* MUTANT */",
    why: "A floor set here is set back to the one it replaced.",
  },
  {
    id: "xii. ★★ …it is one for good",
    file: ACT,
    find: "  if (read != null && !raised && (ours == null || read.atMs > ours.untilMs)) return { pct: read.pct };\n",
    to: "  if (read != null && !raised && ours == null /* MUTANT */) return { pct: read.pct };\n",
    why: "The reserve set in the EcoFlow app since is overwritten.",
  },
  {
    id: "xiii. ★ the route sends the reading whatever stands",
    file: INDEX,
    find: "    currentReserveSoc: again.pct,\n",
    to: "    currentReserveSoc: (store.get().devices[sn]?.projection as any).backupReserveSoc, /* MUTANT */\n",
    why: "The rule is asked and its answer is not used.",
  },
  {
    id: "xiv. the dialog promises that nothing changes",
    file: BUTTON,
    find: "If the reserve has been changed in the EcoFlow app since\n              the panel last reported, this sets it back.\n",
    to: "Nothing changes on the panel. {/* MUTANT */}\n",
    why: "A reserve changed since the last reading is set back without a word.",
  },
  {
    id: "xv. ★★★ it does not wait for the charge to be over",
    file: ACT,
    find: "      if (!open.cancelled && nowMs < (open.revertedAtMs ?? revertDueMs(open) ?? Infinity)) return { none: 'charge' };\n",
    to: "      /* MUTANT */\n",
    why: "What the restore will put back is sent in the middle of the charge, and ends it.",
  },
  {
    id: "xvi. ★★ a charge without an end on record counts as over",
    file: ACT,
    find: "      if (!open.cancelled && nowMs < (open.revertedAtMs ?? revertDueMs(open) ?? Infinity)) return { none: 'charge' };\n",
    to: "      if (!open.cancelled && nowMs < (open.revertedAtMs ?? revertDueMs(open) ?? 0 /* MUTANT */)) return { none: 'charge' };\n",
    why: "As the one before.",
  },
  {
    id: "xvii. ★★ a cancelled one holds the button until its window is over",
    file: ACT,
    find: "      if (!open.cancelled && nowMs < (open.revertedAtMs ?? revertDueMs(open) ?? Infinity)) return { none: 'charge' };\n",
    to: "      if (/* MUTANT */ nowMs < (open.revertedAtMs ?? revertDueMs(open) ?? Infinity)) return { none: 'charge' };\n",
    why: "Its restore is due at once.",
  },
  {
    id: "xviii. ★★★ an order of before the raise stands against it",
    file: ACT,
    find: "    if (order == null || order.atMs < raisedAtMs) {\n",
    to: "    if (order == null) { /* MUTANT */\n",
    why: "The floor goes out in the middle of the charge, and ends it.",
  },
  {
    id: "xix. ★★ one of after the raise does not",
    file: ACT,
    find: "    if (order == null || order.atMs < raisedAtMs) {\n",
    to: "    { /* MUTANT */\n",
    why: "The answer to the raise was lost, and a floor set the morning after is undone.",
  },
  {
    id: "xx. ★ a raise sent once more is as old as the first",
    file: ACT,
    find: "    const raisedAtMs = Math.max(open.applyAttemptedAtMs ?? 0, open.applyLastAttemptMs ?? 0, open.appliedAtMs ?? 0);\n",
    to: "    const raisedAtMs = Math.max(open.applyAttemptedAtMs ?? 0, /* MUTANT */ open.appliedAtMs ?? 0);\n",
    why: "As the one of before the raise.",
  },
  {
    id: "xxi. ★ with nothing on record to put back, nothing is what it sends",
    file: ACT,
    find: "      ours = back == null ? null : { pct: back, untilMs: raisedAtMs };\n",
    to: "      ours = { pct: back as number, untilMs: raisedAtMs }; /* MUTANT */\n",
    why: "The answer would be a reserve of null percent.",
  },
  {
    id: "xxii. ★ a reading of before the raise counts as one of since",
    file: ACT,
    find: "      ours = back == null ? null : { pct: back, untilMs: raisedAtMs };\n",
    to: "      ours = back == null ? null : { pct: back, untilMs: 0 /* MUTANT */ };\n",
    why: "The raise went out over it, and its restore does not put that back.",
  },
  {
    id: "xxiii. ★★ …and one of since does not count",
    file: ACT,
    find: "      ours = back == null ? null : { pct: back, untilMs: raisedAtMs };\n",
    to: "      ours = back == null ? null : { pct: back, untilMs: Infinity /* MUTANT */ };\n",
    why: "Somebody set another reserve in the middle of the charge, and the cloud refused the restore.",
  },
  {
    id: "xxiv. ★★ the raise is never a reserve like any other",
    file: ACT,
    find: " && revertOutstanding(recordInForce(open, p.nightChargeOn, read.atMs));\n",
    to: "; /* MUTANT */\n",
    why: "With night charging switched off nobody takes it back after a day: one that is set then was set by hand.",
  },
  {
    id: "xxv. ★★ …it is one by what is switched on now",
    file: ACT,
    find: " && revertOutstanding(recordInForce(open, p.nightChargeOn, read.atMs));\n",
    to: " && revertOutstanding(recordInForce(open, p.nightChargeOn, nowMs /* MUTANT */));\n",
    why: "The last reading is of the charge itself.",
  },
  {
    id: "xxvi. ★ …it is one with night charging on",
    file: ACT,
    find: " && revertOutstanding(recordInForce(open, p.nightChargeOn, read.atMs));\n",
    to: " && revertOutstanding(recordInForce(open, false /* MUTANT */, read.atMs));\n",
    why: "The reserve that a lost restore left raised is sent once more.",
  },
  {
    id: "xxvii. ★ an order is carried out the second it is sent",
    file: ACT,
    find: "  let ours = order == null ? null : { pct: order.pct, untilMs: order.atMs + RESERVE_TAKEN_MS };",
    to: "  let ours = order == null ? null : { pct: order.pct, untilMs: order.atMs /* MUTANT */ };",
    why: "An answer of half a minute later still reads the old reserve.",
  },
  {
    id: "xxviii. an order ahead of a clock that was set back counts for good",
    file: ACT,
    find: "  const order = p.order != null && p.order.atMs <= nowMs ? p.order : null;",
    to: "  const order = p.order; /* MUTANT */",
    why: "Every reading is older than it.",
  },
  {
    id: "xxix. ★★ the house panel's charge counts for another panel",
    file: INDEX,
    find: "    legs: houseSnOf(store.get().devices) === sn ? [nightActuationMem, nightCycleTrailing] : [],",
    to: "    legs: [nightActuationMem, nightCycleTrailing], /* MUTANT */",
    why: "What the restore of the one puts back is set on the other.",
  },
  {
    id: "xxx. ★★ what the dialog named is not what goes out",
    file: INDEX,
    find: "  if (req.query.pct != null && Number(req.query.pct) !== again.pct) {\n",
    to: "  if (false) { /* MUTANT */\n",
    why: "It may have been open for an hour.",
  },
  {
    id: "xxxi. ★★★ an older answer of the cloud is the panel's last word",
    file: SNAP,
    find: "      if (reservePct != null && !older) {\n",
    to: "      if (reservePct != null) { /* MUTANT */\n",
    why: "After a restart the cloud can serve one of the charge: 50% over the 16% that is set, in the on-peak hours.",
  },
  {
    id: "xxxii. ★★ the panel's last word is not kept over a restart",
    file: SNAP,
    find: ", reserveWord: this.reserveWords.get(sn) };\n",
    to: " }; /* MUTANT */\n",
    why: "The button is refused where it is needed: the panel does not answer.",
  },
  {
    id: "xxxiii. ★★ …it is on file, and not read",
    file: SNAP,
    find: "          if (reserveWord) this.reserveWords.set(sn, reserveWord);\n",
    to: "          /* MUTANT */\n",
    why: "As the one before.",
  },
  {
    id: "xxxiv. ★ …it is read with the panel's first answer",
    file: SNAP,
    find: "    if (this.contentFreshnessPath != null) return this.reserveWords.get(sn) ?? null;\n",
    to: "    return this.reserveWords.get(sn) ?? null; /* MUTANT */\n",
    why: "As the one before, for as long as the panel's answer fails.",
  },
  {
    id: "xxxv. ★★ what came late is as new as its arrival",
    file: SNAP,
    find: "        this.reserveWords.set(sn, { pct: reservePct, atMs: served?.sentMs ?? (before?.pct === reservePct ? Math.max(before.atMs, body.sinceMs ?? 0) : nowQ) });\n",
    to: "        this.reserveWords.set(sn, { pct: reservePct, atMs: /* MUTANT */ (before?.pct === reservePct ? Math.max(before.atMs, body.sinceMs ?? 0) : nowQ) });\n",
    why: "A reading of before an order counts as one of after it.",
  },
  {
    id: "xxxvi. ★ …so is the same answer again, where it has no mark",
    file: SNAP,
    find: "        this.reserveWords.set(sn, { pct: reservePct, atMs: served?.sentMs ?? (before?.pct === reservePct ? Math.max(before.atMs, body.sinceMs ?? 0) : nowQ) });\n",
    to: "        this.reserveWords.set(sn, { pct: reservePct, atMs: served?.sentMs ?? nowQ /* MUTANT */ });\n",
    why: "As the one before.",
  },
  {
    id: "xxxvii. ★★ an order is forgotten at a restart",
    file: INDEX,
    find: "  try { atomicWriteFileSync(RESERVE_ORDERS_PATH, JSON.stringify(Object.fromEntries(reserveOrders))); } catch { /* a lost write costs the memory of it at the next restart */ }\n",
    to: "  /* MUTANT */\n",
    why: "The cloud still answers with the old reserve, and that is what goes out.",
  },
  {
    id: "xxxviii. ★★ …it is on file, and not read",
    file: INDEX,
    find: "  try { return reserveOrdersFromFile(JSON.parse(readFileSync(RESERVE_ORDERS_PATH, 'utf8'))); }\n",
    to: "  try { return new Map(); /* MUTANT */ }\n",
    why: "As the one before.",
  },
  {
    id: "xxxix. ★ a damaged file counts as an order that somebody gave",
    file: ACT,
    find: "    if (typeof pct === 'number' && clampReserveTarget(pct) === pct && typeof atMs === 'number') ",
    to: "    if (typeof atMs === 'number') /* MUTANT */ ",
    why: "A reserve of no percent, or of 90.",
  },
  {
    id: "xl. ★★ an order that the cloud refused counts",
    file: INDEX,
    find: "  if (!orderMayHaveLanded(answer)) return;\n",
    to: "  /* MUTANT */\n",
    why: "The panel never had it.",
  },
  {
    id: "xli. ★★ one whose answer was lost does not",
    file: CMD,
    find: "  return r.outcome === 'success' || r.code === 'local-error';\n",
    to: "  return r.outcome === 'success'; /* MUTANT */\n",
    why: "The panel took it: the reserve of before it goes out.",
  },
  {
    id: "xlii. ★★★ the restore is not noted",
    file: INDEX,
    find: "  noteReserveOrder(shp2.sn, action.restorePct, r);\n",
    to: "  /* MUTANT */\n",
    why: "As with a floor: what the panel sent before it is the last word.",
  },
  {
    id: "xliii. ★★ …nor the one sent again",
    file: INDEX,
    find: "    noteReserveOrder(shp2.sn, action.restorePct, rv);\n",
    to: "    /* MUTANT */\n",
    why: "As the one before.",
  },
  {
    id: "xliv. ★★★ a floor set in Power is not noted",
    file: INDEX,
    find: "    noteReserveOrder(shp2.sn, targetPct, r);\n",
    to: "    /* MUTANT */\n",
    why: "It is undone for as long as the panel is not heard.",
  },
  {
    id: "xlv. ★ what the button sent is not noted",
    file: INDEX,
    find: "  noteReserveOrder(sn, again.pct, result);\n",
    to: "  /* MUTANT */\n",
    why: "An answer of before it counts as the later word.",
  },
  {
    id: "xlvi. ★★★ a raise that the cloud refused at every try counts as a charge",
    file: ACT,
    find: "leg != null && revertOutstanding(leg) && !raiseNeverWent(leg)",
    to: "leg != null && revertOutstanding(leg) /* MUTANT */",
    why: "The cloud takes the panel for offline, and the button that helps sends nothing until the window is over.",
  },
  {
    id: "xlvii. ★★★ …and so does not one whose answer was lost after a refusal",
    file: ACT,
    find: "s.attemptRefusedAtMs === s.applyAttemptedAtMs",
    to: "true /* MUTANT */",
    why: "The panel may have taken the later try: the floor goes out into the charge.",
  },
  {
    id: "xlviii. ★★ …nor one that the panel has read all the same",
    file: ACT,
    find: "  return s.appliedAtMs == null && s.attemptRefusedAtMs != null && ",
    to: "  return s.attemptRefusedAtMs != null && /* MUTANT */ ",
    why: "The panel's own reading says that the charge holds the reserve.",
  },
  {
    id: "xlix. ★★★ …nor one whose answer was lost before a refusal",
    file: INDEX,
    find: "if (!orderMayHaveLanded(r) && (state.applyAttemptedAtMs == null || raiseNeverWent(state)))",
    to: "if (!orderMayHaveLanded(r)) /* MUTANT */",
    why: "The first try may be what holds the reserve.",
  },
  {
    id: "l. ★★★ every try counts as refused",
    file: INDEX,
    find: "if (!orderMayHaveLanded(r) && (state.applyAttemptedAtMs == null || raiseNeverWent(state)))",
    to: "if (state.applyAttemptedAtMs == null || raiseNeverWent(state)) /* MUTANT */",
    why: "A raise whose answer was lost may hold the reserve.",
  },
  {
    id: "li. ★★★ none does",
    file: INDEX,
    find: "persistNightActuation({ ...nightActuationMem, attemptRefusedAtMs: nowMs });",
    to: "{ /* MUTANT */ }",
    why: "As xlvi.",
  },
  {
    id: "lii. ★★ a restart forgets it",
    file: ACT,
    find: "    attemptRefusedAtMs: num(o.attemptRefusedAtMs),\n",
    to: "    attemptRefusedAtMs: null, /* MUTANT */\n",
    why: "As xlvi, from the next start on.",
  },
  {
    id: "liii. ★★★ an order is timed by its answer",
    file: INDEX,
    find: "{ pct, atMs: now - answer.durationMs }",
    to: "{ pct, atMs: now /* MUTANT */ }",
    why: "One sent before the raise of a charge and given up after it is the last word: the floor goes out into the charge.",
  },
  {
    id: "liv. ★★★ the order whose answer comes last is the last",
    file: ACT,
    find: "  return known != null && known.atMs > next.atMs && known.atMs <= nowMs ? known : next;",
    to: "  return next; /* MUTANT */",
    why: "A floor set in Power is undone by one that was sent before it and given up after it.",
  },
  {
    id: "lv. ★ one of before the clock was set back stays the last",
    file: ACT,
    find: "known.atMs > next.atMs && known.atMs <= nowMs ? known : next",
    to: "known.atMs > next.atMs ? known : next /* MUTANT */",
    why: "No order counts until that time has come again.",
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-reserve-posture', mutants: MUTANTS, subset: SUBSET, root: REPO, fullSuite: false });
