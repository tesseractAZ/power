/**
 * v1.225.0 — AN ERROR CODE THE DEVICE NO LONGER SAYS IS NOT AN ERROR CODE OF 0.
 *
 * A Core's `dpu-err` and a panel slot's `shp2-src-err` are critical alarms on a code the device's bodies carry. A body that
 * leaves the code out said nothing of the fault, and it took the alarm off the list all the same. Of a slot's alarm the card
 * on the phone was held (v1.220.2), so for half an hour the list and the card disagreed; a Core's said "Resolved". And three
 * minutes after either the speakers said "All clear. All stations report normal." of a fault nobody had read as gone.
 *
 * Now such an alarm stands for thirty minutes on the code last read, and says so in its text. Read as 0 within them, it is
 * resolved; read as an error, it goes on; and at their end it ENDS, in words that do not say the fault cleared, on the list, the
 * card and the ledger at the same minute. The condition goes back to green then, and its all-clear is not said. One body with a
 * code is still no fault that stood: a reconnect's blip raises nothing, with or without bodies that leave the code out behind it.
 *
 * The real store and the real alert monitor (helpers/monitorStoreRig.ts), one poll a minute from 14:00; what a speaker says, on the
 * whole house (helpers/wholeHouse.ts). Serials are made up.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startRig, closeRig, at, setClock, holdClock, PANEL, CORE, CORE2, listed, coreQuota, panelQuota, SnapshotStore, MIN, type Rig } from './helpers/monitorStoreRig.js';
import { night, type NightStep } from './helpers/wholeHouse.js';

const alertsMod = await import('../src/alerts.js');
const { coreErrEndNotice, readingEndNotice } = await import('../src/endNotices.js');
const { pickPrimaryAlert } = await import('../src/ttsService.js');

const PANEL2 = 'PANEXXX00XXX0002';
const T = { timeout: 120_000 };
let rig: Rig | null = null;
const stop = (): void => { rig?.stop(); rig = null; };
after(() => { stop(); closeRig(); });
const wipe = (): void => {
  for (const k of ['NOTIFY_STATE_PATH', 'DIGEST_STATE_PATH', 'CLEARED_LOG_PATH', 'IDLE_POOL_STATE_PATH', 'ALERT_ONSET_PATH', 'SHADOW_WITNESS_PATH']) {
    const f = process.env[k]!; if (existsSync(f)) unlinkSync(f);
  }
  const pending = process.env.NOTIFY_STATE_PATH!.replace(/(\.json)?$/, '-pending.json');
  if (existsSync(pending)) unlinkSync(pending);
};

/** What a device's body says of its error code: the code, or nothing. And what else can become of the device. */
type Says = number | 'nothing' | 'offline' | 'RESTART';
/** What it says, for how many polls, and how many minutes apart (one). */
type Script = Array<[Says, number, number?]>;
const CODE = 'hs_yj751_pd_appshow_addr.sysErrCode';
const flat = (s: Script): Array<[Says, number]> => s.flatMap(([says, n, every]) => Array.from({ length: n }, (): [Says, number] => [says, every ?? 1]));

/**
 * An afternoon from 14:00, one poll a minute, its first body with the code 0: `script` for Core 1, for slot 1 of the panel or
 * for slot 1 of a second panel; `core2` for a second Core beside the first. Everything else is well. Returned: when the alarm went on
 * and off the list, and what the phone was told, in minutes from 14:00.
 */
async function afternoon(of: 'a Core' | 'a slot' | 'a slot of the second panel', script: Script, core2?: Script) {
  stop(); wipe();
  const t0 = at(14);
  holdClock(t0);
  const make = (): Rig => startRig({ analytics: async (n) => (n === 'alarmForecast' ? null : []) });
  rig = make();
  const says: Array<[Says, number]> = [[0, 0], ...flat(script)];
  const says2 = core2 && [0 as Says, ...flat(core2).map(([s]) => s)];
  const id = of === 'a Core' ? `dpu-err-${CORE}` : of === 'a slot' ? 'shp2-src-err-1' : `shp2-src-err-1-${PANEL2}`;
  const list: string[] = [];
  const texts: Array<string | null> = [];
  const yielding: boolean[] = [];
  let m = 0;
  let first = true;
  for (const [now, min] of says) {
    m += min;
    if (now === 'RESTART') {
      const { pushes } = rig!;
      stop(); holdClock(t0 + m * MIN); rig = make(); rig.pushes.push(...pushes);
      first = true;
      continue;
    }
    holdClock(t0 + m * MIN);
    const { store } = rig!;
    const dark = (what: typeof of): number => (of === what && now === 'offline' ? 0 : 1);
    store.setDeviceList([
      ...listed([[CORE, dark('a Core')], ...(says2 ? [[CORE2, 1] as [string, number]] : [])], dark('a slot')),
      ...(of === 'a slot of the second panel' ? [{ sn: PANEL2, deviceName: 'Garage Panel', productName: 'Smart Home Panel 2', online: dark('a slot of the second panel') }] : []),
    ]);
    const panel = (cores: string[], code: Says | null): Record<string, unknown> => ({
      ...panelQuota({ pool: [60, 92_160], cores }), 'loadInfo.hall1Watt': [m, 134 + m, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
      ...(typeof code === 'number' ? { 'pd303_mc.backupIncreInfo.Energy1Info.errorCodeNum': code } : {}),
    });
    if (dark('a slot')) store.setDeviceQuota(PANEL, panel(says2 ? [CORE, CORE2] : [CORE], of === 'a slot' ? now : 0), 'rest');
    if (of === 'a slot of the second panel' && now !== 'offline') store.setDeviceQuota(PANEL2, panel(['COREXXX00XXX0009'], now), 'rest');
    for (const [sn, code] of [[CORE, of === 'a Core' ? now : 0], ...(says2 ? [[CORE2, says2[Math.min(m, says2.length - 1)]]] : [])] as Array<[string, Says]>) {
      if (code === 'offline') continue;
      const q = coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 60 - (m % 3) });
      if (typeof code === 'number') q[CODE] = code; else delete q[CODE];
      store.setDeviceQuota(sn, q, 'rest');
    }
    if (first) { store.markFirstPollSettled(); first = false; }
    await rig!.passes(3);
    const a = ((store.get().alerts ?? []) as Array<{ id: string; detail: string; fault?: string; codeUnread?: true }>).find((x) => x.id === id);
    const was = texts.at(-1) != null;
    if ((a != null) !== was) list.push(`+${m} ${a != null ? 'on' : 'off'}`);
    texts.push(a == null ? null : `${a.fault} ${a.detail}`);
    yielding.push(a?.codeUnread === true);
  }
  const minuteOf = (stamp: string): number => Number(stamp.slice(6, 8)) * 60 + Number(stamp.slice(9, 11)) - 14 * 60;
  const ours = rig!.pushes.filter((p) => /protection fault|Inverter error|Energy source error/.test(p.title));
  return {
    list: list.join(', '),
    phone: ours.map((p) => `+${minuteOf(p.at)} ${p.title.replace('Power · ', '')}`),
    bodies: ours.map((p) => p.body),
    /** What the card on the dashboard said at the poll of minute `min` (one poll a minute until then). */
    text: (min: number): string | null | undefined => texts[min],
    /** The minutes in which it stood on a code that was not sent (Alert.codeUnread): first, last and how many. */
    unread: [yielding.indexOf(true), yielding.lastIndexOf(true), yielding.filter(Boolean).length],
    /** Its rows in the ledger: the text it was raised with, and the title it is filed as closed under, if another. */
    ledger: () => (JSON.parse(readFileSync(process.env.CLEARED_LOG_PATH!, 'utf8')) as Array<{ alert: { id: string; detail: string }; closedAs?: { title: string } }>)
      .filter((r) => r.alert.id === id).map((r) => [r.alert.detail, r.closedAs?.title ?? null]),
    others: () => rig!.pushes.filter((p) => !ours.includes(p)).map((p) => p.title),
  };
}

const CORE_ON = '[Critical] Battery protection fault — Core 1';
const CORE_GONE = 'Resolved: Battery protection fault — Core 1';
const CORE_ENDED = 'Ended: Battery protection fault — Core 1';
const SLOT = { 'a slot': 'Smart Home Panel 2', 'a slot of the second panel': 'Garage Panel' } as const;

/* ═════════════ a Core ═════════════ */

test('★★★ a Core in fault, whose bodies then leave its code out: the alarm stands for half an hour on the code last read, says so, and ends in words that do not say "Resolved"', T, async () => {
  const e = await afternoon('a Core', [[533, 5], ['nothing', 40]]);
  assert.equal(e.list, '+4 on, +36 off', '★★★ on the list for thirty minutes from the first body without it (+6)');
  assert.deepEqual(e.phone, [`+4 ${CORE_ON}`, `+36 ${CORE_ENDED}`], '★★★ the release before pushed "Resolved" at +6');
  const MEANING = ' EcoFlow\'s public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means.'; // v1.230.0
  const plain = `err533 Core 1 reports system error code 533 (battery/BMS protection band).${MEANING}`;
  assert.equal(e.text(5), plain);
  const unread = `err533 Core 1 reports system error code 533 (battery/BMS protection band). Its newest replies carry no error code: this is the last one it gave.${MEANING}`;
  assert.equal(e.text(6), unread, '★ from the first such body');
  assert.equal(e.text(35), unread, 'and in the same words to the end: nothing about it reads as new');
  assert.deepEqual(e.unread, [6, 35, 30], 'in those minutes it yields the voice (THE VOICE, below)');
  assert.equal(e.bodies[1], 'Core 1 now answers without its error code. This alarm ended on that, not on a reading that shows the fault cleared: whether it has cleared is not known here.');
  assert.deepEqual(e.ledger(), [[plain.slice(7), 'Ended: Battery protection fault']], '★ and the ledger files it as ended');
  assert.deepEqual(e.others(), []);
});

test('★★★ the same Core sends its code again as 0 after twenty-five minutes: "Resolved", then and not before', T, async () => {
  const e = await afternoon('a Core', [[533, 5], ['nothing', 25], [0, 3]]);
  assert.equal(e.list, '+4 on, +31 off');
  assert.deepEqual(e.phone, [`+4 ${CORE_ON}`, `+31 ${CORE_GONE}`]);
  assert.doesNotMatch(e.bodies[1], /newest replies/, '★ of a code just read as 0 the notice does not say that none is sent');
  assert.deepEqual(e.ledger(), [['Core 1 reports system error code 533 (battery/BMS protection band). EcoFlow\'s public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means.', null]], 'nor does the ledger');
});

test('★★★ and still in error after them, under the same code or another: one alarm, never off the list, pushed once', T, async () => {
  for (const again of [533, 461]) {
    const e = await afternoon('a Core', [[533, 5], ['nothing', 20], [again, 6]]);
    assert.equal(e.list, '+4 on', `code ${again}`);
    assert.deepEqual(e.phone, [`+4 ${CORE_ON}`]);
    assert.match(e.text(26)!, new RegExp(`^err${again} Core 1 reports system error code ${again}[^:]*\\.$`), 'the code just read, and no word of a missing one');
  }
});

test('★★★ every third body without the code: raised, and it stays (every release before raised it for one minute at a time, or never)', T, async () => {
  const e = await afternoon('a Core', Array.from({ length: 14 }, (_, i): [Says, number] => [i % 3 === 2 ? 'nothing' : 533, 1]));
  assert.equal(e.list, '+5 on', 'three minutes of error read: the minute without it is not one of them');
  assert.deepEqual(e.phone, [`+5 ${CORE_ON}`]);
});

test('★★★ A RECONNECT\'S BLIP IS NOT A FAULT: one body with a code, then bodies without any; twice over, too', T, async () => {
  const once = await afternoon('a Core', [[4, 1], ['nothing', 12], [0, 2]]);
  assert.deepEqual([once.list, once.phone], ['', []], '★ no time runs for a code nobody reads');
  const twice = await afternoon('a Core', [[4, 2], ['nothing', 9], [4, 2], ['nothing', 9], [4, 2], [0, 2]]);
  assert.deepEqual([twice.list, twice.phone], ['', []], '★ and three blips ten minutes apart do not add up to one fault that stood');
});

test('★★ the add-on starts again while the code is not said: the card ends in the same words, and not as "Resolved"', T, async () => {
  const e = await afternoon('a Core', [[533, 5], ['RESTART', 1, 0], ['nothing', 14]]);
  assert.equal(e.list, '+4 on, +6 off', 'the clock is not on file: off the list, as before');
  assert.equal(e.phone.length, 2);
  assert.match(e.phone[1], /^\+\d+ Ended: Battery protection fault/);
});

test('★★ two Cores: each has its own code and its own clock', T, async () => {
  const e = await afternoon('a Core', [[533, 5], ['nothing', 1], [533, 5]], [[4, 1], ['nothing', 20]]);
  assert.equal(e.list, '+4 on');
  assert.deepEqual(e.phone, [`+4 ${CORE_ON}`], 'and nothing of the second');
});

test('★★★ in error again just past the half hour, before anything has ended the alarm: it goes on', T, async () => {
  for (const of of ['a Core', 'a slot'] as const) {
    const e = await afternoon(of, [[533, 5], ['nothing', 30], [533, 1, 1.5], [533, 5]]);
    assert.equal(e.list, '+4 on', `${of}: unread from +6, read again at +36.5`);
    assert.equal(e.phone.length, 1, '★ no "Resolved" of a fault read that very minute');
  }
});

/* ═════════════ a panel's slot ═════════════ */

for (const of of ['a slot', 'a slot of the second panel'] as const) {
  const name = SLOT[of];
  test(`★★★ ${of}: on the list for as long as its card is out, and both end at the same minute`, T, async () => {
    const e = await afternoon(of, [[533, 5], ['nothing', 40]]);
    assert.equal(e.list, '+4 on, +36 off', '★★★ the release before took it off at +6, and its card stayed until +36');
    assert.deepEqual(e.phone, [`+4 [Critical] Energy source error — ${name}`, `+36 Ended: Energy source error no longer read — ${name}`]);
    assert.match(e.text(5)!, /what it means\.$/);
    assert.match(e.text(6)!, /\)\. The panel's newest replies carry no error code for this slot: this is the last one it gave\. The battery unit in that slot reports it itself\. .*what it means\.$/);
    assert.deepEqual(e.unread, [6, 35, 30], 'in those minutes it yields the voice (THE VOICE, below)');
    assert.deepEqual(e.ledger().map(([, closedAs]) => closedAs), ['Ended: Energy source error no longer read']);
  });

  test(`★★★ ${of}: read as 0 after twenty-five minutes: "Resolved"; and one blip raises nothing`, T, async () => {
    const e = await afternoon(of, [[533, 5], ['nothing', 25], [0, 3]]);
    assert.equal(e.list, '+4 on, +31 off');
    assert.deepEqual(e.phone, [`+4 [Critical] Energy source error — ${name}`, `+31 Resolved: Energy source error — ${name}`]);
    const blip = await afternoon(of, [[4, 1], ['nothing', 12], [0, 2]]);
    assert.deepEqual([blip.list, blip.phone], ['', []]);
  });
}

test('★★ the panel goes dark in between: a dark panel said nothing, and its card gets its own half hour once it answers again', T, async () => {
  const e = await afternoon('a slot', [[533, 5], ['nothing', 25], ['offline', 10], ['nothing', 35]]);
  assert.deepEqual(e.phone, ['+4 [Critical] Energy source error — Smart Home Panel 2', '+71 Ended: Energy source error no longer read — Smart Home Panel 2'],
    'answering again from +41: thirty minutes from there, as every release since v1.220.2');
});

/* ═════════════ the store's clock, and the pure parts ═════════════ */

test('★★★ the store\'s clock of a Core\'s code: it stands still while the code is not read, and how long it is good for', () => {
  let t = at(14);
  const store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
  store.setClock(() => t);
  store.setDeviceList(listed([[CORE, 1]]));
  const put = (ms: number, code: number | null) => {
    t = ms;
    const q = coreQuota({ hvW: 0, hvA: 0, hvErr: 0 });
    if (code == null) delete q[CODE]; else q[CODE] = code;
    store.setDeviceQuota(CORE, q, 'rest');
    return store.dpuErrOnset(CORE);
  };
  assert.equal(put(at(14), null), null, 'no code, and none before it');
  assert.equal(store.errCodeLast(CORE), null);
  assert.deepEqual(put(at(14, 1), 533), { code: 533, sinceMs: at(14, 1) });
  assert.deepEqual(put(at(14, 6), 533), { code: 533, sinceMs: at(14, 1) });
  assert.deepEqual(put(at(14, 7), null), { code: 533, sinceMs: at(14, 1), unreadSinceMs: at(14, 7) });
  assert.equal(store.errCodeLast(CORE), 'unread');
  assert.deepEqual(put(at(14, 12), null), { code: 533, sinceMs: at(14, 1), unreadSinceMs: at(14, 7) }, 'from the first body without it');
  assert.deepEqual(put(at(14, 17), 533), { code: 533, sinceMs: at(14, 11) }, '★ the ten unread minutes are not counted');
  assert.equal(store.errCodeLast(CORE), 'in error');
  assert.deepEqual(put(at(14, 18), 461), { code: 461, sinceMs: at(14, 11) }, 'another code goes on with the clock of the one before (v1.220.2)');
  assert.equal(put(at(14, 19), 0), null);
  assert.equal(store.errCodeLast(CORE), null);
  // How long it is good for: thirty minutes where the code had stood its three, and three where it had not.
  for (const [stood, keep] of [[4 * MIN, 30 * MIN], [2 * MIN, 3 * MIN], [3 * MIN, 3 * MIN]]) {
    const from = at(16);
    const readAgain = (ms: number) => { put(from - MIN, 0); put(from, 533); put(from + stood - 1, 533); put(from + stood, null); return put(from + stood + ms, 533)?.sinceMs; };
    assert.equal(readAgain(keep), from + keep, `stood ${stood / MIN} min: kept for ${keep / MIN}`);
    assert.equal(readAgain(keep + 1), from + stood + keep + 1, '★ and a moment longer: a new run');
    put(from - MIN, 0); put(from, 533); put(from + stood - 1, 533);
    assert.notEqual(put(from + stood, null), null);
    t = from + stood + keep;
    assert.notEqual(store.dpuErrOnset(CORE), null);
    t += 1;
    assert.equal(store.dpuErrOnset(CORE), null, 'and nobody is told of a clock past that');
    assert.equal(store.errCodeLast(CORE), 'unread', '★ the code is still one nobody has read as gone');
  }
});

test('★★ what the store last heard of a slot\'s code: in error, not said since, read as 0', () => {
  let t = at(14);
  const store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
  store.setClock(() => t);
  store.setDeviceList(listed([[CORE, 1]], 1));
  const heard = (code: number | null) => {
    t += MIN; setClock(t);
    store.setDeviceQuota(PANEL, { ...panelQuota({ pool: [60, 92_160], cores: [CORE] }), ...(code == null ? {} : { 'pd303_mc.backupIncreInfo.Energy1Info.errorCodeNum': code }) }, 'rest');
    return store.errCodeLast(`${PANEL}:1`);
  };
  assert.deepEqual([null, 533, 533, null, null, 533, 0, null].map(heard), [null, 'in error', 'in error', 'unread', 'unread', 'in error', null, null]);
});

test('★★ whose code an alarm is about; its text without the addition; the closing notice of a Core\'s', () => {
  const { errCodeKey, withoutCodeUnread, ERR_CODE_UNREAD_END_MS } = alertsMod;
  assert.equal(ERR_CODE_UNREAD_END_MS, 30 * MIN);
  assert.deepEqual([
    errCodeKey({ id: `dpu-err-${CORE}` }), errCodeKey({ id: 'shp2-src-err-3', sourceSn: PANEL }), errCodeKey({ id: `shp2-src-err-2-${PANEL2}`, sourceSn: PANEL2 }),
    errCodeKey({ id: 'shp2-src-err-3' }), errCodeKey({ id: `dpu-pvh-err-${CORE}` }), errCodeKey({ id: 'shp2-src-hw-3', sourceSn: PANEL }),
  ], [CORE, `${PANEL}:3`, `${PANEL2}:2`, null, null, null]);
  assert.equal(withoutCodeUnread('A. Its newest replies carry no error code: this is the last one it gave.'), 'A.');
  assert.equal(withoutCodeUnread("B. The panel's newest replies carry no error code for this slot: this is the last one it gave."), 'B.');
  assert.equal(withoutCodeUnread('C.'), 'C.');
  const a = { id: `dpu-err-${CORE}`, title: 'Inverter error code' };
  const of = (projection: unknown) => ({ [CORE]: { sn: CORE, deviceName: 'Core 1', projection } }) as never;
  assert.deepEqual([coreErrEndNotice(a, of({ kind: 'dpu', sysErrCode: null }))?.prefix, coreErrEndNotice(a, of({ kind: 'dpu' }))?.prefix], ['Ended', 'Ended']);
  assert.equal(readingEndNotice(a, of({ kind: 'dpu', sysErrCode: null }))?.title, 'Inverter error code');
  assert.equal(coreErrEndNotice(a, of({ kind: 'dpu', sysErrCode: 0 })), null, 'read as 0: resolved');
  assert.equal(coreErrEndNotice(a, of(undefined)), null, 'nothing heard of the Core');
  assert.equal(coreErrEndNotice({ ...a, id: `dpu-soc-low-${CORE}` }, of({ kind: 'dpu', sysErrCode: null })), null, 'another alert of that Core');
});

/* ═════════════ what a speaker says ═════════════ */

const ALL_CLEAR = 'All clear. All stations report normal.';
/** An evening of the whole house: fifteen quiet minutes, then the steps. Its red lines, and its all-clears, in minutes. */
function evening(steps: NightStep[]) {
  const e = played(steps);
  return {
    reds: e.heard.filter((h) => /^Critical alarm/.test(h.words)).map((h) => Math.round(h.min)),
    clears: e.heard.filter((h) => h.words === ALL_CLEAR).map((h) => Math.round(h.min)),
    gated: e.log.filter((l) => /green adopted silently — .*not on its error code read as cleared/.test(l)).length,
  };
}
function played(steps: NightStep[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ef-err-code-'));
  try {
    const e = night({ dir, reserve: 10, steps: [{ min: 15, pool: 60, coreCode: 0, slotCode: 0 }, ...steps] });
    assert.deepEqual(e.unhandled, []);
    return e;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const which of ['coreCode', 'slotCode'] as const) {
  test(`★★★ THE VOICE (${which === 'coreCode' ? 'a Core' : 'a slot'}): "All clear" is said of a fault read as gone, and not of one whose code is no longer sent`, T, () => {
    const gone = evening([{ min: 10, [which]: 533 }, { min: 20, [which]: 'unread' }, { min: 20, [which]: 0 }]);
    assert.deepEqual(gone, { reds: [19], clears: [49], gated: 0 }, 'read as 0 at 45 min: said three minutes later, and once');
    const unread = evening([{ min: 10, [which]: 533 }, { min: 50, [which]: 'unread' }]);
    assert.deepEqual(unread, { reds: [19], clears: [], gated: 1 }, '★★★ every release before said it six minutes after the last code');
  });
}

for (const which of ['coreCode', 'slotCode'] as const) {
  test(`★★★ THE VOICE (${which === 'coreCode' ? 'a Core' : 'a slot'}): the alarm goes on without its code, and the house's internet line fails: "Alarm system is blind" is named, at the minute at which it is where the code was read as 0`, T, () => {
    const said = (then: 'unread' | 0): Array<[number, string]> => played([{ min: 10, [which]: 2 }, { min: 3, [which]: then }, { min: 12, line: 'down' }])
      .heard.map((h): [number, string] => [Math.round(h.min), /Alarm system is blind/.test(h.words) ? 'blind' : /reports error code 2|system error code 2/.test(h.words) ? 'the code' : h.words]).filter(([, w]) => !/^All clear/.test(w));
    const zero = said(0);
    assert.deepEqual(zero.map(([, w]) => w), ['the code', 'blind'], 'control');
    assert.deepEqual(said('unread'), zero, '★ the fault was named a second time in its place');
  });
}

test('★★★ THE VOICE: which of two criticals is named, one of them on a code that is no longer sent', () => {
  const alert = (id: string, category: string, more: object = {}) => ({ id, severity: 'critical', category, device: 'x', title: id, detail: id, ...more }) as never;
  const blind = alert('telemetry-blind', 'Connectivity'), out = alert('shp2-pool-out', 'SHP2'), outB = alert('shp2-pool-out-PANEXXX00XXX0002', 'SHP2');
  for (const [id, category, core] of [['shp2-src-err-1', 'SHP2', {}], [`dpu-err-${CORE}`, 'Battery', { coreNum: 1 }]] as const) {
    const sent = alert(id, category, core), unsent = alert(id, category, { ...core, codeUnread: true });
    for (const pair of [[sent, blind], [blind, sent]]) assert.equal(pickPrimaryAlert(pair, 'red')?.id, id, 'its code is sent: the fault, as before');
    for (const pair of [[unsent, blind], [blind, unsent]]) assert.equal(pickPrimaryAlert(pair, 'red')?.id, 'telemetry-blind', '★ no longer: the other');
    for (const gone of [out, outB]) for (const [with_, says] of [[sent, id], [unsent, (gone as { id: string }).id]] as const) {
      for (const pair of [[with_, gone], [gone, with_]]) assert.equal(pickPrimaryAlert(pair, 'red')?.id, says, '★★ "Core out of the backup pool" gives way to a code that is sent, and not to one that is no longer');
    }
    for (const three of [[unsent, out, blind], [out, unsent, blind], [blind, out, unsent]]) assert.equal(pickPrimaryAlert(three, 'red')?.id, 'telemetry-blind');
    assert.equal(pickPrimaryAlert([unsent], 'red')?.id, id, 'and alone it is the one that is named');
  }
});

test('★★★ THE VOICE: a Core in fault that goes offline or is taken out of its slot has not been read as gone either; one that comes back and is read as clear has', T, () => {
  const fault: NightStep = { min: 10, coreCode: 533 };
  const leaves: Array<[string, NightStep[]]> = [
    ['out of its slot, still answering with 533', [{ min: 35, slot1: 'out' }]],
    ['offline and out of its slot at once', [{ min: 35, core1: 'dark', slot1: 'out' }]],
    ['offline, and five minutes later out of its slot', [{ min: 5, core1: 'dark' }, { min: 35, slot1: 'out' }]],
    ['out of its slot, and five minutes later offline', [{ min: 5, slot1: 'out' }, { min: 35, core1: 'dark' }]],
  ];
  for (const [how, steps] of leaves) assert.deepEqual(evening([fault, ...steps]), { reds: [19], clears: [], gated: 1 }, `★★★ every release before said "All clear": ${how}`);
  const back = evening([fault, { min: 8, core1: 'dark' }, { min: 15, core1: 'ok', coreCode: 0 }]);
  assert.deepEqual([back.reds, back.clears.length, back.gated], [[19], 1, 0], 'offline for a while, then read as 0: said, once');
});

test('★★★ THE VOICE: the next condition\'s all-clear is said as ever, though the first fault is still unread', T, () => {
  const e = evening([{ min: 10, coreCode: 533 }, { min: 50, coreCode: 'unread' }, { min: 10, slotCode: 533 }, { min: 10, slotCode: 0 }]);
  assert.deepEqual([e.reds, e.clears, e.gated], [[19, 79], [89], 1]);
});
