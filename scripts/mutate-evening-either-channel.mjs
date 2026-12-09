#!/usr/bin/env node
/**
 * mutate-evening-either-channel.mjs — v1.213.0: the evening announcement on either channel, the low finish, and the 22:30 wait.
 *
 *   R   the rules of the evening's announcement (eveningNotice.ts)
 *   J   the evening job (index.ts, run by test/eveningNotice.test.ts as its own text)
 *   B   the speakers' confirmation handed on (broadcast.ts)
 *   L   the low finish and the line night's flag (notify.ts)
 *   C   the record, the card and the wiring
 *   W   the wait to 22:30 (nightChargeAdvisor.eveningBasisDefers, pvRefusalStands)
 *
 *   node scripts/mutate-evening-either-channel.mjs
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EN = resolve(REPO, 'server/src/eveningNotice.ts');
const IX = resolve(REPO, 'server/src/index.ts');
const BR = resolve(REPO, 'server/src/broadcast.ts');
const NO = resolve(REPO, 'server/src/notify.ts');
const AC = resolve(REPO, 'server/src/nightChargeActuator.ts');
const AD = resolve(REPO, 'server/src/nightChargeAdvisor.ts');
const CT = resolve(REPO, 'web/src/cards/nightChargeText.ts');
const SUBSET = ['test/eveningNotice.test.ts', 'test/nightCloseFlag.test.ts', 'test/eveningWait.test.ts', 'test/consentNoticeReplay.test.ts', 'test/eveningPushOrder.test.ts'];

const DUE = 'return !o.spokenUnconfirmed && o.nowMs - o.spokenAtMs >= SPOKEN_NOTICE_RETRY_GAP_MS;';
const DUEHEAD = 'if (!o.speakersAlone || o.spokenAtMs == null) return true;';
const NEXT = 'return by <= o.cutoffAtMs && !o.quietAt(t) && !o.quietAt(by) ? t : null;';
const NEXTHEAD = 'if (!o.enabled || o.spokenAtMs == null || o.spokenUnconfirmed) return null;';
const ARMS = 'return o.onlyChannel ? a.ok === true : spokenNoticeConfirmed(a);';
const STANDS = 'return o.nowMin < o.cutoffMin && o.armed.day === o.day && !o.armed.cancelled;';
const SPEAK = '      && spokenNoticeDue({ speakersAlone, spokenAtMs: notice.spokenAtMs, spokenUnconfirmed: notice.spokenUnconfirmed, nowMs: Date.now() });';
const LOW = 'return announced - read > LOW_FINISH_TOLERANCE_PTS ? { read: round1(read), announced: round1(announced) } : null;';
const LOWIF = 'const low = flagged == null && nightLine == null && ownLine == null ? lowFinish(o.cost) : null;';
const BANNER = '  if (a.revertedAtMs != null && a.closeFlag) {\n'
  + "    const restore = a.revertVerifiedAtMs != null ? `reserve restored to ${prior}%` : `reserve restore to ${prior}% sent`;\n"
  + '    return { text: `Night charge: ${a.closeFlag} — ${restore}.`, settled: false, cancel: null };\n'
  + '  }\n';
const WAIT = '    || (plan.cushionOnly?.transient === true && !(plan.chargeTonight === true && pvRefusalStands(plan.pvBasisRefusedBy)))\n';

const MUTANTS = [
  /* ── R ── */
  { id: 'R1. ★★★ a dispatch that timed out counts as heard', file: EN,
    find: '  return a.ok === true && a.verified === true;', to: '  return a.ok === true; /* MUTANT */',
    why: 'A write arms on a notice nobody may have heard.' },
  { id: 'R2. ★★★ an answer that says nothing of it counts as confirmed', file: EN,
    find: '  return a.ok === true && a.verified === true;', to: '  return a.ok === true && a.verified !== false; /* MUTANT */',
    why: 'Silence is not a confirmation.' },
  { id: 'R3. ★★★ the notice is spoken every minute while the push fails', file: EN, find: DUE, to: 'return true; /* MUTANT */',
    why: 'Up to ninety announcements of one plan in an evening.' },
  { id: 'R4. ★★★ the notice is spoken once and never again', file: EN, find: DUE, to: 'return false; /* MUTANT */',
    why: 'One speaker failure at 21:30, nothing played, costs the night.' },
  { id: 'R5. ★★ a push that went waits on the gap too', file: EN, find: DUEHEAD, to: 'if (o.spokenAtMs == null) return true; /* MUTANT */',
    why: 'The notice beside the push that arms the night is dropped.' },
  { id: 'R12. ★★★ a notice that went out unconfirmed is said again', file: EN, find: DUE, to: 'return o.nowMs - o.spokenAtMs >= SPOKEN_NOTICE_RETRY_GAP_MS; /* MUTANT */',
    why: 'It may have been heard: every 16 minutes the house is told again of a charge nothing armed.' },
  { id: 'R13. ★★★ NOTIFY_CHANNEL none: a notice that went out does not arm', file: EN, find: ARMS, to: 'return spokenNoticeConfirmed(a); /* MUTANT */',
    why: 'A timed-out notice the house heard leaves the night unarmed, on the only channel there is to correct it.' },
  { id: 'R14. ★★★ standing in for a failed push, a timed-out notice arms', file: EN, find: ARMS, to: 'return a.ok === true; /* MUTANT */',
    why: 'The owner chose: a notice the speakers confirmed.' },
  { id: 'R15. ★★★ the card promises an attempt the minute tick runs at the cutoff', file: EN,
    find: '  const by = t + SPOKEN_ATTEMPT_SLACK_MS;', to: '  const by = t; /* MUTANT */', why: 'Due 22:59, it runs at the 23:00 tick, which latches instead.' },
  { id: 'R16. ★★★ the card promises an attempt the tick runs inside quiet hours', file: EN, find: NEXT, to: 'return by <= o.cutoffAtMs && !o.quietAt(t) ? t : null; /* MUTANT */',
    why: 'Due 21:59:40, it runs at 22:00 and is held.' },
  { id: 'R17. ★★★ the card promises the spoken notice again after one that went out', file: EN, find: NEXTHEAD, to: 'if (!o.enabled || o.spokenAtMs == null) return null; /* MUTANT */',
    why: 'See R12: a promise of an attempt never made.' },
  { id: 'R18. ★★ the card says nothing of a notice that may have been heard', file: EN,
    find: '          : o.spokenUnconfirmed === true\n', to: '          : (false as boolean) /* MUTANT */\n', why: 'The house heard "Charging"; the card does not say it is not armed.' },
  { id: 'R19. ★★ a deferred minute keeps the per-minute promise', file: EN,
    find: '        : o.deferred === true\n', to: '        : (false as boolean) /* MUTANT */\n', why: 'Nothing is tried until 22:30 while the card says every minute.' },
  { id: 'R6. ★★ the gap is open at its end', file: EN, find: DUE, to: DUE.replace('>= SPOKEN', '> SPOKEN').replace(';', '; /* MUTANT */'),
    why: 'The boundary.' },
  { id: 'R7. ★★★ the owed push outlives the cutoff', file: EN, find: STANDS, to: 'return o.armed.day === o.day && !o.armed.cancelled; /* MUTANT */',
    why: 'A phone buzzes at 3 AM with the evening plan.' },
  { id: 'R8. ★★★ the owed push says "armed" of a cancelled night', file: EN, find: STANDS, to: 'return o.nowMin < o.cutoffMin && o.armed.day === o.day; /* MUTANT */',
    why: 'An announcement of a write that will not happen.' },
  { id: 'R9. ★★★ the owed push goes for another evening\'s arm', file: EN, find: STANDS, to: 'return o.nowMin < o.cutoffMin && !o.armed.cancelled; /* MUTANT */',
    why: 'Its figures are not the standing arm\'s.' },
  { id: 'R10. ★★ yesterday\'s evening carries over', file: EN,
    find: 'return n != null && n.day === day ? n :', to: 'return n != null ? n : /* MUTANT */',
    why: 'Tonight starts inside last night\'s gap.' },
  { id: 'R11. ★★★ the words deny an arm that stands', file: EN,
    find: '  const state = o.priorArmStands\n', to: '  const state = (false as boolean) /* MUTANT */\n',
    why: '"nothing is armed" over Saturday\'s arm, which writes.' },
  /* ── J ── */
  { id: 'J1. ★★★ THE DEFECT: a failed push skips the second channel', file: IX,
    find: '      if (armedCandidate == null) throw e;\n', to: '      throw e; /* MUTANT */\n',
    why: 'No spoken notice, no reserve, no charge.' },
  { id: 'J2. ★★★ a failed push counts as delivered', file: IX,
    find: "    const haNotifyDelivered = pushError == null && cfg.channel !== 'none';", to: "    const haNotifyDelivered = cfg.channel !== 'none'; /* MUTANT */",
    why: 'A write nobody was told of fires.' },
  { id: 'J3. ★★★ a hold\'s failed push is swallowed', file: IX,
    find: '      if (armedCandidate == null) throw e;\n', to: '      /* MUTANT */\n',
    why: 'The evening latches with nothing sent.' },
  { id: 'J4. ★★★ any accepted dispatch arms', file: IX,
    find: "        audibleDelivered = spokenNoticeArms(a, { onlyChannel: cfg.channel === 'none' });", to: '        audibleDelivered = a.ok === true; /* MUTANT */',
    why: 'See R1: wired at the job.' },
  { id: 'J4b. ★★★ the job never reads NOTIFY_CHANNEL none as the only channel', file: IX,
    find: "spokenNoticeArms(a, { onlyChannel: cfg.channel === 'none' });", to: 'spokenNoticeArms(a, { onlyChannel: false }); /* MUTANT */', why: 'See R13.' },
  { id: 'J5. ★★★ the gap never reaches the job', file: IX, find: SPEAK, to: '      && true; /* MUTANT */',
    why: 'See R3.' },
  { id: 'J5b. ★★★ the job forgets a notice went out', file: IX, find: SPEAK, to: SPEAK.replace('spokenUnconfirmed: notice.spokenUnconfirmed', 'spokenUnconfirmed: false /* MUTANT */'),
    why: 'See R12.' },
  { id: 'J6. ★★ the gap runs from a stamp never made', file: IX,
    find: '      eveningNotice = { ...notice, spokenAtMs: Date.now(), spokenUnconfirmed: spokenOut };\n', to: '      /* MUTANT */\n',
    why: 'See R3.' },
  { id: 'J6b. ★★★ a notice that went out is never marked', file: IX,
    find: '        spokenOut = a.ok && !spokenNoticeConfirmed(a);', to: '        spokenOut = false; /* MUTANT */', why: 'See R12.' },
  { id: 'J7. ★★★ the card is left reading "armed"', file: IX,
    find: '        await sendDrawerCard(cfg, eveningUndeliveredMessage({', to: '        if (false as boolean) await sendDrawerCard(cfg, eveningUndeliveredMessage({ /* MUTANT */',
    why: 'The owner goes to bed on a charge that will not happen.' },
  { id: 'J8. ★★★ an undelivered evening latches', file: IX,
    find: '        throw new Error(`nothing armed: the push failed (${pushError}) and the spoken notice is not confirmed`);\n', to: '        /* MUTANT */\n',
    why: 'One failed minute costs the night.' },
  { id: 'J9. ★★ the push a spoken-only night owes is forgotten', file: IX,
    find: '          eveningNotice = { ...eveningNotice, pushOwed: msg };\n', to: '          /* MUTANT */\n',
    why: 'The phone never learns of the charge.' },
  { id: 'J10. ★★ a push is owed on a night whose push went', file: IX,
    find: '        if (pushError != null) {\n          eveningNotice = { ...eveningNotice, pushOwed: msg };\n', to: '        if (true as boolean) { /* MUTANT */\n          eveningNotice = { ...eveningNotice, pushOwed: msg };\n',
    why: 'Every evening is pushed twice.' },
  { id: 'J11. ★★★ the cutoff is not told', file: IX,
    find: '        eveningNotice = { ...eveningNotice, undelivered };\n', to: '        /* MUTANT */\n',
    why: 'The night is lost in a log line, as before.' },
  { id: 'J12. ★★ an undelivered write outlives the attempt that armed or held', file: IX,
    find: '{ ...eveningNoticeFor(eveningNotice, today), undelivered: null };', to: '{ ...eveningNoticeFor(eveningNotice, today) }; /* MUTANT */',
    why: 'A hold is called a charge that did not arm.' },
  { id: 'J13. ★★★ the web card is not told at the cutoff', file: IX,
    find: '  if (reason != null) {\n    writeNightChargeLatch({ ...readNightChargeLatch(),', to: '  if (reason != null && (false as boolean)) { /* MUTANT */\n    writeNightChargeLatch({ ...readNightChargeLatch(),',
    why: 'It leads with the charge\'s expected figure.' },
  { id: 'J14. ★★ the cutoff\'s words go out every minute', file: IX,
    find: '  eveningNotice = { ...n, undelivered: null };\n', to: '  /* MUTANT */\n',
    why: 'Said once.' },
  { id: 'J15. ★★★ the cutoff path never calls it', file: IX,
    find: '    await closeUndeliveredEvening(today, cutoffMin); // v1.213.0\n', to: '    /* MUTANT */\n',
    why: 'See J11.' },
  { id: 'J16. ★★ a sent push stays owed', file: IX,
    find: "    eveningNotice = { ...n, pushOwed: null };\n    app.log.info(", to: "    /* MUTANT */\n    app.log.info(",
    why: 'The plan is pushed every minute to 23:00.' },
  { id: 'J17. ★★★ a prior arm is called superseded whether or not the new one was announced', file: IX,
    find: '      if (haNotifyDelivered || audibleDelivered) {\n        // v1.79.0', to: "      if (nightActuationMem.day != null && priorArmSuperseded(nightActuationMem, today)) recorder.recordNightOutcome(nightActuationMem.day, {}); /* MUTANT */\n      if (haNotifyDelivered || audibleDelivered) {\n        // v1.79.0",
    why: 'The ledger closes an arm that is still going to write.' },
  /* ── B ── */
  { id: 'B1. ★★★ announce drops the confirmation', file: BR,
    find: '{ ok: true, verified: r.verified === true }', to: '{ ok: true, verified: true } /* MUTANT */',
    why: 'See R1: at its source.' },
  /* ── L ── */
  { id: 'L1. ★★★ no finish is low', file: NO, find: LOW, to: 'return null; /* MUTANT */', why: 'The rule.' },
  { id: 'L2. ★★★ any gap is low', file: NO, find: LOW, to: LOW.replace('LOW_FINISH_TOLERANCE_PTS', '0 /* MUTANT */'),
    why: 'A 50% reserve held at 49% is a failure every night.' },
  { id: 'L3. ★★ a gap of one point is low', file: NO, find: LOW, to: LOW.replace('> LOW', '>= LOW').replace(': null;', ': null; /* MUTANT */'), why: 'See L2.' },
  { id: 'L4. ★★★ a reading hours after the close is the close\'s', file: NO,
    find: '  if (cost == null || cost.readLate === true) return null;', to: '  if (cost == null) return null; /* MUTANT */',
    why: 'A pool read at noon "fell short".' },
  { id: 'L5. ★★★ a low finish overwrites a named failure', file: NO, find: LOWIF, to: LOWIF.replace('flagged == null && ', '/* MUTANT */ '),
    why: 'The slot that refused is no longer named.' },
  { id: 'L6. ★★★ a line night is judged on the announced level', file: NO, find: LOWIF, to: LOWIF.replace(' && nightLine == null && ownLine == null', ' /* MUTANT */'),
    why: 'It has a close account of its own.' },
  { id: 'L7. ★★ the close is said twice', file: NO,
    find: '    if (!closeSaid) night += ', to: '    night += /* MUTANT */ ', why: 'Two statements of one reading.' },
  { id: 'L8. ★★ a reserve-only low finish gives no figures', file: NO,
    find: '    if (!closeSaid) night += ', to: '    if (false as boolean) night += /* MUTANT */ ', why: 'A failure with no reading behind it.' },
  { id: 'L9. ★★★ the flag never leaves the summary', file: NO,
    find: '    return { closeFlag: flagged.title, message: {', to: '    return { closeFlag: null /* MUTANT */, message: {',
    why: 'The card reads "Completed".' },
  { id: 'L10. ★★ a line night has no flag', file: NO,
    find: 'closeFlag: nightLine != null ? lineCloseFlag(fc, nightLine, lineRead) : null,', to: 'closeFlag: null, /* MUTANT */',
    why: 'See L9.' },
  { id: 'L11. ★★ a line night that held is flagged for a force-charge it did not need', file: NO,
    find: "    case 'neverStarted': return read == null ? 'force-charge did not run' : null;", to: "    case 'neverStarted': return 'force-charge did not run'; /* MUTANT */", why: 'A failure that cost nothing.' },
  { id: 'L12. ★★ a line night\'s late reading judges its close', file: NO,
    find: 'const lineRead = o.closeReadLate !== true && ', to: 'const lineRead = /* MUTANT */ ', why: 'See L4.' },
  /* ── C ── */
  { id: 'C1. ★★★ the card reads "Completed" over a failure', file: CT, find: BANNER, to: '  /* MUTANT */\n', why: 'The defect.' },
  { id: 'C2. ★★ the failure is shown muted', file: CT, find: BANNER, to: BANNER.replace('settled: false', 'settled: true /* MUTANT */'), why: 'It reads as settled.' },
  { id: 'C3. ★★★ the flag shows on a night still standing', file: CT, find: BANNER, to: BANNER.replace('a.revertedAtMs != null && a.closeFlag', 'a.closeFlag /* MUTANT */'),
    why: 'Its Cancel is gone.' },
  { id: 'C4. ★★★ a restart loses the flag', file: AC,
    find: '    closeFlag: str(o.closeFlag),\n', to: '    closeFlag: null, /* MUTANT */\n', why: 'The card goes back to "Completed".' },
  { id: 'C5. ★★★ the flag is never stamped', file: IX,
    find: '    if (account.closeFlag != null) persistNightActuation(', to: '    if (false as boolean) persistNightActuation( /* MUTANT */ ', why: 'See C1.' },
  /* ── S: the speakers as the arming channel (review of v1.213.0) ── */
  { id: 'S1. ★★★ the monitor replays a notice the job retries itself', file: IX,
    find: "{ consentNotice: true, selfRetried: speakersAlone }", to: "{ consentNotice: true, selfRetried: false /* MUTANT */ }",
    why: 'A deferred replay, never counted, tells the house of a charge that never arms.' },
  { id: 'S2. ★★★ selfRetried never reaches the deferred retry', file: BR,
    find: "      if (ownRetry) scheduleBroadcastRetry(", to: "      if (true as boolean) scheduleBroadcastRetry( /* MUTANT */", why: 'See S1.' },
  { id: 'S3. ★★★ a timed-out dispatch is confirmed', file: BR,
    find: "    return { ok: errors.length === 0, errors, verified: errors.length === 0 && !deliveryUnverified };",
    to: "    return { ok: errors.length === 0, errors, verified: errors.length === 0 }; /* MUTANT */",
    why: 'A notice nobody may have heard arms the night.' },
  { id: 'S4. ★★★ the card says nothing of tonight while the speakers are tried', file: IX,
    find: "    if (pushError != null && armedCandidate != null) await correctCard(speakNow);", to: "    /* MUTANT */",
    why: 'For a minute of speech the card is yesterday\'s, or none.' },
  { id: 'S5. ★★★ a confirmed notice leaves the card reading "not armed"', file: IX,
    find: "          try { await sendDrawerCard(cfg, msg); } catch (e: any) {", to: "          try { /* MUTANT */ } catch (e: any) {",
    why: 'The night is armed and its card says otherwise until morning.' },
  { id: 'S6. ★★★ the card promises a spoken notice in quiet hours', file: EN, find: NEXT, to: 'return by <= o.cutoffAtMs ? t : null; /* MUTANT */',
    why: 'A medium announcement is held in quiet hours: the card names an attempt that cannot play.' },
  { id: 'S7. ★★ the card promises the speakers when they are off', file: EN, find: NEXTHEAD, to: 'if (o.spokenAtMs == null || o.spokenUnconfirmed) return null; /* MUTANT */',
    why: 'See S6.' },
  { id: 'S9. ★★★ the line warning is silenced by an undelivered evening', file: IX,
    find: "refusal === ARM_UNDELIVERED_REASON ? null : refusal);", to: "refusal); /* MUTANT */",
    why: 'The only message naming the outage line and Charge Now never goes.' },
  { id: 'S11. ★★ the card calls a restore the panel never read back "restored"', file: CT,
    find: "    const restore = a.revertVerifiedAtMs != null ? `reserve restored to ${prior}%` : `reserve restore to ${prior}% sent`;",
    to: "    const restore = `reserve restored to ${prior}%`; /* MUTANT */", why: 'The summary said "sent"; the card claims more than is known.' },
  { id: 'S12. ★★ a grid loss reads "Completed" on the card', file: NO,
    find: "    return { closeFlag: cancelled ? null : 'stopped (grid lost)', message: {", to: "    return { closeFlag: null, message: { /* MUTANT */",
    why: 'The night stopped early and the card calls it completed.' },
  /* ── T: the second review ── */
  { id: 'T1. ★★★ a 24:00 cutoff is never closed', file: IX,
    find: '  await closePastUndeliveredEvening(today); // v1.213.0 (review)\n', to: '  /* MUTANT */\n',
    why: 'No last message, and the web card leads with a charge nothing armed all night.' },
  { id: 'T2. ★★★ an evening is closed the minute after it failed', file: IX,
    find: '  if (n == null || n.day === today || n.undelivered == null) return;', to: '  if (n == null || n.undelivered == null) return; /* MUTANT */',
    why: '"Did not arm" at 21:31, with ninety minutes of attempts left.' },
  { id: 'T3. ★★★ a stale-panel minute keeps the card\'s promises', file: IX,
    find: "then planning on the last reading (disclosed).`);\n      }\n      await cardForDeferredEvening(today, cutoffMin); // v1.213.0 (review)\n",
    to: "then planning on the last reading (disclosed).`);\n      }\n      /* MUTANT */\n", why: 'See R19.' },
  { id: 'T4. ★★★ a basis that waits keeps the card\'s promises', file: IX,
    find: "then deciding on what is known.`);\n      }\n      await cardForDeferredEvening(today, cutoffMin); // v1.213.0 (review)\n",
    to: "then deciding on what is known.`);\n      }\n      /* MUTANT */\n", why: 'See R19.' },
  { id: 'T5. ★★ the deferred card is the ordinary one', file: IX,
    find: 'cutoffText: fmtMinuteOfDay(cutoffMin), final: false, deferred: true,', to: 'cutoffText: fmtMinuteOfDay(cutoffMin), final: false, deferred: false, /* MUTANT */',
    why: 'See R19.' },
  { id: 'T6. ★★★ the card says "armed" before the push has gone', file: IX,
    find: '        const { cardError } = await sendPushThenCard(cfg, msg);', to: '        await sendNotification(cfg, msg); const cardError = null as string | null; /* MUTANT */',
    why: 'Each minute the push fails, the card claims a write nothing armed.' },
  { id: 'T7. ★★★ sendPushThenCard posts the card first', file: NO,
    find: '  await dispatchMobilePush(\n    cfg.pushTargets,\n    buildMobilePushPayload(msg, { criticalBypassDnd: cfg.criticalBypassDnd }),\n    (target, payload) => callHaService(\'notify\', target, payload, {\n      headersTimeoutMs: NOTIFY_HEADERS_TIMEOUT_MS,\n      bodyTimeoutMs: NOTIFY_BODY_TIMEOUT_MS,\n    }),\n  );\n  try {',
    to: '  await sendDrawerCard(cfg, msg); /* MUTANT */\n  await dispatchMobilePush(\n    cfg.pushTargets,\n    buildMobilePushPayload(msg, { criticalBypassDnd: cfg.criticalBypassDnd }),\n    (target, payload) => callHaService(\'notify\', target, payload, {\n      headersTimeoutMs: NOTIFY_HEADERS_TIMEOUT_MS,\n      bodyTimeoutMs: NOTIFY_BODY_TIMEOUT_MS,\n    }),\n  );\n  try {',
    why: 'See T6, at its source.' },
  { id: 'T8. ★★ a card that fails after the push went reads as a failed announcement', file: NO,
    find: '    return { cardError: String(e?.message ?? e) };', to: '    throw e; /* MUTANT */', why: 'The push went; the job tries the speakers for a night already announced.' },
  { id: 'T9. ★★★ the card\'s cutoff runs seconds past the cutoff minute', file: IX,
    find: '        cutoffAtMs: nowT - (nowT % 60_000) + (cutoffMin - siteMinuteOfDay(nowT)) * 60_000,', to: '        cutoffAtMs: nowT + (cutoffMin - siteMinuteOfDay(nowT)) * 60_000, /* MUTANT */',
    why: 'A notice promised "at about 11:00 PM" beside "until 23:00".' },
  { id: 'T10. ★★ "being tried now" of an attempt quiet hours hold', file: IX,
    find: '          speakingNow: speakingNow && bc.enabled && !quietAt(nowT),', to: '          speakingNow, /* MUTANT */', why: 'See S6.' },
  { id: 'T11. ★★★ THE WRONG WRITE: the too-fast check times the render', file: BR,
    find: '    const playMs = call.callMs ?? dt;', to: '    const playMs = dt; /* MUTANT */',
    why: 'A play HA answered at once after a 7 s render reads as heard, and arms the night after a failed push.' },
  { id: 'T12. ★★★ a render failure is spoken again by the monitor\'s tick', file: BR,
    find: '        if (ownRetry) noteSpokenRenderFailure(', to: '        noteSpokenRenderFailure( /* MUTANT */', why: 'See S1, by the 90 s spoken retry.' },
  { id: 'T13. ★★★ no usable speaker: the monitor retries a notice the job retries', file: BR,
    find: "      deferRetry('all broadcast targets unavailable');", to: "      scheduleBroadcastRetry(level, rung, message, messageEs, 'all broadcast targets unavailable', kind, episode, generation, named); /* MUTANT */",
    why: 'See S1.' },
  { id: 'T14. ★★★ a failed play: the monitor retries a notice the job retries', file: BR,
    find: "      deferRetry('play_announcement failed after in-call retries');", to: "      scheduleBroadcastRetry(level, rung, message, messageEs, 'play_announcement failed after in-call retries', kind, episode, generation, named); /* MUTANT */",
    why: 'See S1.' },
  { id: 'T15. ★★★ a play answered too fast: the monitor retries a notice the job retries', file: BR,
    find: '      deferRetry(`suspiciously fast completion (${playMs}ms)`);', to: '      scheduleBroadcastRetry(level, rung, message, messageEs, `suspiciously fast completion (${playMs}ms)`, kind, episode, generation, named); /* MUTANT */',
    why: 'See S1.' },
  /* ── W ── */
  { id: 'W1. ★★★ THE DEFECT: a decided night waits for the Cores', file: AD, find: WAIT, to: '    || plan.cushionOnly?.transient === true /* MUTANT */\n',
    why: 'An hour less to cancel, for data that cannot arrive.' },
  { id: 'W2. ★★★ no cushion-only plan waits', file: AD, find: WAIT, to: '    /* MUTANT */\n',
    why: 'A restart at 21:10 latches the smaller plan with the full one minutes away.' },
  { id: 'W3. ★★★ a Core-covered night is decided in a start-up', file: AD,
    find: "cancelled: false, latched: false, 'not-needed': false,", to: "cancelled: false, latched: false, 'not-needed': true, /* MUTANT */",
    why: 'See W2: the Cores\' own band is what is being built.' },
  { id: 'W4. ★★★ a panel not read this evening decides it', file: AD,
    find: "advisory: false, 'stale-panel': false,", to: "advisory: false, 'stale-panel': true, /* MUTANT */",
    why: 'No verdict was read.' },
  { id: 'W5. ★★★ a failed balance is not a verdict', file: AD,
    find: 'stale: true, balance: true,', to: 'stale: true, balance: false, /* MUTANT */', why: 'See W1: the nights it was seen on.' },
  { id: 'W7. ★★★ a hold is decided at 21:30 too', file: AD, find: WAIT, to: WAIT.replace('plan.chargeTonight === true && ', '/* MUTANT */ '),
    why: 'An hour more of drain would have armed it (2026-11-02).' },
  { id: 'W8. ★★★ a climatology-tier forecast is a verdict', file: AD,
    find: "  band: false, 'no-capacity': false,", to: "  band: true, 'no-capacity': false, /* MUTANT */",
    why: 'A restart whose weather fetch has not come back latches the cushion-only plan at 21:30 on a night the panel plan passes by 22:30.' },
  { id: 'W9. ★★ a capacity this poll lacks is a verdict', file: AD,
    find: "  band: false, 'no-capacity': false, 'no-capacity-ratio': false, 'no-membership-record': false,",
    to: "  band: false, 'no-capacity': true, 'no-capacity-ratio': true, 'no-membership-record': true, /* MUTANT */", why: 'See W8.' },
  { id: 'W6. ★★ no reason is a verdict', file: AD,
    find: '  return r != null && REFUSAL_STANDS[r.code] === true;', to: '  return r == null || REFUSAL_STANDS[r.code] === true; /* MUTANT */', why: 'See W2.' },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant (subset, then the full suite on a subset pass) is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-evening-either-channel', mutants: MUTANTS, subset: SUBSET, root: REPO });
