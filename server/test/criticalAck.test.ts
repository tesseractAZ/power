/**
 * v1.230.0 — a critical alarm stands until somebody has seen it (criticalAck.ts), a fault in the equipment is repeated until then, and a
 * critical or a warning that the broadcast has not named is said once (newAlarms.ts). The runner that speaks and pushes is standingAlarms.ts.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCriticalAck, criticalKey, criticalsView, isEquipmentFault, parseCriticals, reminderDueAt, serializeCriticals, slotCodeSeries, syncCriticals,
  CRITICAL_GONE_MS, REMIND_FIRST_MS, REMIND_HOURS, REMIND_LATE_MS, type CriticalRecords, type SiteClock,
} from '../src/criticalAck.js';
import {
  parseSeenAlarms, serializeSeenAlarms, stepNewAlarms, BOOT_KEEP_MS, CRITICAL_STANDS_MS, HOST_NOTICE_STANDS_MS, NEW_AGAIN_MS, WARNING_STANDS_MS, type SeenAlarms,
} from '../src/newAlarms.js';
import { startStandingAlarms, reminderPush, NEXT_CRITICAL_MS, REMINDER_CARD, RETRY_MS, SETTLE_MS, type StandingAlarmsDeps } from '../src/standingAlarms.js';
import { buildReminderMessage, pickPrimaryAlert, stoodFor } from '../src/ttsService.js';
import { criticalNewsFirst } from '../src/voiceNews.js';
import { poolOutFault, poolOutTitle } from '../src/poolOut.js';
import { appFault, errorCodeMeaning, errorCodeSentence, errorCodeSpoken } from '../src/ecoflow/errorCodes.js';
import { zonedParts, zonedWallTimeMs } from '../src/siteTime.js';
import { alertFingerprint } from '../src/redReplayGate.js';
import type { Alert } from '../src/alerts.js';
import type { NotifyMessage } from '../src/notify.js';
import { night, type NightStep } from './helpers/wholeHouse.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ZONE = 'America/Phoenix';
const pad = (n: number) => String(n).padStart(2, '0');
const clock: SiteClock = {
  ymd: (ms) => { const p = zonedParts(ms, ZONE); return `${p.year}-${pad(p.month)}-${pad(p.day)}`; },
  hour: (ms) => zonedParts(ms, ZONE).hour,
  at: (ymd, hour) => zonedWallTimeMs(ymd, hour, 0, ZONE),
};
const at = (ymd: string, h: number, m = 0) => zonedWallTimeMs(ymd, h, m, ZONE);
const D = '2026-03-04', D2 = '2026-03-05';

const slot = (n = 3, code = 63, more: Partial<Alert> = {}): Alert => ({
  id: `shp2-src-err-${n}`, severity: 'critical', category: 'SHP2', device: 'Panel', title: 'Energy source error', fault: `err${code}`,
  detail: `SHP2 slot ${n} reports error code ${code}.`, spokenDetail: `The battery unit in slot ${n} reports error code ${code}.`,
  spokenDetailEs: `La unidad de batería de la ranura ${n} informa el código de error ${code}.`, ...more,
});
const reserve: Alert = { id: 'shp2-below-reserve', severity: 'critical', category: 'SHP2', device: 'Panel', title: 'Backup below reserve', detail: 'Backup pool 9% is below the 10% reserve.' };
const warn = (id: string, title = id, more: Partial<Alert> = {}): Alert => ({ id, severity: 'warning', category: 'Grid', device: 'House', title, detail: `${title}.`, ...more });
const none = () => undefined;

test('★ a fault in the equipment is a critical about a physical part, or one of five warnings, and nothing else is', () => {
  const crit = (id: string, category: Alert['category'] = 'Battery', more: Partial<Alert> = {}) => isEquipmentFault({ id, severity: 'critical', category, ...more });
  for (const id of ['shp2-src-err-1', 'shp2-src-err-3-PANEXXX00XXX0002', 'dpu-err-COREXXX00XXX0001', 'shp2-pool-out', 'vdiff-crit-COREXXX00XXX0001-2', 'cell-ovp-COREXXX00XXX0001-2', 'soh-crit-COREXXX00XXX0001-2']) assert.equal(crit(id), true, id);
  assert.equal(crit('temp-cell-COREXXX00XXX0001-1-critical', 'Thermal'), true, 'a critical temperature');
  for (const [id, cat] of [['shp2-below-reserve', 'SHP2'], ['backup-soc-4', 'Battery'], ['telemetry-blind', 'Connectivity'], ['host-pressure-crit', 'Connectivity'], ['nws-storm', 'Grid']] as const) assert.equal(crit(id, cat), false, id);
  assert.equal(isEquipmentFault({ ...slot(), severity: 'warning' }), false, 'not below critical');
  const of = (severity: Alert['severity'], id: string, category: Alert['category'] = 'SHP2') => isEquipmentFault({ id, severity, category });
  for (const id of ['shp2-src-hw-3', 'shp2-pool-out', 'shp2-pool-out-PANEXXX00XXX0002', 'dpu-pvh-err-COREXXX00XXX0001', 'dpu-pvl-err-COREXXX00XXX0001', 'pack-defective-COREXXX00XXX0001-2']) assert.deepEqual([of('warning', id), of('info', id)], [true, false], id);
  for (const id of ['soc-low-COREXXX00XXX0001-2', 'vdiff-warn-COREXXX00XXX0001-2', 'circuit-overload-4', 'offline-PANEXXX00XXX0001', 'nws-watch']) assert.equal(of('warning', id), false, id);
  assert.equal(of('warning', 'temp-cold-COREXXX00XXX0001-2', 'Thermal'), false, 'a temperature, only where it is critical');
  assert.equal(isEquipmentFault(slot(3, 63, { source: 'learned' })), false, 'not a prediction');
});

test('★★ an acknowledgement belongs to the fault and its code, survives a short dropout and a restart, and ends with the fault', () => {
  const recs: CriticalRecords = new Map();
  const t0 = at(D, 10);
  assert.equal(syncCriticals(recs, [slot()], t0, () => t0 - 2 * DAY), true);
  const rec = recs.get(criticalKey(slot()))!;
  assert.equal(rec.sinceMs, t0 - 2 * DAY, 'as old as its alert');
  rec.ackMs = t0;
  // The panel off EcoFlow's cloud for some minutes takes the alarm with it.
  syncCriticals(recs, [], t0 + CRITICAL_GONE_MS, none);
  syncCriticals(recs, [slot()], t0 + CRITICAL_GONE_MS + MIN, none);
  assert.equal(recs.get(criticalKey(slot()))?.ackMs, t0, 'kept');
  // Another code in the same slot is another fault, as old as its code.
  syncCriticals(recs, [slot(3, 64)], t0 + HOUR, () => t0 - 2 * DAY);
  const other = recs.get(criticalKey(slot(3, 64)))!;
  assert.deepEqual([other.ackMs, other.sinceMs], [null, t0 + HOUR]);
  // Over for good: the next coming is a new one.
  syncCriticals(recs, [], t0 + 3 * HOUR, none);
  assert.equal(recs.size, 0);
  syncCriticals(recs, [slot()], t0 + 4 * HOUR, none);
  assert.equal(recs.get(criticalKey(slot()))!.ackMs, null);

  // The file: a fault whose alarm is not raised again in the first moments after a start is not taken for gone, however old the file is.
  recs.get(criticalKey(slot()))!.ackMs = t0 + 4 * HOUR;
  const later = t0 + 3 * DAY;
  const back = parseCriticals(serializeCriticals(recs), later);
  syncCriticals(back, [], later + MIN, none);
  syncCriticals(back, [slot()], later + 2 * MIN, none);
  assert.equal(back.get(criticalKey(slot()))?.ackMs, t0 + 4 * HOUR);
  for (const bad of ['', '{', '[]', 'null', '{"alarms":3}', '{"alarms":{"x":null,"y":{"sinceMs":"a","seenMs":1}}}']) assert.equal(parseCriticals(bad, later).size, 0, bad);
});

test('★★ when a reminder falls due: an hour after the fault, then at each reminder hour, never at night, never long after', () => {
  const due = (seen: number, now: number, ackMs: number | null = null) => reminderDueAt({ seenMs: seen, ackMs }, now, clock);
  const seen = at(D, 10, 20);
  assert.equal(due(seen, seen + REMIND_FIRST_MS - 1), null);
  assert.equal(due(seen, seen + REMIND_FIRST_MS), seen + REMIND_FIRST_MS, 'the first, an hour on');
  assert.equal(due(seen, at(D, 18)), at(D, 18), 'then in the evening');
  assert.equal(due(seen, at(D2, 9)), at(D2, 9), 'and the next morning');
  assert.equal(due(seen, at(D2, 9), at(D, 20)), null, 'not once it is acknowledged');
  assert.equal(due(at(D, 8, 40), at(D, 9, 5)), null, 'not twenty minutes after the first announcement');
  assert.equal(due(at(D, 21, 30), at(D, 22, 31)), null, 'the first one not at night');
  assert.equal(due(at(D, 2), at(D, 5)), null, 'nor before the morning');
  assert.equal(due(at(D, 2), at(D, 9)), at(D, 9), 'then at the next reminder hour');
  assert.equal(due(seen, at(D, 18) + REMIND_LATE_MS), at(D, 18), 'late by some hours');
  assert.equal(due(seen, at(D, 18) + REMIND_LATE_MS + 1), null, 'and no later');
  assert.deepEqual([...REMIND_HOURS], [9, 18]);
});

test('★ the page lists what nobody has acknowledged first, and its text names the reminder hours', () => {
  const t0 = at(D, 12);
  const recs: CriticalRecords = new Map();
  const alerts = [reserve, slot(1, 20), slot(3, 63), slot(2, 9, { annunciate: false })];
  syncCriticals(recs, alerts, t0, (id) => (id.endsWith('3') ? t0 - DAY : t0 - HOUR));
  recs.get(criticalKey(slot(3, 63)))!.ackMs = t0;
  const v = criticalsView(recs, alerts, t0, none);
  assert.deepEqual(v.map((x) => [x.key, x.equipment, x.ackMs != null]), [['shp2-src-err-1|err20', true, false], ['shp2-below-reserve', false, false], ['shp2-src-err-3|err63', true, true]], 'one that annunciates nowhere is not listed');
  assert.equal(criticalsView(new Map(), [reserve], t0, () => t0 - HOUR)[0]!.sinceMs, t0 - HOUR, 'before its record: as old as its alert');
  const banner = readFileSync(new URL('../../web/src/components/CriticalBanner.tsx', import.meta.url), 'utf8');
  const text = REMIND_HOURS.map((h) => `${h > 12 ? h - 12 : h} ${h < 12 ? 'AM' : 'PM'}`).join(' and ');
  assert.ok(banner.includes(`Reminders come at ${text} until someone acknowledges it.`), text);
});

test('★★ the controller: nothing is acknowledged unless it is saved, and one that no longer stands is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ack-'));
  const path = join(dir, 'a.json');
  let now = at(D, 12), fail = false;
  const warns: string[] = [], infos: string[] = [], audits: unknown[] = [];
  const make = () => createCriticalAck({
    path, now: () => now, onsetOf: none, log: { info: (m) => infos.push(m), warn: (m) => warns.push(m) }, audit: (e) => audits.push(e),
    save: (p, t) => { if (fail) throw new Error('disk'); writeFileSync(p, t); },
  });
  const ack = make();
  ack.step([slot(), reserve]);
  fail = true;
  assert.deepEqual(ack.ack(criticalKey(slot()), 'web', [slot(), reserve]), { ok: false, code: 500, error: 'the acknowledgement could not be saved, so nothing is acknowledged' });
  assert.equal(ack.view([slot()])[0]!.ackMs, null);
  assert.equal(warns.length, 1);
  fail = false;
  assert.deepEqual(ack.ack('shp2-src-err-9', 'web', [slot()]), { ok: false, code: 404, error: 'that alarm does not stand any more' });
  assert.deepEqual(ack.ack(criticalKey(slot()), 'web', [slot(), reserve], { ip: '::1' }), { ok: true, acknowledged: 1 });
  assert.deepEqual(ack.ack(criticalKey(slot()), 'web', [slot(), reserve]), { ok: true, acknowledged: 0 }, 'pressed twice');
  assert.deepEqual(audits, [{ action: 'critical-ack', params: { title: 'Energy source error', fault: 'err63', by: 'web' }, source: { ip: '::1' } }]);
  assert.ok(infos.every((m) => !/shp2-src-err/.test(m)), 'the log names the alarm, not its id');
  now += DAY;
  const again = make();
  assert.equal(again.view([slot()])[0]!.ackMs, now - DAY, 'kept over a restart');
  assert.equal(again.view([reserve])[0]!.ackMs, null);
  assert.deepEqual(again.ack(null, 'api', [slot(), reserve]), { ok: true, acknowledged: 1 }, 'all: the one that was left');
});

test('★★★ v1.230.1 a start that v1.230.0 took from an update is put right from the recorded readings: once, never to a later one, and not that of a record made since', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ack-since-'));
  const path = join(dir, 'a.json');
  const now = at(D, 12);
  const PANEL = 'PANEXXX00XXX0001';
  const s63 = slot(3, 63, { sourceSn: PANEL }), s64 = slot(3, 64, { sourceSn: PANEL });
  assert.deepEqual(slotCodeSeries(s63), { sn: PANEL, metric: 'src3_err', code: 63 });
  assert.deepEqual(slotCodeSeries({ ...s63, id: `shp2-src-err-2-${PANEL}` }), { sn: PANEL, metric: 'src2_err', code: 63 }, 'a second panel has its serial in the id');
  for (const a of [slot(), { ...s63, fault: undefined }, { ...s63, id: 'shp2-src-hw-3' }, { ...reserve, sourceSn: PANEL }]) assert.equal(slotCodeSeries(a), null, a.id);

  let read = now - 6 * DAY, broken = false;
  const asked: number[] = [], warns: string[] = [];
  const start = () => createCriticalAck({
    path, now: () => now, onsetOf: () => now - HOUR, log: { info: () => {}, warn: (m) => warns.push(m) },
    readSince: (a) => {
      const q = slotCodeSeries(a);
      if (q == null) return null;
      asked.push(q.code);
      if (broken) throw new Error('database is locked');
      return read;
    },
  });
  const since = (c: ReturnType<typeof start>, a: Alert) => c.view([a])[0]!.sinceMs;
  const onFile = (a: Alert) => (JSON.parse(readFileSync(path, 'utf8')) as { alarms: Record<string, { sinceMs: number; ackMs: number | null }> }).alarms[criticalKey(a)]!;
  /** As v1.230.0 left it. */
  const wrote = (sinceMs: number, ackMs: number | null = null) => writeFileSync(path, JSON.stringify({ version: 1, alarms: { [criticalKey(s63)]: { sinceMs, seenMs: sinceMs, lastMs: now, ackMs, ackBy: ackMs == null ? null : 'web' } } }));

  // THE CASE: read for six days, on file since an update an hour ago, and acknowledged meanwhile.
  wrote(now - HOUR, now - MIN);
  const ack = start();
  ack.step([s63, reserve]); ack.step([s63, reserve]);
  assert.deepEqual([since(ack, s63), since(ack, reserve)], [now - 6 * DAY, now - HOUR], 'one that is no error code keeps its noted start');
  assert.deepEqual([onFile(s63).sinceMs, onFile(s63).ackMs], [now - 6 * DAY, now - MIN], 'saved, and still acknowledged');
  start().step([s63]);
  assert.deepEqual(asked, [63], 'a look through days of readings is made once, and not again after the next start');
  // Readings that reach back less far than what is known do not make it younger.
  wrote(now - 6 * DAY); read = now - DAY;
  start().step([s63]);
  assert.equal(onFile(s63).sinceMs, now - 6 * DAY);
  // None that can be read change nothing, and are asked for again after the next start.
  wrote(now - HOUR); read = now - 6 * DAY; broken = true;
  const locked = start();
  locked.step([s63]); locked.step([s63]);
  assert.deepEqual([since(locked, s63), warns.length], [now - HOUR, 1]);
  assert.match(warns[0]!, /since when "Energy source error" is read could not be looked up \(database is locked\)/);
  broken = false;
  start().step([s63]);
  assert.equal(onFile(s63).sinceMs, now - 6 * DAY);
  // One whose alarm came with this version is as old as its alarm: its readings may reach back, over hours without any, to one that has ended.
  const looks = asked.length;
  rmSync(path);
  start().step([s64]); start().step([s64]);
  assert.deepEqual([onFile(s64).sinceMs, asked.length], [now - HOUR, looks], 'also after the next start');
  rmSync(dir, { recursive: true, force: true });
});

/* ───────────────────────────── new warnings ───────────────────────────── */

const boot = at(D, 6);
const step = (seen: SeenAlarms, counted: Alert[], nowMs: number, o: { onset?: number; voiced?: number; bootMs?: number } = {}) =>
  stepNewAlarms({ seen, counted, nowMs, bootMs: o.bootMs ?? boot, onsetOf: () => o.onset, voicedAt: () => o.voiced }).news.map((a) => a.id);

test('★★ a warning is news once: when it has stood for a moment and the broadcast has not named it', () => {
  const t0 = at(D, 12);
  const w = warn('nws-watch', 'Winter storm watch');
  const seen: SeenAlarms = new Map();
  assert.deepEqual(step(seen, [w], t0), []);
  assert.deepEqual(step(seen, [w], t0 + WARNING_STANDS_MS - 1), []);
  assert.deepEqual(step(seen, [w], t0 + WARNING_STANDS_MS), ['nws-watch']);
  seen.get(alertFingerprint(w))!.doneMs = t0 + WARNING_STANDS_MS;
  assert.deepEqual(step(seen, [w], t0 + DAY), [], 'said');
  // It goes and comes back within hours: not news; after that it is.
  step(seen, [], t0 + DAY + NEW_AGAIN_MS);
  step(seen, [w], t0 + DAY + NEW_AGAIN_MS + 1);
  assert.deepEqual(step(seen, [w], t0 + DAY + NEW_AGAIN_MS + HOUR), []);
  const t1 = t0 + 2 * DAY;
  step(seen, [], t1 + NEW_AGAIN_MS);
  step(seen, [w], t1 + NEW_AGAIN_MS + MIN);
  assert.deepEqual(step(seen, [w], t1 + NEW_AGAIN_MS + HOUR), ['nws-watch']);
});

test('★ what is no news: a passing one, one the broadcast named, one older than a day, one from before the start; and a critical is sooner', () => {
  const t0 = at(D, 12), on = t0 + WARNING_STANDS_MS;
  const w = warn('w');
  let seen: SeenAlarms = new Map();
  step(seen, [w], t0); step(seen, [], t0 + MIN); step(seen, [w], t0 + 2 * MIN);
  assert.deepEqual(step(seen, [w], on), [], 'its time starts again');
  seen = new Map(); step(seen, [w], t0, { voiced: t0 + 20_000 });
  assert.deepEqual(step(seen, [w], on), [], 'the broadcast named it: that lasts');
  seen = new Map(); step(seen, [{ ...w, oldNews: true }], t0);
  assert.deepEqual(step(seen, [w], on), []);
  seen = new Map(); step(seen, [w], t0, { onset: boot - 1 });
  assert.deepEqual(step(seen, [w], on, { onset: boot - 1 }), [], 'it stood before the restart');
  const c: Alert = { ...w, severity: 'critical' };
  seen = new Map(); step(seen, [c], t0);
  assert.deepEqual([step(seen, [c], t0 + CRITICAL_STANDS_MS - 1), step(seen, [c], t0 + CRITICAL_STANDS_MS)], [[], ['w']], 'a critical that was not named: sooner');
  const h = warn('host-pressure-warn');
  seen = new Map(); step(seen, [h], t0);
  assert.deepEqual([step(seen, [h], t0 + HOST_NOTICE_STANDS_MS - 1), step(seen, [h], t0 + HOST_NOTICE_STANDS_MS)], [[], ['host-pressure-warn']], 'load on the computer: longer');
});

test('★ one that waits for the end of the quiet hours is not lost in a restart', () => {
  const t0 = at(D, 3);
  const w = warn('nws-watch');
  const seen: SeenAlarms = new Map();
  step(seen, [w], t0);
  const bootMs = t0 + HOUR;
  const back = parseSeenAlarms(serializeSeenAlarms(seen), bootMs);
  const o = { bootMs, onset: t0 };
  assert.deepEqual(step(back, [], bootMs + MIN, o), [], 'the alerts are not back yet');
  assert.deepEqual(step(back, [w], bootMs + 2 * MIN, o), ['nws-watch']);
  step(back, [], bootMs + BOOT_KEEP_MS, o);
  assert.equal(back.size, 0, 'later, gone is gone');
  for (const bad of ['', '{', 'null', '{"alarms":[1]}', '{"alarms":{"x":null}}']) assert.equal(parseSeenAlarms(bad, t0).size, 0, bad);
});

/* ───────────────────────────── the runner ───────────────────────────── */

/** `heard`: the alerts the broadcast has named aloud, at the start. */
function rig(o: { alerts: Alert[]; start: number; onset?: number; bootMs?: number; heard?: Alert[] }) {
  const heard = new Set((o.heard ?? []).map(alertFingerprint));
  const dir = mkdtempSync(join(tmpdir(), 'standing-'));
  const r = {
    now: o.start, alerts: o.alerts, counted: null as Alert[] | null, said: [] as string[], es: [] as string[], as: [] as string[], breaks: [] as boolean[], pushed: [] as NotifyMessage[], closed: 0, log: [] as string[],
    speaks: { criticals: true, warnings: true }, pushesWarnings: true, answer: { ok: true } as { ok: boolean; error?: string }, pushFails: false, asked: 0,
    canPush: true, allowed: (_a: Alert): boolean => true,
    ack: null as unknown as ReturnType<typeof createCriticalAck>, tick: async () => {}, path: join(dir, 'said.json'),
    /** Run the timer over `ms`. */
    run: async (ms: number) => { for (const end = r.now + ms; r.now < end;) { r.now += 30_000; await r.tick(); } },
  };
  r.ack = createCriticalAck({ path: join(dir, 'ack.json'), now: () => r.now, onsetOf: () => o.onset, log: { info: (m) => r.log.push(m), warn: (m) => r.log.push(m) } });
  const deps: StandingAlarmsDeps = {
    ack: r.ack, alerts: () => r.alerts, counted: () => r.counted ?? r.alerts, namedAloudAt: (fp) => (heard.has(fp) ? o.start : undefined), onsetOf: () => o.onset, speaks: () => r.speaks, pushesWarnings: () => r.pushesWarnings,
    canPush: () => r.canPush, allowed: (a) => r.allowed(a),
    announce: async (p, en, es, breaksQuiet) => { r.asked += 1; if (r.answer.ok) { r.said.push(en); r.es.push(es); r.as.push(p); r.breaks.push(breaksQuiet); } return r.answer; },
    push: async (m) => { if (r.pushFails) throw new Error('no answer'); r.pushed.push(m); },
    closeCard: async (m) => { assert.deepEqual([m.severity, m.dedupId], ['resolved', REMINDER_CARD]); r.closed += 1; },
    clock, now: () => r.now, bootMs: o.bootMs ?? o.start, path: r.path, log: (m) => r.log.push(m),
  };
  const s = startStandingAlarms(deps, 3_600_000);
  r.tick = s.tick;
  s.stop();
  return r;
}

test('★★★ a fault in the equipment is repeated on the speakers and on the phone at each reminder hour until it is acknowledged', async () => {
  const r = rig({ alerts: [slot()], start: at(D, 12), onset: at(D, 12) - 6 * DAY });
  await r.run(50 * MIN);
  assert.deepEqual([r.said.length, r.pushed.length], [0, 0]);
  await r.run(15 * MIN);
  assert.deepEqual([r.said.length, r.pushed.length], [1, 1], 'an hour on');
  await r.run(at(D2, 10) - r.now);
  assert.deepEqual([r.said.length, r.pushed.length], [3, 3], '6 PM and 9 AM, once each');
  assert.equal(r.said[0], 'Critical alarm. Critical alarm. Reminder. Energy source error. The battery unit in slot 3 reports error code 63. This alarm has stood for 6 days and nobody has acknowledged it. Acknowledge at console to stop the reminders.');
  assert.equal(r.es[0], 'Alarma crítica. Alarma crítica. Recordatorio. Error en una fuente de energía. La unidad de batería de la ranura 3 informa el código de error 63. Esta alarma lleva 6 días y nadie la ha confirmado. Confirme en la consola para detener los recordatorios.');
  assert.deepEqual(r.pushed[0], {
    title: 'Not acknowledged: Energy source error', severity: 'critical', dedupId: REMINDER_CARD,
    body: 'SHP2 slot 3 reports error code 63.\n\nThis alarm has stood for 6 days. Open Power and press Acknowledge to stop the reminders; they come at 9 AM and 6 PM until then, or until the fault is over.',
  });
  assert.equal(r.closed, 0);
  assert.deepEqual(r.ack.ack(criticalKey(slot()), 'web', r.alerts), { ok: true, acknowledged: 1 });
  await r.run(3 * DAY);
  assert.deepEqual([r.said.length, r.pushed.length, r.closed], [3, 3, 1], 'no more, and its card is taken down');
  r.alerts = [slot(3, 64)];
  await r.run(DAY);
  assert.ok(r.said.length > 3 && /error code 64/.test(r.said.at(-1)!), 'another code is another fault');
});

test('★★★ so is a warning that is a fault in the equipment, as the warning it is, where warnings are said and pushed', async () => {
  const link: Alert = { id: 'shp2-src-hw-3', severity: 'warning', category: 'SHP2', device: 'Panel', title: 'Source link issue', detail: 'SHP2 slot 3 shows connected but no hardware link.' };
  const on = async (alerts: Alert[], set: (r: ReturnType<typeof rig>) => void = () => {}) => { const r = rig({ alerts, start: at(D, 12), heard: [link, slot()] }); set(r); await r.run(65 * MIN); return r; };
  const r = await on([link]);
  assert.deepEqual([r.as, r.pushed.map((m) => [m.title, m.severity])], [['high'], [['Not acknowledged: Source link issue', 'warning']]]);
  assert.match(r.said[0]!, /^High priority alarm\. Reminder\. Source link issue\./);
  assert.deepEqual(r.ack.view([link]).map((v) => [v.title, v.equipment, v.ackMs]), [['Source link issue', true, null]], 'and it is on the page');
  const quiet = await on([link], (x) => { x.speaks = { criticals: true, warnings: false }; x.pushesWarnings = false; });
  assert.deepEqual([quiet.asked, quiet.pushed.length], [0, 0], 'a house that wants criticals only');
  const both = await on([link, slot()]);
  assert.deepEqual([both.as, both.pushed.length], [['critical'], 1], 'one reminder for both, the critical first');
  assert.match(both.said[0]!, /Reminder\. Energy source error\..* 1 more equipment fault has not been acknowledged either\./);
  assert.match(both.pushed[0]!.body, /Also: Source link issue — SHP2 slot 3/);
  const critOnly = await on([link, slot()], (x) => { x.speaks = { criticals: true, warnings: false }; x.pushesWarnings = false; });
  assert.ok(critOnly.said.length === 1 && !/more equipment/.test(critOnly.said[0]!) && !/Also:/.test(critOnly.pushed[0]!.body));
});

/** Cores out of the backup pool: a warning while more than half of it is left and the grid is there, else a critical (poolOut.ts poolOutSeverity). */
const out = (severity: Alert['severity'], slots = [3]): Alert => ({
  id: 'shp2-pool-out', severity, category: 'SHP2', device: 'Panel', title: poolOutTitle(slots.length, slots), fault: poolOutFault(slots.length, slots),
  detail: 'The panel counts less than it did.', spokenDetail: 'The panel counts less than it did.', spokenDetailEs: 'El panel cuenta menos que antes.',
});

test('★★★ v1.231.0 one battery of three out of the pool is a warning, and is repeated until it is acknowledged; while the same fault is a critical, the grid gone, that does not count', async () => {
  const r = rig({ alerts: [out('warning')], start: at(D, 12), heard: [out('warning')] });
  await r.run(65 * MIN);
  assert.deepEqual([r.as, r.pushed.map((m) => [m.title, m.severity])], [['high'], [['Not acknowledged: Core out of the backup pool: slot 3', 'warning']]], '★★★ said once, and then never again');
  const key = criticalKey(out('warning'));
  assert.deepEqual(r.ack.ack(key, 'web', r.alerts), { ok: true, acknowledged: 1 });
  const seenAt = r.now;
  await r.run(at(D2, 10) - r.now);
  assert.deepEqual([r.said.length, r.pushed.length], [1, 1], 'acknowledged: quiet');
  r.alerts = [out('critical')]; // the grid has gone: two batteries of three are all there is
  assert.equal(r.ack.view(r.alerts)[0]!.ackMs, null, 'on the page it stands as not acknowledged');
  await r.run(55 * MIN);
  assert.deepEqual([r.said.length, r.pushed.length], [1, 1], '★★ not at once: the alarm is announced and pushed as the critical it has become in that minute');
  await r.run(10 * MIN);
  assert.deepEqual([r.as, r.pushed.map((m) => m.severity)], [['high', 'critical'], ['warning', 'critical']], '★★★ silent in an outage, on the word of a better day');
  await r.run(at(D2, 18, 5) - r.now);
  assert.equal(r.said.length, 3, 'and at 6 PM');
  r.alerts = [out('warning')]; // the grid is back
  assert.equal(r.ack.view(r.alerts)[0]!.ackMs, seenAt, 'and the warning is acknowledged as it was');
  await r.run(at(D2, 23) - r.now);
  assert.equal(r.said.length, 3);
  r.alerts = [out('critical')];
  await r.run(MIN);
  assert.deepEqual(r.ack.ack(key, 'web', r.alerts), { ok: true, acknowledged: 1 }, 'acknowledged as the critical it is');
  await r.run(2 * DAY);
  r.alerts = [out('warning')];
  await r.run(DAY);
  assert.deepEqual([r.said.length, r.pushed.length], [3, 3], '… it is so as a warning, too');
  r.alerts = [out('critical', [2, 3])];
  await r.run(DAY);
  assert.ok(r.said.length > 3 && /2 Cores out of the backup pool: slots 2 and 3|two Cores/i.test(r.said.at(-1)!), `a second battery out is another fault: ${r.said.at(-1)}`);
});

test('★★★ v1.231.0 every outage is a critical of its own: what was acknowledged in one does not count in the next, and it stands since it began; half an hour or less between two is no end of the first', async () => {
  const r = rig({ alerts: [out('warning')], start: at(D, 8), heard: [out('warning')], onset: at(D, 7) });
  const key = criticalKey(out('warning'));
  const grid = async (on: boolean, ms: number) => { r.alerts = [out(on ? 'warning' : 'critical')]; await r.run(ms); };
  const page = () => { const v = r.ack.view(r.alerts)[0]!; return [v.sinceMs, v.ackMs]; };
  await grid(true, 30 * MIN);
  assert.deepEqual(page(), [at(D, 7), null]);
  await grid(false, 10 * MIN);
  const first = at(D, 8, 30) + 30_000, seenAt = r.now; // the look after the grid went
  assert.deepEqual(r.ack.ack(key, 'web', r.alerts), { ok: true, acknowledged: 1 });
  assert.deepEqual(page(), [first, seenAt]);
  await grid(false, 2 * HOUR);
  assert.deepEqual([r.said.length, r.pushed.length], [0, 0], 'acknowledged: quiet');
  await grid(true, CRITICAL_GONE_MS);
  assert.deepEqual(page(), [at(D, 7), seenAt], 'the grid is back: the warning is as old as it is, and acknowledged');
  await grid(false, 2 * HOUR);
  assert.deepEqual([page(), r.said.length], [[first, seenAt], 0], 'for whoever acknowledged it, it is one outage');
  await grid(true, 3 * HOUR);
  r.alerts = [out('critical')];
  assert.deepEqual(page(), [r.now, null], '★★★ the next one: as not acknowledged, from the moment the page is asked');
  await r.run(30_000);
  const second = r.now;
  await r.run(59 * MIN);
  assert.deepEqual([page(), r.said.length], [[second, null], 0]);
  await r.run(2 * MIN);
  assert.deepEqual([r.said.length, r.pushed.length], [1, 1], '★★★ the red box stayed away, and nobody was reminded');
  assert.match(r.said[0]!, /This alarm has stood for 1 hour and nobody/, '★★ as old as the outage, not as the battery\'s absence');
  assert.match(r.pushed[0]!.body, /\n\nThis alarm has stood for 1 hour\./);
  // Pressed the moment it is one again, before the next look.
  await grid(true, HOUR);
  r.alerts = [out('critical')];
  assert.deepEqual(r.ack.ack(key, 'web', r.alerts), { ok: true, acknowledged: 1 });
  const again = r.now;
  await r.run(2 * HOUR);
  assert.deepEqual([page()[1], r.said.length], [again, 1]);
});

test('★★★ v1.231.0 a grid that goes and comes back again and again: the hour to the first reminder goes on over the pauses, where the fault had been acknowledged as a warning', async () => {
  const r = rig({ alerts: [out('warning')], start: at(D, 11), heard: [out('warning')] });
  await r.run(5 * MIN);
  assert.deepEqual(r.ack.ack(null, 'web', r.alerts), { ok: true, acknowledged: 1 });
  for (let n = 0; n < 13; n++) {
    r.alerts = [out('critical')];
    await r.run(20 * MIN);
    r.alerts = [out('warning')];
    await r.run(5 * MIN);
  }
  assert.deepEqual([r.as, r.pushed.map((m) => m.severity)], [['critical'], ['critical']], '★★★ five and a half hours with the grid gone for most of them, and not a word');
});

test('★★ v1.231.0 a reminder that a warning still owed does not follow on the heels of its announcement as a critical', async () => {
  const r = rig({ alerts: [out('warning')], start: at(D, 12), heard: [out('warning')] });
  Object.assign(r, { speaks: { criticals: true, warnings: false }, pushesWarnings: false });
  await r.run(at(D2, 10, 15) - r.now);
  assert.deepEqual([r.said.length, r.pushed.length], [0, 0], 'warnings are for the list alone here');
  r.alerts = [out('critical')];
  await r.run(59 * MIN);
  assert.deepEqual([r.said.length, r.pushed.length], [0, 0], '★★ that of 9 AM, told three minutes after the alarm itself');
  await r.run(3 * MIN);
  assert.deepEqual([r.said.length, r.pushed.length], [1, 1]);
});

test('★★ v1.231.0 since when it is a warning is kept over a restart: the next outage is a new one all the same', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ack-outage-'));
  let now = at(D, 12);
  const make = () => createCriticalAck({ path: join(dir, 'a.json'), now: () => now, onsetOf: none, log: { info: () => {}, warn: () => {} } });
  const W = [out('warning')], C = [out('critical')];
  const ack = make();
  ack.step(C);
  assert.deepEqual(ack.ack(null, 'web', C), { ok: true, acknowledged: 1 });
  const seenAt = now;
  now += MIN; ack.step(W);
  now += 20 * MIN; make().step(W);
  now += 9 * MIN;
  assert.equal(make().view(C)[0]!.ackMs, seenAt, 'control: twenty-nine minutes after');
  now += 2 * MIN;
  assert.equal(make().view(C)[0]!.ackMs, null, '★★ thirty-one: a restart in between had begun the count again');
  rmSync(dir, { recursive: true, force: true });
});

test('★★ v1.231.0 what was acknowledged as a warning is kept as that over a restart; a save that fails leaves it as it was; and one acknowledged before this version counts for both', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ack-warning-'));
  const path = join(dir, 'a.json');
  let now = at(D, 12), fail = false;
  const make = () => createCriticalAck({
    path, now: () => now, onsetOf: none, log: { info: () => {}, warn: () => {} }, save: (p, t) => { if (fail) throw new Error('disk'); writeFileSync(p, t); },
  });
  const W = [out('warning')], C = [out('critical')];
  const ack = make();
  ack.step(W);
  assert.deepEqual(ack.ack(null, 'web', W), { ok: true, acknowledged: 1 });
  const first = now;
  now += HOUR;
  const again = make();
  assert.deepEqual([again.view(W)[0]!.ackMs, again.view(C)[0]!.ackMs], [first, null], '★★ after a restart the critical would have been taken as acknowledged');
  again.step(C); // since now it is one: its first reminder is due in an hour, and a restart on the way does not put it off
  now += 50 * MIN;
  assert.deepEqual(make().due(C, clock), []);
  now += 10 * MIN;
  assert.deepEqual(make().due(C, clock).map((x) => x.dueMs), [first + 2 * HOUR]);
  fail = true;
  assert.equal(again.ack(null, 'web', C).ok, false);
  assert.deepEqual([again.view(W)[0]!.ackMs, again.view(C)[0]!.ackMs], [first, null], 'nothing is acknowledged, and nothing is forgotten');
  fail = false;
  assert.deepEqual(again.ack(null, 'web', C), { ok: true, acknowledged: 1 });
  assert.deepEqual(again.ack(null, 'web', C), { ok: true, acknowledged: 0 }, 'pressed twice');
  const third = make();
  assert.deepEqual([third.view(W)[0]!.ackMs, third.view(C)[0]!.ackMs], [now, now]);
  // A record of v1.230 has no mark: whoever acknowledged it did so for the fault.
  const recs = parseCriticals(JSON.stringify({ alarms: { [criticalKey(out('critical'))]: { sinceMs: first, seenMs: first, ackMs: first, ackBy: 'web', pushedForMs: null, spokenForMs: null } } }), now);
  assert.equal(criticalsView(recs, C, now, none)[0]!.ackMs, first);
  rmSync(dir, { recursive: true, force: true });
});

test('★★ v1.231.0 an alarm whose priority is switched off is not repeated either; and without a channel nothing is noted as pushed', async () => {
  const r = rig({ alerts: [slot()], start: at(D, 12), heard: [slot()] });
  r.allowed = (a) => a.severity !== 'critical';
  await r.run(65 * MIN);
  assert.deepEqual([r.asked, r.pushed.length], [0, 0], '★★ its first announcement and its push are switched off, and the reminder came all the same');
  r.allowed = () => true;
  await r.run(MIN);
  assert.deepEqual([r.said.length, r.pushed.length], [1, 1], 'switched on again: the one that is due');
  const n = rig({ alerts: [slot()], start: at(D, 12), heard: [slot()] });
  n.canPush = false;
  await n.run(65 * MIN);
  assert.deepEqual([n.said.length, n.pushed.length], [1, 0]);
  n.canPush = true;
  await n.run(MIN);
  assert.equal(n.pushed.length, 1, '★★ a phone that is set up while the reminder is due gets it: it was noted as sent');
});

test('★★ a new warning of the night is said from 7 AM, though the quiet hours end before; a critical as soon as they do', async () => {
  const r = rig({ alerts: [], start: at(D, 2) });
  await r.run(SETTLE_MS + MIN);
  r.answer = { ok: false, error: 'suppressed: quiet hours' };
  r.alerts = [warn('nws-watch', 'Winter storm watch'), reserve];
  await r.run(at(D, 5) - r.now);
  r.answer = { ok: true };
  await r.run(at(D, 6, 59) - r.now);
  assert.deepEqual(r.as, ['critical'], 'by 6:59');
  await r.run(5 * MIN);
  assert.equal(r.said.length, 2);
  assert.match(r.said[1]!, /Winter storm watch/);
});

test('★★ v1.231.0 a new warning, and the reminder of a fault that is one, never break the quiet hours; a critical, alone or with one, may', async () => {
  const link: Alert = { id: 'shp2-src-hw-3', severity: 'warning', category: 'SHP2', device: 'Panel', title: 'Source link issue', detail: 'SHP2 slot 3 shows connected but no hardware link.' };
  const after = async (alerts: Alert[]) => { const r = rig({ alerts, start: at(D, 12), onset: at(D, 12) + MIN }); await r.run(75 * MIN); return [r.said.map((s) => /Reminder/.test(s)), r.breaks]; };
  assert.deepEqual(await after([link]), [[false, true], [false, false]], 'said as news, and repeated an hour later');
  assert.deepEqual(await after([slot()]), [[false, true], [true, true]]);
  assert.deepEqual(await after([link, slot()]), [[false, false, true], [true, false, true]], 'the reminder names both, and the critical carries it');
});

test('★ other criticals are not repeated, nor anything in the first minutes after a start', async () => {
  const r = rig({ alerts: [reserve], start: at(D, 8), heard: [reserve] });
  await r.run(12 * HOUR);
  assert.deepEqual([r.asked, r.pushed.length], [0, 0]);
  const s = rig({ alerts: [slot()], start: at(D, 6) });
  await s.run(HOUR + 2 * MIN);
  const again = rig({ alerts: [slot()], start: at(D, 9), bootMs: at(D, 9) });
  again.ack.step([slot()]);
  await again.run(SETTLE_MS - MIN);
  assert.equal(again.asked, 0);
});

test('★★ one that could not be said or pushed is tried again, each on its own, and not for ever', async () => {
  const r = rig({ alerts: [slot()], start: at(D, 12), heard: [slot()] });
  r.answer = { ok: false, error: 'no speaker answered' };
  r.pushFails = true;
  await r.run(HOUR + 10 * MIN);
  const tries = r.asked;
  assert.ok(tries >= 3 && tries <= 10 * MIN / RETRY_MS + 1, `${tries} tries in ten minutes`);
  r.pushFails = false;
  await r.run(RETRY_MS + MIN);
  assert.deepEqual([r.pushed.length, r.said.length], [1, 0]);
  r.answer = { ok: true };
  await r.run(RETRY_MS + MIN);
  assert.deepEqual([r.pushed.length, r.said.length], [1, 1]);
  r.answer = { ok: false, error: 'suppressed: quiet hours' };
  const logged = r.log.length;
  await r.run(at(D, 23) - r.now);
  const asked = r.asked;
  await r.run(at(D2, 8) - r.now);
  assert.equal(r.asked, asked, 'too late for the evening one: the morning one comes');
  assert.ok(r.log.length - logged <= 2, 'quiet hours are not logged at every try');
  r.speaks = { criticals: false, warnings: false };
  await r.run(at(D2, 10) - r.now);
  assert.equal(r.asked, asked, 'speakers off: the phone alone');
  assert.equal(r.pushed.length, 3);
});

test('★★ a new warning is announced once while a critical stands, also in Spanish, one after another', async () => {
  const r = rig({ alerts: [slot(), warn('old', 'Old one')], start: at(D, 12), onset: at(D, 11), bootMs: at(D, 12) });
  assert.deepEqual(r.ack.ack(null, 'web', r.alerts), { ok: true, acknowledged: 1 });
  await r.run(20 * MIN);
  assert.equal(r.said.length, 0, 'what stood before the start is no news');
});

test('★★ … and each of several, with time between them', async () => {
  const r = rig({ alerts: [reserve], start: at(D, 12), heard: [reserve] });
  await r.run(20 * MIN);
  r.alerts = [reserve, warn('nws-watch', 'Winter storm watch'), warn('circuit-overload-4', 'Circuit near breaker limit')];
  await r.run(WARNING_STANDS_MS);
  assert.equal(r.said.length, 0);
  await r.run(MIN);
  assert.equal(r.said.length, 1);
  await r.run(HOUR);
  assert.equal(r.said.length, 2, 'each once');
  assert.ok(r.said.some((m) => /Winter storm watch/.test(m)) && r.said.some((m) => /Circuit near breaker limit/.test(m)));
  assert.ok(existsSync(r.path));
  r.speaks = { criticals: true, warnings: false };
  r.alerts = [reserve, warn('third')];
  await r.run(HOUR);
  assert.equal(r.said.length, 2, 'not where the speakers say criticals only');
});

test('★★★ a critical the broadcast has not named is said in its own words: one that came with another, and one of the quiet hours when they end', async () => {
  const blind: Alert = { id: 'telemetry-blind', severity: 'critical', category: 'Connectivity', device: 'Power add-on', title: 'Alarm system is blind', detail: 'No telemetry for 11 minutes.' };
  const both = [slot(), blind, warn('nws-watch', 'Winter storm watch')];
  const r = rig({ alerts: [], start: at(D, 12), heard: [slot()] });
  await r.run(SETTLE_MS + MIN);
  r.alerts = both;
  await r.run(CRITICAL_STANDS_MS);
  assert.equal(r.said.length, 0, 'the broadcast has its turn first');
  await r.run(MIN);
  assert.equal(r.said.length, 1);
  assert.match(r.said[0]!, /^Critical alarm\. Critical alarm\. .*Alarm system is blind/);
  assert.match(r.es[0]!, /^Alarma crítica\. Alarma crítica\. /);
  await r.run(20 * MIN);
  assert.equal(r.said.length, 2, 'and the warning after it, each once');
  assert.match(r.said[1]!, /Winter storm watch/);

  const night = rig({ alerts: [], start: at(D, 1) });
  await night.run(SETTLE_MS + MIN);
  night.answer = { ok: false, error: 'suppressed: quiet hours' };
  night.alerts = [slot(), blind];
  await night.run(at(D, 5) - night.now);
  assert.equal(night.said.length, 0);
  assert.ok(night.log.every((l) => !/not announced/.test(l)), 'quiet hours are not logged at every try');
  night.answer = { ok: true };
  const t0 = night.now;
  while (night.said.length === 0 && night.now - t0 < RETRY_MS + MIN) await night.run(MIN / 2);
  assert.equal(night.said.length, 1, 'the first with the next try');
  await night.run(NEXT_CRITICAL_MS);
  assert.deepEqual(night.said.map((m) => /slot 3/.test(m) ? 'slot' : /blind/.test(m) ? 'blind' : m), ['slot', 'blind'], 'the second a minute after the first, not at the pace of the tries');
});

test('★★★ the words of a red name the critical that has come, not the one that ranks first by its kind', () => {
  const critical = (id: string, category: Alert['category'], more: Partial<Alert> = {}): Alert => ({ id, severity: 'critical', category, device: 'x', title: id, detail: id, ...more });
  const blind = critical('telemetry-blind', 'Connectivity'), out = critical('shp2-pool-out', 'SHP2');
  const named = (alerts: Alert[], ...news: Alert[]) => pickPrimaryAlert(criticalNewsFirst(alerts, new Set(news.map(alertFingerprint))), 'red')!.id;
  assert.equal(named([slot(), blind]), 'shp2-src-err-3', 'control: by kind');
  assert.equal(named([slot(), blind], blind), 'telemetry-blind');
  assert.equal(named([blind, slot()], slot()), 'shp2-src-err-3');
  assert.equal(named([slot(), out], out), 'shp2-pool-out', 'also the one that yields to all others');
  assert.equal(named([slot(3, 64), blind], slot(3, 64)), 'shp2-src-err-3', 'another code is another fault');
  // News that is over, or is not for the voice, marks nothing.
  for (const rest of [[slot()], [slot(), { ...blind, annunciate: false }]] as Alert[][]) assert.ok(criticalNewsFirst(rest, new Set([alertFingerprint(blind)])).every((a) => a.saidBefore == null));
  const w = warn('w');
  assert.equal(criticalNewsFirst([w, slot(), blind], new Set([alertFingerprint(blind)]))[0], w, 'a warning is left as it is');
});

/* ───────────────────────────── the whole house ───────────────────────────── */

const T = { timeout: 240_000 };
/** Nights on one folder, one process after another: what was said and pushed in each. */
function house(t: TestContext, ...nights: Array<NightStep[] | ((dir: string) => NightStep[])>) {
  const dir = mkdtempSync(join(tmpdir(), 'standing-house-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return nights.map((n) => {
    const e = night({ dir, reserve: 10, env: { BROADCAST_MIN_SEVERITY: 'warning' }, steps: typeof n === 'function' ? n(dir) : n });
    assert.deepEqual(e.unhandled, []);
    return {
      said: e.heard.map((h) => (/ Reminder\. /.test(h.words) ? 'reminder' : /Energy source error/.test(h.words) ? 'the slot' : /Alarm system is blind/.test(h.words) ? 'blind' : h.words)),
      pushed: e.pushed.map((p) => p.title.replace(/^Power · /, '')), cards: e.cards, log: e.log,
    };
  });
}

test('★★★ THE CASE: a battery unit in fault, and then the panel\'s data stands still: the speakers say that, and not the fault a second time; a restart repeats neither', T, (t) => {
  const [first, second] = house(t,
    [{ min: 20, pool: 60, slotCode: 63, cores: 'dark' }, { min: 14, panel: 'replay' }],
    [{ min: 14, panel: 'replay' }, { min: 8, panel: 'ok' }]);
  assert.deepEqual(first!.said, ['the slot', 'blind']);
  assert.deepEqual(first!.pushed, ['[Critical] Energy source error — House Panel', '[Critical] Alarm system is blind — no telemetry — Power add-on']);
  assert.deepEqual(second!.said, [], '★★★ neither is news');
  assert.equal(second!.log.filter((l) => /red suppressed — this standing fault was already announced/.test(l)).length, 2, 'each was known when it came back');
});

test('★★★ a fault in the equipment is repeated after an hour, on the speakers and on the phone; acknowledged, it is not', T, (t) => {
  const steps = (ack: boolean): NightStep[] => [{ min: 30, pool: 60, slotCode: 63, cores: 'dark' }, { min: 50, ...(ack ? { ack: true } : {}) }];
  const [left] = house(t, steps(false)), [seen] = house(t, steps(true));
  assert.deepEqual(left!.said, ['the slot', 'reminder']);
  assert.deepEqual(left!.pushed, ['[Critical] Energy source error — House Panel', 'Not acknowledged: Energy source error']);
  assert.deepEqual(seen!.said, ['the slot']);
  assert.deepEqual(seen!.pushed, ['[Critical] Energy source error — House Panel']);
  assert.ok(seen!.cards.at(-1)!.some((a) => a.id === 'shp2-src-err-1' && a.severity === 'critical'), 'the alarm itself stands');
});

test('★★★ v1.231.0 THE FINDING: a battery out of the pool, and two outages: the first is acknowledged; an hour into the second one it is told again', T, (t) => {
  const [e] = house(t, [
    { min: 20, pool: 60, slotCode: 0 }, { min: 20, slot1: 'out' }, { min: 20, gridSta: 0 }, { min: 10, ack: true }, { min: 120, gridSta: 1 }, { min: 75, gridSta: 0 },
  ]);
  const about = e!.pushed.filter((p) => /out of the backup pool/.test(p) && !/Resolved/.test(p));
  assert.equal(about.filter((p) => p.startsWith('Not acknowledged')).length, 1, `★★★ ${e!.pushed.join(' · ')}`);
  assert.ok(about.at(-1)!.startsWith('Not acknowledged'), 'after the push of the second outage itself');
  assert.equal(e!.said.filter((w) => w === 'reminder').length, 1, e!.said.join(' · '));
});

/** The record of slot 1's error code in a house's folder, and that of the recorder. */
const recordOf = (dir: string, code = 63) => (JSON.parse(readFileSync(join(dir, 'critical-ack.json'), 'utf8')) as { alarms: Record<string, { sinceMs: number; seenMs: number }> }).alarms[`shp2-src-err-1|err${code}`]!;
const houseOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'house.json'), 'utf8')) as { t0: number; codeRead: { sinceMs: number } };

test('★★★ v1.230.1 after the update from v1.230.0 a fault that stands is neither said nor pushed again, and the page gives the time of its first reading', T, (t) => {
  let folder = '';
  const [, after] = house(t, [{ min: 20, pool: 60, slotCode: 63, cores: 'dark' }], (dir) => {
    folder = dir;
    const file = JSON.parse(readFileSync(join(dir, 'critical-ack.json'), 'utf8')) as { alarms: Record<string, { sinceMs: number; dated?: true }> };
    const rec = file.alarms['shp2-src-err-1|err63']!;
    rec.sinceMs += 10 * MIN; delete rec.dated; // as that version left it: the time of its own start
    writeFileSync(join(dir, 'critical-ack.json'), JSON.stringify(file));
    return [{ min: 25 }];
  });
  assert.deepEqual([after!.said, after!.pushed], [[], []]);
  assert.equal(recordOf(folder).sinceMs, houseOf(folder).codeRead.sinceMs);
});

test('★★★ v1.230.1 … and one that came in the last moments before the stop, neither pushed nor said, is both after it', T, (t) => {
  const [before, after] = house(t, [{ min: 3.5, pool: 60, slotCode: 63, cores: 'dark' }], [{ min: 20 }]);
  assert.deepEqual([before!.said, before!.pushed], [[], []]);
  assert.ok(before!.cards.at(-1)!.some((a) => a.id === 'shp2-src-err-1'), 'it stood');
  assert.deepEqual([after!.said, after!.pushed], [['the slot'], ['[Critical] Energy source error — House Panel']]);
});

test('★★★ v1.230.1 … also in the quiet hours, where its code was read before the stop and its alarm came after it: it is said as soon as they end', T, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'standing-quiet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (steps: NightStep[]) => night({ dir, reserve: 10, env: { BROADCAST_MIN_SEVERITY: 'warning', BROADCAST_QUIET_HOURS: '9-11' }, steps }); // the rig's clock begins at 10 AM
  const before = run([{ min: 12, pool: 60, slotCode: 0, cores: 'dark' }, { min: 2, slotCode: 63 }]);
  assert.ok(before.cards.at(-1)!.every((a) => a.id !== 'shp2-src-err-1'), 'control: not raised yet');
  const after = run([{ min: 60 }]);
  assert.deepEqual(before.heard.concat(after.heard).map((h) => [Math.floor(h.min), /Energy source error/.test(h.words), /Reminder/.test(h.words)]), [[60, true, false]], 'at 11 AM, and not as a reminder');
  assert.deepEqual(after.pushed.map((p) => p.title), ['Power · [Critical] Energy source error — House Panel']);
  const rec = recordOf(dir);
  assert.ok(Math.abs(rec.seenMs - rec.sinceMs) < MIN, 'its alarm came after the start: the page gives that time');
});

test('★★★ v1.231.0 where critical alarms may break the quiet hours, a new warning still waits for their end', T, (t) => {
  const on = (env: Record<string, string>, steps: NightStep[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'quiet-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const e = night({ dir, reserve: 10, env: { BROADCAST_MIN_SEVERITY: 'warning', BROADCAST_QUIET_HOURS: '9-12', CRITICAL_BREAKS_QUIET_HOURS: 'true', ...env }, steps }); // the rig's clock begins at 10 AM
    assert.deepEqual(e.unhandled, []);
    return e.heard;
  };
  const warned = on({}, [{ min: 15 }, { min: 130, slot3: 'out' }]); // one battery of three leaves the pool
  assert.ok(warned.length > 0 && warned.every((h) => h.min >= 120), JSON.stringify(warned));
  const critical = on({}, [{ min: 15, slotCode: 0 }, { min: 60, slotCode: 63 }]);
  assert.ok(critical.some((h) => h.min < 60 && /error code/i.test(h.words) || h.min < 60 && /Energy source error/.test(h.words)), JSON.stringify(critical));
});

test('★★★ v1.230.1 … and where the code changes in the quiet hours after a start: the new one is said as soon as they end, not only with the reminder', T, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'standing-change-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (steps: NightStep[]) => night({ dir, reserve: 10, env: { BROADCAST_MIN_SEVERITY: 'warning', BROADCAST_QUIET_HOURS: '11-12' }, steps }); // the rig's clock begins at 10 AM
  run([{ min: 65, pool: 60, slotCode: 63, cores: 'dark' }]);
  const after = run([{ min: 70, slotCode: 64 }]);
  assert.deepEqual(after.heard.map((h) => [Math.floor(h.min), /error code 64/.test(h.words), /Reminder/.test(h.words)]), [[120, true, false], [129, true, true]]);
});

test('★★★ v1.230.1 a code that comes again after an hour without a reading counts from then, also after a start of the add-on', T, (t) => {
  let folder = '';
  const since = () => (recordOf(folder).sinceMs - houseOf(folder).t0) / MIN;
  let first = 0;
  house(t, (dir) => { folder = dir; return [{ min: 20, pool: 60, slotCode: 63, cores: 'dark' }, { min: 60, slotCode: 'unread' }, { min: 10, slotCode: 63 }]; }, () => { first = since(); return [{ min: 10 }]; });
  assert.ok(first > 80 && first < 85, `the alarm came again after minute 80, not at minute 0: ${first}`);
  assert.equal(since(), first);
});

test('★★★ v1.230.1 THE FINDING: a fault of the quiet hours, then a power cut, and the cloud away for the first ten minutes after it: it is said as soon as they end, not with the reminder', T, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'standing-cut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (steps: NightStep[]) => night({ dir, reserve: 10, env: { BROADCAST_MIN_SEVERITY: 'warning', BROADCAST_QUIET_HOURS: '9-11' }, steps }); // the rig's clock begins at 10 AM
  const before = run([{ min: 12, pool: 60, slotCode: 0, cores: 'dark' }, { min: 8, slotCode: 63 }, { min: 0.5, line: 'down' }]);
  assert.ok(before.cards.some((c) => c.some((a) => a.id === 'shp2-src-err-1')), 'control: it was raised');
  const after = run([{ min: 10 }, { min: 35, line: 'up' }]);
  const heard = before.heard.concat(after.heard);
  assert.deepEqual(heard.map((h) => [/Energy source error/.test(h.words), /Reminder/.test(h.words)]), [[true, false]]);
  assert.ok(heard[0]!.min >= 60 && heard[0]!.min < 64, `minute ${heard[0]!.min}: the quiet hours end at minute 60`);
});

test('★★★ v1.230.1 THE FINDING: another code after a power cut, and the cloud away for more than half an hour: it counts from its own coming, not from that of the first', T, (t) => {
  let folder = '';
  house(t, (dir) => { folder = dir; return [{ min: 12, pool: 60, slotCode: 63, cores: 'dark' }, { min: 1, line: 'down' }]; }, [{ min: 40, slotCode: 64 }, { min: 12, line: 'up' }]);
  const min = (recordOf(folder, 64).sinceMs - houseOf(folder).t0) / MIN;
  assert.ok(min > 53 && min < 60, `minute ${min}: the cloud answers again at minute 53`);
});

test('★★★ the battery units fall silent and the panel goes on reading them: on the card, not said, not pushed; and the warnings an older version had pushed end in no false "Resolved"', T, (t) => {
  const [e] = house(t, [{ min: 15, pool: 60, slotCode: 0, cores: 'ok' }, { min: 25, cores: 'dark' }]);
  assert.deepEqual([e!.said, e!.pushed], [[], []]);
  assert.deepEqual(e!.cards.at(-1)!.filter((a) => a.id.startsWith('offline-')).map((a) => a.severity), ['info', 'info', 'info']);
  const [, after] = house(t, [{ min: 12, pool: 60, slotCode: 0, cores: 'dark' }], (dir) => {
    const ts = (JSON.parse(readFileSync(join(dir, 'house.json'), 'utf8')) as { now: number }).now - HOUR;
    writeFileSync(join(dir, 'notify_state.json'), JSON.stringify({ 'offline-COREXXX00XXX0001': { ts, sent: true, sev: 'warning', title: 'Device offline (per EcoFlow Cloud)' } }));
    return [{ min: 30 }, { min: 10, cores: 'ok' }];
  });
  assert.deepEqual(after!.said, []);
  assert.deepEqual(after!.pushed, ['Resolved: Device offline (per EcoFlow Cloud) — Core 1'], 'once, and when it has come back');
  assert.ok(after!.log.some((l) => /^(4[3-9]|5\d)[.\d]* notify: sent "Resolved: Device offline/.test(l)), 'not before');
});

/* ───────────────────────────── words ───────────────────────────── */

test('★ the words: how long, how many more, and nothing for the voice where nothing is for the voice', () => {
  assert.deepEqual([stoodFor(0), stoodFor(90 * MIN), stoodFor(23 * HOUR), stoodFor(DAY), stoodFor(6 * DAY + 3 * HOUR)].map((x) => `${x.en}/${x.es}`), ['1 hour/1 hora', '2 hours/2 horas', '23 hours/23 horas', '1 day/1 día', '6 days/6 días']);
  const two = buildReminderMessage([slot(), slot(1, 20)], () => HOUR)!;
  assert.match(two.en, / 1 more equipment fault has not been acknowledged either\. Acknowledge at console/);
  assert.match(two.es, /Hay otra falla del equipo sin confirmar\. Confirme en la consola/);
  assert.match(buildReminderMessage([slot(), slot(1), slot(2)], () => HOUR)!.en, / 2 more equipment faults have/);
  assert.equal(buildReminderMessage([slot(3, 63, { audible: false })], () => HOUR), null);
  const p = reminderPush([{ alert: slot(), sinceMs: 0 }, { alert: slot(1, 20), sinceMs: 0 }], HOUR);
  assert.match(p.body, /Also: Energy source error — SHP2 slot \d reports error code \d+\./);
});

test('★ an error code is explained from EcoFlow\'s own list, and one that is not on it is said to be not on it', () => {
  assert.equal(errorCodeMeaning(66), 'communication failure with the Smart Home Panel 2');
  assert.deepEqual([402, 408, 401, 409].map(errorCodeMeaning), ['overload of AC output socket 1', 'overload of AC output socket 7', null, null]);
  assert.equal(errorCodeSentence(511), " EcoFlow's code list: high temperature while charging.");
  assert.match(errorCodeSentence(461), /does not have this code; the EcoFlow app or EcoFlow support can say what it means\.$/);
});

test('★★ v1.230.1 a fault that only the EcoFlow app explains: its number, name and advice are told; no number is worked out for another code', () => {
  assert.equal(errorCodeMeaning(63), null, 'the public list still does not have it');
  assert.equal(appFault(63)?.app, 1063);
  assert.match(errorCodeSentence(63), /^ The EcoFlow app shows it as 1063, internal software communication error\. Its advice: force the unit to shut down, then switch it on again;/);
  assert.deepEqual([62, 64, 66, 461, 533].map(appFault), [null, null, null, null, null], 'one pair is no rule for the others');
  assert.deepEqual(errorCodeSpoken(461), { en: 'error code 461', es: 'el código de error 461' });
  assert.deepEqual(errorCodeSpoken(66), { en: 'error code 66', es: 'el código de error 66' }, 'a code of the public list is said by its number, as before');
});
