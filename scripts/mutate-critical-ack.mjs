#!/usr/bin/env node
/**
 * mutate-critical-ack.mjs — committed mutation harness for v1.230.0: the alarms that stand (server/src/criticalAck.ts, newAlarms.ts,
 * standingAlarms.ts), the critical the words name (voiceNews.criticalNewsFirst, redReplayGate), and the battery units whose own connection is
 * an advisory (shp2Membership.coreFeedIsAdvisory). v1.230.1: the faults that the EcoFlow app explains (ecoflow/errorCodes.ts), and when
 * a fault began (criticalAck.ts, recorder.runSince).
 *
 * WHY COMMITTED: a battery unit's error code was announced once, early on a weekend morning, and stood for days before anybody knew of it; and
 * the alarm that came beside it later was announced in its words. Each rule here makes the house say something, or keeps it from saying
 * something, and neither kind leaves a trace when it is wrong.
 *
 *   node scripts/mutate-critical-ack.mjs
 *
 * ★ Every mutation is ANCHOR-ASSERTED: if `find` is not present exactly once the harness ABORTS.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CA = resolve(REPO, 'server/src/criticalAck.ts');
const NA = resolve(REPO, 'server/src/newAlarms.ts');
const SA = resolve(REPO, 'server/src/standingAlarms.ts');
const VN = resolve(REPO, 'server/src/voiceNews.ts');
const BC = resolve(REPO, 'server/src/broadcast.ts');
const RG = resolve(REPO, 'server/src/redReplayGate.ts');
const MB = resolve(REPO, 'server/src/shp2Membership.ts');
const AL = resolve(REPO, 'server/src/alerts.ts');
const TT = resolve(REPO, 'server/src/ttsService.ts');
const EC = resolve(REPO, 'server/src/ecoflow/errorCodes.ts');
const AM = resolve(REPO, 'server/src/alertMonitor.ts');
const RC = resolve(REPO, 'server/src/recorder.ts');
const IX = resolve(REPO, 'server/src/index.ts');

const SUBSET = ['test/criticalAck.test.ts', 'test/coreFeedAdvisory.test.ts', 'test/redReplayGate.test.ts', 'test/codeRunSince.test.ts'];

const MUTANTS = [
  {
    id: 'a1. ★★★ nothing is a fault in the equipment',
    file: CA,
    find: "  if (a.severity === 'critical' && a.category === 'Thermal') return true;",
    to: '  if (a.id) return false; /* MUTANT */',
    why: 'THE CASE: an error code is announced once and never again.',
  },
  {
    id: 'a2. ★★ a prediction is one',
    file: CA,
    find: "  if (a.source === 'learned') return false;",
    to: '  /* MUTANT */',
    why: 'What a model expects is not what a part reports.',
  },
  {
    id: 'a3. ★★ every temperature is one',
    file: CA,
    find: "  if (a.severity === 'critical' && a.category === 'Thermal') return true;",
    to: "  if (a.category === 'Thermal') return true; /* MUTANT */",
    why: 'A cold battery on a winter morning would be repeated twice a day.',
  },
  {
    id: 'a4. ★★★ the warnings that are one are not',
    file: CA,
    find: "const EQUIPMENT_WARNINGS: readonly string[] = ['shp2-src-hw-', 'dpu-pvh-err-', 'dpu-pvl-err-', 'pack-defective-'];",
    to: 'const EQUIPMENT_WARNINGS: readonly string[] = []; /* MUTANT */',
    why: 'A battery slot without its hardware link would be said once.',
  },
  {
    id: 'a5. ★★ they are, and are not on the page',
    file: CA,
    find: "(a.severity === 'critical' || isEquipmentFault(a)) && a.annunciate !== false",
    to: "a.severity === 'critical' && a.annunciate !== false /* MUTANT */",
    why: 'Nothing to acknowledge them with, and no reminder either.',
  },
  {
    id: 'a6. ★★ an alarm that is for nobody is on the page',
    file: CA,
    find: "(a.severity === 'critical' || isEquipmentFault(a)) && a.annunciate !== false",
    to: "(a.severity === 'critical' || isEquipmentFault(a)) /* MUTANT */",
    why: 'A bench spare, or a battery unit that is in maintenance.',
  },
  {
    id: 'b1. ★★★ an acknowledgement ends with the first drop-out of the panel',
    file: CA,
    find: 'export const CRITICAL_GONE_MS = 30 * 60_000;',
    to: 'export const CRITICAL_GONE_MS = 0; /* MUTANT */',
    why: 'Each one takes the alarms with it for some seconds: the fault would be new again, and repeated again.',
  },
  {
    id: 'b2. ★★★ …or never',
    file: CA,
    find: '    if (nowMs - rec.lastMs > CRITICAL_GONE_MS) {',
    to: '    if (false) { /* MUTANT */',
    why: 'The same fault next month would count as seen.',
  },
  {
    id: 'b3. ★★★ it holds for every error code of the slot',
    file: CA,
    find: 'export const criticalKey = (a: Pick<Alert, \'id\' | \'fault\'>): string => (a.fault ? `${a.id}|${a.fault}` : a.id);',
    to: "export const criticalKey = (a: Pick<Alert, 'id' | 'fault'>): string => a.id; /* MUTANT */",
    why: 'Another code is another fault, and nobody has seen it.',
  },
  {
    id: 'b4. ★ a fault whose code has just changed is as old as the first code',
    file: CA,
    find: ' && ![...recs.keys()].some((k) => k.startsWith(`${a.id}|`)) ? onset : nowMs,',
    to: ' ? onset : nowMs, /* MUTANT */',
    why: '"has stood for 6 days" of a fault of this minute.',
  },
  {
    id: 'b5. ★★★ it does not survive a restart',
    file: CA,
    find: '      sinceMs: v.sinceMs, seenMs: v.seenMs, lastMs: nowMs, ackMs,',
    to: '      sinceMs: v.sinceMs, seenMs: v.seenMs, lastMs: nowMs, ackMs: null, /* MUTANT */',
    why: 'Every update would start the reminders again.',
  },
  {
    id: 'b6. ★★ a record counts as gone since it was written',
    file: CA,
    find: '      sinceMs: v.sinceMs, seenMs: v.seenMs, lastMs: nowMs, ackMs,',
    to: '      sinceMs: v.sinceMs, seenMs: v.seenMs, lastMs: v.seenMs, ackMs, /* MUTANT */',
    why: 'The alarms come back one by one after a start; the first look would find it gone for days.',
  },
  {
    id: 'b7. ★★★ acknowledged, though it could not be saved',
    file: CA,
    find: '      if (fresh.length > 0 && !persist()) {',
    to: '      if (fresh.length > 0 && !persist() && false) { /* MUTANT */',
    why: 'The page says "acknowledged", and the next start knows nothing of it.',
  },
  {
    id: 'c1. ★★★ the reminders do not end',
    file: CA,
    find: '  if (rec.ackMs != null) return null;',
    to: '  /* MUTANT */',
    why: 'The button would do nothing.',
  },
  {
    id: 'c2. ★★ one comes before the hour is over',
    file: CA,
    find: '  const times = REMIND_HOURS.map((x) => clock.at(clock.ymd(nowMs), x)).filter((t) => t >= first);',
    to: '  const times = REMIND_HOURS.map((x) => clock.at(clock.ymd(nowMs), x)); /* MUTANT */',
    why: 'At 6 PM the fault of 5:50 PM would be announced and then reminded of.',
  },
  {
    id: 'c3. ★★ the first one comes at any hour',
    file: CA,
    find: '  if (h >= REMIND_DAY_HOURS[0] && h < REMIND_DAY_HOURS[1]) times.push(first);',
    to: '  times.push(first); /* MUTANT */',
    why: 'The phone at 2 AM for a fault it was told of at 1 AM.',
  },
  {
    id: 'c4. ★ a late one is made however late',
    file: CA,
    find: ' && nowMs - last <= REMIND_LATE_MS ? last : null;',
    to: ' ? last : null; /* MUTANT */',
    why: 'The 6 PM one after a start at 11 PM.',
  },
  {
    id: 'c5. ★★★ made on one of the two, it counts for both',
    file: CA,
    find: "if (how === 'pushed') rec.pushedForMs = dueMs; else rec.spokenForMs = dueMs;",
    to: '{ rec.pushedForMs = dueMs; rec.spokenForMs = dueMs; } /* MUTANT */',
    why: 'The phone took it and no speaker answered: the house would hear nothing.',
  },
  {
    id: 'd1. ★★★ a new critical is not looked for',
    file: NA,
    find: "    if (a.severity !== 'warning' && a.severity !== 'critical') continue;",
    to: "    if (a.severity !== 'warning') continue; /* MUTANT */",
    why: 'One that came in the quiet hours, or together with another, is never named.',
  },
  {
    id: 'd2. ★★★ what stood before the start is news',
    file: NA,
    find: 'doneMs: onset != null && onset < p.bootMs ? nowMs : null };',
    to: 'doneMs: null }; /* MUTANT */',
    why: 'Every restart would announce the alarms of weeks, one after another.',
  },
  {
    id: 'd3. ★★ …and a warning older than a day',
    file: NA,
    find: '    if (a.oldNews === true || (voiced',
    to: '    if ((voiced /* MUTANT */',
    why: 'The months-old warning that v1.229.2 took from the voice.',
  },
  {
    id: 'd4. ★★★ …and what the broadcast has just said',
    file: NA,
    find: ' || (voiced != null && nowMs - voiced < NEW_AGAIN_MS)) {',
    to: ') { /* MUTANT */',
    why: 'Every alarm would be said twice.',
  },
  {
    id: 'd5. ★★ a passing one is news',
    file: NA,
    find: '    } else if (nowMs - s.firstMs >= standsMs(a)) news.push(a);',
    to: '    } else news.push(a); /* MUTANT */',
    why: 'And one the broadcast is about to say itself.',
  },
  {
    id: 'd6. ★ a critical waits as long as a warning',
    file: NA,
    find: "(a.severity === 'critical' ? CRITICAL_STANDS_MS",
    to: "(a.severity === 'critical' ? WARNING_STANDS_MS /* MUTANT */",
    why: 'Two minutes that it need not wait.',
  },
  {
    id: 'd7. ★ a notice about the host is as quick as the others',
    file: NA,
    find: "  : a.id.startsWith('host-') ? HOST_NOTICE_STANDS_MS : WARNING_STANDS_MS);",
    to: '  : WARNING_STANDS_MS); /* MUTANT */',
    why: 'An update of the add-on itself loads the host for some minutes.',
  },
  {
    id: 'd8. ★★ one that comes and goes around its limit is news each time',
    file: NA,
    find: '    if (s.doneMs == null || nowMs - s.lastMs > NEW_AGAIN_MS) {',
    to: '    if (true) { /* MUTANT */',
    why: 'A circuit at its limit would be announced all evening.',
  },
  {
    id: 'd9. ★★ in the first minutes after a start everything is gone',
    file: NA,
    find: '    if (standing.has(fp) || nowMs - p.bootMs < BOOT_KEEP_MS) continue;',
    to: '    if (standing.has(fp)) continue; /* MUTANT */',
    why: 'The alarms come back one by one: one that was still to be said is forgotten, and then taken for old.',
  },
  {
    id: 'e1. ★★ it speaks in the first minutes after a start',
    file: SA,
    find: '      if (deps.now() - deps.bootMs < SETTLE_MS) return;\n',
    to: '      /* MUTANT */\n',
    why: 'Before the alarms, the speakers and the phone are all there.',
  },
  {
    id: 'e2. ★★★ a reminder that was spoken is spoken again',
    file: SA,
    find: '(x.rec.spokenForMs ?? 0) < x.dueMs && ',
    to: '',
    why: 'Every three minutes for three hours.',
  },
  {
    id: 'e3. ★★ a warning is spoken in a house that wants criticals only',
    file: SA,
    find: "(x.alert.severity === 'critical' ? speaks.criticals : speaks.warnings)",
    to: 'speaks.criticals /* MUTANT */',
    why: 'BROADCAST_MIN_SEVERITY.',
  },
  {
    id: 'e4. ★★ …and pushed',
    file: SA,
    find: " && (x.alert.severity === 'critical' || deps.pushesWarnings())",
    to: ' /* MUTANT */',
    why: 'NOTIFY_MIN_SEVERITY.',
  },
  {
    id: 'e5. ★★ the card stays up',
    file: SA,
    find: '    if (cardUp && !deps.ack.view(alerts).some((v) => v.equipment && v.ackMs == null)) {',
    to: '    if (false) { /* MUTANT */',
    why: '"Not acknowledged", after it was.',
  },
  {
    id: 'e6. ★★ a warning of the night is said at the end of the quiet hours',
    file: SA,
    find: ' && deps.clock.hour(deps.now()) >= REMIND_DAY_HOURS[0] ?',
    to: ' ? /* MUTANT */',
    why: 'A storm watch at 5 AM sharp.',
  },
  {
    id: 'e7. ★★★ the warning goes first',
    file: SA,
    find: "    const critical = speaks.criticals ? pickPrimaryAlert(news, 'red') : null;",
    to: "    const critical = speaks.criticals && !news.some((x) => x.severity === 'warning') ? pickPrimaryAlert(news, 'red') : null; /* MUTANT */",
    why: 'And the critical minutes later.',
  },
  {
    id: 'e8. ★★ the second critical waits as long as a warning',
    file: SA,
    find: "      if (level === 'red') newsNextMs = deps.now() + NEXT_CRITICAL_MS;\n",
    to: '      /* MUTANT */\n',
    why: 'Two came at once: the second is not to wait.',
  },
  {
    id: 'e9. ★★★ what was said is not marked as said',
    file: SA,
    find: '      if (s != null) s.doneMs = deps.now();',
    to: '      /* MUTANT */',
    why: 'It would be said again every few minutes.',
  },
  {
    id: 'e10. ★★★ what was not heard is marked as said',
    file: SA,
    find: '    if (r.ok) {\n      const s = seen',
    to: '    if (r.ok || true) { /* MUTANT */\n      const s = seen',
    why: 'The quiet hours, or no speaker answering, and nobody ever hears it.',
  },
  {
    id: 'f1. ★★★ the words name the alarm that ranks first by its kind (every release before)',
    file: VN,
    find: "  return alerts.map((a) => (a.severity === 'critical' && !isNews(a) ? { ...a, saidBefore: true as const } : a));",
    to: '  return alerts; /* MUTANT */',
    why: 'THE SECOND CASE: "Alarm system is blind" came, and the speakers announced the fault of six days a second time.',
  },
  {
    id: 'f2. ★★★ …because the words do not read the mark',
    file: TT,
    find: '    const yields = (x: Alert): number => x.oldNews || x.saidBefore ? 3',
    to: '    const yields = (x: Alert): number => x.oldNews ? 3 /* MUTANT */',
    why: 'The same.',
  },
  {
    id: 'f3. ★★ an alarm that is not for the voice pushes the others back',
    file: VN,
    find: "  if (!alerts.some((a) => a.severity === 'critical' && a.annunciate !== false && isNews(a))) return alerts;",
    to: "  if (!alerts.some((a) => a.severity === 'critical' && isNews(a))) return alerts; /* MUTANT */",
    why: 'The marks would say that something newer is being announced, and nothing is.',
  },
  {
    id: 'f4. ★★★ the tick does not look for the one that has come',
    file: BC,
    find: '    if (fresh.length > 0) critNews = new Set(fresh);',
    to: '    /* MUTANT */',
    why: 'The same as f1.',
  },
  {
    id: 'f5. ★★★ after a restart only the one named last is known to have been heard',
    file: RG,
    find: ' && i.persisted.spokenFingerprints?.includes(i.voicedFingerprint) !== true) return false;',
    to: ') return false; /* MUTANT */',
    why: 'The fault of six days comes back first, and is announced again at every update.',
  },
  {
    id: 'f6. ★★ an alarm that was named and has ended is still known',
    file: RG,
    find: '...before.filter((f) => p.activeFingerprints.includes(f))])];',
    to: '...before])]; /* MUTANT */',
    why: 'Its next coming would be taken for the old one after a restart.',
  },
  {
    id: 'g1. ★★★ a battery unit whose slot reads as not connected is an advisory',
    file: MB,
    find: '  return (sn) => withPanel && (connected.has(sn) || !apart.has(sn));',
    to: '  return () => withPanel; /* MUTANT */',
    why: 'It has left the pool, and nobody would be told.',
  },
  {
    id: 'g2. ★★★ …and one in a plant without a panel',
    file: MB,
    find: '  return (sn) => withPanel && (connected.has(sn) || !apart.has(sn));',
    to: '  return (sn) => connected.has(sn) || !apart.has(sn); /* MUTANT */',
    why: 'Its own connection is the only eye there is.',
  },
  {
    id: 'g3. ★★ while the slots are not read yet, every unit that is offline is a warning',
    file: MB,
    find: '  return (sn) => withPanel && (connected.has(sn) || !apart.has(sn));',
    to: '  return (sn) => connected.has(sn); /* MUTANT */',
    why: 'Four pushes at every start.',
  },
  {
    id: 'g4. ★★ one whose session went stale is still a warning',
    file: AL,
    find: "spare || (isDpuProduct(d.productName) && viaPanel(d.sn)) ? 'info' : 'warning',",
    to: "spare ? 'info' : 'warning', /* MUTANT */",
    why: 'The same silence under another name.',
  },
  {
    id: "h1. ★★★ the app's number is worked out for every code",
    file: EC,
    find: 'export const appFault = (code: number): AppFault | null => APP_FAULTS.get(code) ?? null;',
    to: 'export const appFault = (code: number): AppFault | null => (code > 0 ? { ...APP_FAULTS.get(63)!, app: 1000 + code } : null); /* MUTANT */',
    why: 'Every code would be told as the one fault that is known, with an advice to shut the unit down.',
  },
  {
    id: "h2. ★★ the alert leaves out the app's number and its advice",
    file: EC,
    find: '    ? ` The EcoFlow app shows it as ${f.app}, ${f.en}. Its advice: ${f.advice}. ${f.how}.`',
    to: "    ? ` EcoFlow's code list: ${f.en}.` /* MUTANT */",
    why: 'The list does not have it, and what to do about it is left out.',
  },
  {
    id: 'h3. ★★ the speakers say only the number of the panel',
    file: EC,
    find: '    ? { en: `an ${f.en}, code ${f.app} in the EcoFlow app`,',
    to: '    ? { en: `error code ${code}`, /* MUTANT */',
    why: 'Nobody finds that number in the EcoFlow app.',
  },
  {
    id: 'h4. ★★ …and the Spanish announcement too',
    file: EC,
    find: ' es: `un ${f.es}, código ${f.app} en la aplicación de EcoFlow` }',
    to: ' es: `el código de error ${code}` } /* MUTANT */',
    why: 'As above, in the other language.',
  },
  {
    id: 'h5. ★★ how to do what is advised is left out',
    file: EC,
    find: ' Its advice: ${f.advice}. ${f.how}.`',
    to: ' Its advice: ${f.advice}.` /* MUTANT */',
    why: 'The advice alone does not say which button, nor for how long; held too long, it resets the unit\'s radios.',
  },
  {
    id: 'i1. ★★★ the noted start of an error code outlives a start of the add-on',
    file: AM,
    find: '    alertFeedOwning(id) != null ? !coldFeedOwns(id) : storeHydrated();',
    to: "    alertFeedOwning(id) != null ? !coldFeedOwns(id) : storeHydrated() && !id.startsWith('shp2-src-err-'); /* MUTANT */",
    why: 'THE FINDING: a fault of the quiet hours would be old news after a power cut, and said at 9 AM with the reminder; another code would be as old as the first.',
  },
  {
    id: 'i2. ★★★ the record of v1.230.0 keeps the time of the update',
    file: CA,
    find: '      if (since != null) rec.sinceMs = Math.min(rec.sinceMs, since);',
    to: '      /* MUTANT */',
    why: 'THE CASE: a fault of six days began at the update, on the page and in the reminders.',
  },
  {
    id: 'i3. ★★ readings that reach back less far make a fault younger',
    file: CA,
    find: '      if (since != null) rec.sinceMs = Math.min(rec.sinceMs, since);',
    to: '      if (since != null) rec.sinceMs = since; /* MUTANT */',
    why: 'Recorded readings are kept for a time; a fault that is older would get younger.',
  },
  {
    id: 'i4. ★★ readings that cannot be read are asked for at every look',
    file: CA,
    find: '    if (rec.dated === true || asked.has(rec)) return false;',
    to: '    if (rec.dated === true) return false; /* MUTANT */',
    why: 'A warning in the log twice a minute, and a busy database asked as often.',
  },
  {
    id: 'i5. ★★ the run is taken from the first reading there is',
    file: RC,
    find: 'other == null ? sinceMs : other.ts + 1, Number.MAX_SAFE_INTEGER)',
    to: 'sinceMs /* MUTANT */, Number.MAX_SAFE_INTEGER)',
    why: 'A code that came and went last week would be told as standing since then.',
  },
  {
    id: 'i6. ★★ the recorder is not asked',
    file: IX,
    find: '    return s == null ? null : recorder.runSince?.(s.sn, s.metric, s.code, Date.now() - CODE_RUN_LOOKBACK_MS) ?? null;',
    to: '    return null; /* MUTANT */',
    why: 'As i2.',
  },
  {
    id: 'i7. ★★★ the recorded readings are asked again after every start',
    file: CA,
    find: '...(v.dated === true ? { dated: true } : {}),',
    to: '/* MUTANT */',
    why: 'After hours without a reading the same code would be told as standing since the fault that had ended.',
  },
  {
    id: 'i8. ★★★ … and for a fault whose alarm came with this version',
    file: CA,
    find: 'pushedForMs: null, spokenForMs: null, dated: true,',
    to: 'pushedForMs: null, spokenForMs: null, /* MUTANT */',
    why: 'The same, without any start.',
  },
  {
    id: 'i9. ★★ a look-up that failed counts as made',
    file: CA,
    find: '      return false; // asked again after the next start',
    to: '      /* MUTANT */',
    why: 'A database that is locked once would leave the time of an update as the start of the fault.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-critical-ack', mutants: MUTANTS, subset: SUBSET, root: REPO });
