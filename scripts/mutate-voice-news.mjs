#!/usr/bin/env node
/**
 * mutate-voice-news.mjs — committed mutation harness for v1.229.2 (server/src/voiceNews.ts): what is news to the house.
 *
 * WHY COMMITTED: with the panel listed offline for some seconds, the speakers announced a Core that had been silent for months and then a
 * critical that had stood for days, both as new. Each rule that prevents it keeps something from being said, so each has to be shown to keep
 * back that and nothing else: an alarm that is not said leaves no trace.
 *
 *   node scripts/mutate-voice-news.mjs
 *
 * ★ Every mutation is ANCHOR-ASSERTED: if `find` is not present exactly once the harness ABORTS.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VN = resolve(REPO, 'server/src/voiceNews.ts');
const BC = resolve(REPO, 'server/src/broadcast.ts');
const TT = resolve(REPO, 'server/src/ttsService.ts');
const AM = resolve(REPO, 'server/src/alertMonitor.ts');

const SUBSET = ['test/voiceNews.test.ts'];

const MUTANTS = [
  {
    id: 'i. ★★★ the tick reads the published set alone (every release before)',
    file: BC,
    find: '    const raw = publishedForVoice(store.get(), tickNow); // v1.229.2 — with the criticals that are only out of sight',
    to: '    const raw = (store.get().alerts ?? []) as Alert[]; /* MUTANT */',
    why: 'THE CASE: a standing critical is announced as new after every drop-out of its device.',
  },
  {
    id: 'ii. ★★ a critical out of sight stands for most of an hour',
    file: VN,
    find: 'export const CRITICAL_OUT_OF_SIGHT_MS = 5 * 60_000;',
    to: 'export const CRITICAL_OUT_OF_SIGHT_MS = 50 * 60_000; /* MUTANT */',
    why: 'A Core that went dark in fault would keep the condition red, and every warning beside it unspoken.',
  },
  {
    id: 'iii. ★★ …or for seconds',
    file: VN,
    find: 'export const CRITICAL_OUT_OF_SIGHT_MS = 5 * 60_000;',
    to: 'export const CRITICAL_OUT_OF_SIGHT_MS = 5_000; /* MUTANT */',
    why: 'The drop-out of two minutes is announced again.',
  },
  {
    id: 'iv. ★★★ it does not yield the words',
    file: VN,
    find: '    if (stands) standing.push({ ...was.alert, codeUnread: true });',
    to: '    if (stands) standing.push(was.alert); /* MUTANT */',
    why: '"Alarm system is blind" rises beside it and is never named: the old fault is, a second time.',
  },
  {
    id: 'v. ★★★ over as soon as its device is back',
    file: VN,
    find: 'export const LOOKED_AGAIN_MS = EVAL_INTERVAL_MS * 1.5;',
    to: 'export const LOOKED_AGAIN_MS = 0; /* MUTANT */',
    why: 'The set is that of the look at which the device was away: five seconds of it are announced after all.',
  },
  {
    id: 'vi. ★★ a device back before the voice has looked counts as read all along',
    file: VN,
    find: '      const justBack = flipped != null && p.nowMs - flipped < LOOKED_AGAIN_MS;',
    to: '      const justBack = false; /* MUTANT */',
    why: 'The voice looks every ten seconds and the drop-out took five.',
  },
  {
    id: 'vii. ★★ a critical that was out of sight is over at once when its device has been back for a while',
    file: VN,
    find: '      if (was.lost == null && !justBack) {',
    to: '      if (!justBack) { /* MUTANT */',
    why: 'A body that is new again after an old one is no flip: the set may still be the one without it.',
  },
  {
    id: 'viii. ★★ on a code no longer sent, its time starts again each time it is published',
    file: VN,
    find: '    else if (a.codeUnread !== true) p.seen.set(',
    to: '    else p.seen.set( /* MUTANT */',
    why: 'Five minutes more on top of the half hour for which alerts.ts keeps it.',
  },
  {
    id: 'ix. a card louder than its voice is taken at the card',
    file: VN,
    find: "    if ((a.voiceSeverity ?? a.severity) !== 'critical' ||",
    to: "    if (a.severity !== 'critical' || /* MUTANT */",
    why: 'A warning of the voice would be kept as if it were a critical.',
  },
  {
    id: 'x. ★★ warnings are kept too',
    file: VN,
    find: "    if ((a.voiceSeverity ?? a.severity) !== 'critical' ||",
    to: '    if ( /* MUTANT */',
    why: 'The rule is for criticals: a warning out of sight would hold back the all-clear.',
  },
  {
    id: 'xi. ★★ only an alert that names its device is kept',
    file: VN,
    find: '    const sourceSn = a.sourceSn ?? alertSourceSn(a.id, sns) ?? undefined;',
    to: '    const sourceSn = a.sourceSn; /* MUTANT */',
    why: 'Most alerts of a Core carry its serial in the id alone.',
  },
  {
    id: 'xii. an alert of a device that is not listed is kept',
    file: VN,
    find: ' || sourceSn == null || p.devices[sourceSn] == null) p.seen.delete(a.id);',
    to: ' || sourceSn == null) p.seen.delete(a.id); /* MUTANT */',
    why: 'It was never read, so nothing can show that it is over.',
  },
  {
    id: 'xiii. ★★★ a critical whose time has run out is forgotten',
    file: VN,
    find: "    was.lost = stands ? 'stands' : 'unread';",
    to: "    was.lost = 'stands'; /* MUTANT */",
    why: '"The critical alarm has cleared" with a battery last read too hot, in a Core that has gone dark.',
  },
  {
    id: 'xiv. ★★★ a battery temperature read from the panel is judged by its battery',
    file: AM,
    find: '  return isPanelSlotTempId(p.id) ? !panelSlotTempLeftOnRecord(p.id) : fallingEdgeFrozenByEvidence(p);',
    to: '  return fallingEdgeFrozenByEvidence(p); /* MUTANT */',
    why: 'The battery is dark all along: an alarm that the panel has read as over would stand on, and never count as read.',
  },
  {
    id: 'xv. ★★★ "Device offline" is spoken at once',
    file: BC,
    find: '    .filter((a) => !offlineUnconfirmed(a, nowMs, onsetOf(a.id)))\n',
    to: '    /* MUTANT */\n',
    why: 'Five seconds of silence, ninety of speech, and an all-clear three minutes on.',
  },
  {
    id: 'xvi. ★★ one whose start is not noted yet counts as standing',
    file: VN,
    find: '  return onsetMs == null || nowMs - onsetMs < confirmMs;',
    to: '  return onsetMs != null && nowMs - onsetMs < confirmMs; /* MUTANT */',
    why: 'The alert monitor notes a start after it has published the alert.',
  },
  {
    id: 'xvii. ★★ every warning waits for the minute',
    file: VN,
    find: "  if (alert.severity !== 'warning' || !alert.id.startsWith('offline-')) return false;",
    to: "  if (alert.severity !== 'warning') return false; /* MUTANT */",
    why: 'The others are held where they arise, each for its own reason and time.',
  },
  {
    id: 'xviii. ★★★ a warning of more than a day carries no mark',
    file: BC,
    find: '    .map((a) => (isOldNews(a, nowMs, onsetOf(a.id)) ? { ...a, oldNews: true as const } : a));',
    to: '    .map((a) => a); /* MUTANT */',
    why: 'The Core silent for months is named in place of what has just happened.',
  },
  {
    id: 'xix. ★★★ the mark does not yield the words',
    file: TT,
    find: 'x.oldNews || x.saidBefore ? 3 : (x.codeUnread',
    to: 'x.oldNews ? 0 : /* MUTANT */ x.saidBefore ? 3 : (x.codeUnread',
    why: 'Likewise.',
  },
  {
    id: 'xx. a warning is old news after an hour',
    file: VN,
    find: 'export const OLD_NEWS_MS = 24 * 60 * 60_000;',
    to: 'export const OLD_NEWS_MS = 60 * 60_000; /* MUTANT */',
    why: 'One that rose in the afternoon under a critical, and was never spoken, would not be named in the evening.',
  },
  {
    id: 'xxi. a critical can be old news',
    file: VN,
    find: "  return alert.severity === 'warning' && onsetMs != null && nowMs - onsetMs >= OLD_NEWS_MS;",
    to: '  return onsetMs != null && nowMs - onsetMs >= OLD_NEWS_MS; /* MUTANT */',
    why: 'A critical never yields for its age.',
  },
  {
    id: 'xxii. ★★★ the age of "Device offline" is the noted start alone',
    file: VN,
    find: '  return listed == null ? noted : Math.min(listed, noted ?? listed);',
    to: '  return noted; /* MUTANT */',
    why: 'It is noted anew at a restart once it is a week old: months of silence are news again, for a day.',
  },
  {
    id: 'xxiii. ★★ …or the younger of the two',
    file: VN,
    find: 'Math.min(listed, noted ?? listed)',
    to: 'Math.max(listed, noted ?? listed) /* MUTANT */',
    why: 'Likewise.',
  },
  {
    id: 'xxiv. ★★ a repeat turns to old news',
    file: BC,
    find: '    if (pickPrimaryAlert(now.counted, level)?.oldNews) return {',
    to: '    if (false) return { /* MUTANT */',
    why: 'The warning it was armed with is over, and the speakers read out the one of months ago in its place.',
  },
  {
    id: 'xxv. ★★★ after a red the old warning is read out (every release before)',
    file: BC,
    find: "      afterRed = l === 'yellow' && prevLevel === 'red'; // v1.229.2",
    to: '      afterRed = false; /* MUTANT */',
    why: 'The end of every critical is announced as the "Device offline" of a Core that has been silent for months.',
  },
  {
    id: 'xxvi. ★★★ "has cleared" is said where no critical was',
    file: BC,
    find: "      afterRed = l === 'yellow' && prevLevel === 'red'; // v1.229.2",
    to: "      afterRed = l === 'yellow'; /* MUTANT */",
    why: 'The first announcement of a warning that stands at the start would be the end of an alarm nobody had.',
  },
  {
    id: 'xxvii. ★★★ "has cleared" beside a critical that nobody has read as over',
    file: BC,
    find: '      const notRead = criticalsLeftUnread(criticalsSeen);',
    to: '      const notRead: string[] = []; /* MUTANT */',
    why: 'A Core that has gone dark with its battery last read too hot; a slot whose code the panel no longer says.',
  },
  {
    id: 'xxviii. ★★★ …and with a critical standing that the condition does not count',
    file: BC,
    find: "      if (allClearSpeechBlocked(alerts)) return 'a critical alert is still active';\n",
    to: '      /* MUTANT */\n',
    why: 'The reserve alarm has speakers of its own; it is a critical all the same.',
  },
  {
    id: 'xxix. ★★★ the tick does not ask whether it would be true',
    file: BC,
    find: '    if (untrue != null) {',
    to: '    if (false) { /* MUTANT */',
    why: 'Both.',
  },
  {
    id: 'xxx. ★★ the Spanish words are those of the old warning',
    file: BC,
    find: '    if (saysCriticalCleared(level, conditionNamePool(alerts), afterRed)) return CRITICAL_CLEARED_MESSAGE_ES; // v1.229.2',
    to: '    /* MUTANT */',
    why: 'The two languages would say two things.',
  },
  {
    id: 'xxxi. ★★ it is said though a younger warning stands',
    file: VN,
    find: "  return level === 'yellow' && afterRed && pickPrimaryAlert(counted, 'yellow')?.oldNews === true;",
    to: "  return level === 'yellow' && afterRed; /* MUTANT */",
    why: 'A warning that came under the critical would not be named at all.',
  },
  {
    id: "xxxii. ★★★ \"All clear\" of a battery that fell silent in fault (v1.231.0)",
    file: BC,
    find: "    const lost = level !== 'green' ? [] : lostFromSight(); // v1.231.0",
    to: "    const lost: string[] = []; /* MUTANT */",
    why: "Its cells were last read as too hot, and nobody has read them since.",
  },
  {
    id: "xxxiii. ★★★ …and the set of what it speaks for is never filled",
    file: BC,
    find: "    for (const a of namePool) spokenFor.add(a.id); // v1.231.0\n",
    to: "    /* MUTANT */\n",
    why: "The same.",
  },
  {
    id: "xxxiv. ★★ one Core that stays away silences every later all-clear",
    file: BC,
    find: "    if (l === 'green') spokenFor.clear(); // v1.231.0",
    to: "    // MUTANT",
    why: "The alarms of the others would end without a word, for months.",
  },
  {
    id: "xxxv. ★★ an all-clear is dropped in the minute in which the Core is back",
    file: BC,
    find: "    if (level === 'green' && lostReadAgain()) return; // v1.231.0",
    to: "    // MUTANT",
    why: "It is read as over half a minute later, and nobody is told.",
  },
  {
    id: "xxxvi. ★★★ a restart forgets what nobody has read as over (v1.231.0)",
    file: BC,
    find: "  for (const id of takeUpCriticals(criticalsSeen, persistedCondition?.criticalsOpen)) spokenFor.add(id);\n",
    to: "  /* MUTANT */\n",
    why: "\"All clear. All stations report normal.\" a few minutes after it, of a battery last read as too hot.",
  },
  {
    id: "xxxvii. ★★★ …or takes it up and does not ask about it",
    file: BC,
    find: "  for (const id of takeUpCriticals(criticalsSeen, persistedCondition?.criticalsOpen)) spokenFor.add(id);\n",
    to: "  takeUpCriticals(criticalsSeen, persistedCondition?.criticalsOpen); /* MUTANT */\n",
    why: "The same.",
  },
  {
    id: "xxxviii. ★★★ only what was out of sight already goes on record",
    file: VN,
    find: ".filter(([id]) => spokenFor.has(id))",
    to: ".filter(([id, s]) => s.lost != null && spokenFor.has(id)) /* MUTANT */",
    why: "A Core that falls silent with the restart itself.",
  },
  {
    id: "xxxix. ★★ …and what the condition has not spoken for, too",
    file: VN,
    find: ".filter(([id]) => spokenFor.has(id))",
    to: "/* MUTANT */",
    why: "A bench spare would silence the house's all-clear after every restart.",
  },
  {
    id: "xl. ★★★ it is not written down",
    file: BC,
    find: "          criticalsOpen, // v1.231.0 (takeUpCriticals)\n",
    to: "          /* MUTANT */\n",
    why: "As xxxvi.",
  },
  {
    id: "xli. ★★ a record without it stops the speakers",
    file: VN,
    find: "onRecord != null && typeof onRecord === 'object' ? onRecord : {}",
    to: "onRecord as object /* MUTANT */",
    why: "The first start of this version finds none.",
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-voice-news', mutants: MUTANTS, subset: SUBSET, root: REPO });
