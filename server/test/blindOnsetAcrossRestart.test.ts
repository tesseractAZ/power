/**
 * v1.224.0 — A RESTART IN THE MIDDLE OF A PANEL OUTAGE CHANGES NOTHING ABOUT "RESERVE ALARM BLIND".
 *
 * The alarm counts how long the pool has not been read: a warning at 15 minutes, off-grid a critical at 60. Within one process
 * that clock runs until the pool is READ. Across a restart it was carried only for a pool that had read unknown. A panel the
 * cloud lists offline keeps its last percent, so its outage was on no file: restarted 57 minutes into it, off-grid, the critical
 * push came 58 minutes late, and a critical already pushed was off the list for 15 minutes and a warning for the next 45. And
 * an onset that was on file left it at the panel's next body, whatever was in it: one without a pool figure, or the body of
 * before the outage, served again.
 *
 * The oracle is the run WITHOUT the restart: every scene runs twice, and at every minute the alarm must be the same, in severity
 * and in the time it states. First on the store and the alert computation (helpers/ladderOutageRig.ts), for the house panel and
 * for a second one, with the Cores reporting and with none; then whole nights with what was pushed (helpers/wholeHouse.ts).
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rig, core, PANEL, GARAGE, CORE9, type PanelAnswer } from './helpers/ladderOutageRig.js';
import { night, type NightStep } from './helpers/wholeHouse.js';

type Rig = ReturnType<typeof rig>;
const MIN = 60_000;
/** An install: its pool-unknown.json and its house-panel pin stay when the add-on restarts. */
function install(t: TestContext, garage = false): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'ef-blind-onset-'));
  process.env.POOL_UNKNOWN_PATH = join(dir, 'pool-unknown.json'); // read by each store when it is made
  t.after(() => { delete process.env.POOL_UNKNOWN_PATH; rmSync(dir, { recursive: true, force: true }); });
  return rig(t, { pinOnFile: true, garage });
}
const onFile = (): Record<string, { sinceMs: number; lastSeenMs: number }> => {
  const path = process.env.POOL_UNKNOWN_PATH!;
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
};
/** The alarm as it stands: its severity and the time it says the pool has been unread; null: it does not stand. */
const alarm = (r: Rig, sn?: string): string | null => {
  const a = r.blind(sn);
  return a == null ? null : `${a.severity} ${a.facts?.find((f) => f.label === 'Blind for')?.value}`;
};
/** The add-on restarts between two polls: down for the minute, but for the second its first poll takes. */
const restart = (r: Rig, downMs = 59_000): void => { r.advance(downMs); r.restart(); };
const times = (n: number, a: PanelAnswer): PanelAnswer[] => Array.from({ length: n }, () => a);
const NO_POOL: PanelAnswer = { pool: null };
const OLD: PanelAnswer = { again: 'old' };
/** The panel's last body of before the outage, by its name: also after another one ('replay' is the answer of the poll before). */
const LAST: PanelAnswer = { again: 'last' };
/** v1.225.0 — the upload the cloud was left with, which no poll has seen: sent so many minutes before it comes. */
const late = (uploadedMinAgo: number): PanelAnswer => ({ pool: 79, uploadedMinAgo });

/** Six minutes with the panel read at 80 %, then `parts`: one answer a minute, and a restart of the add-on between two parts
 *  (`restarts` false: none). The alarm at every minute of them. */
async function minutes(t: TestContext, sn: string, cores: number | 'offline', parts: PanelAnswer[][], restarts: boolean): Promise<Array<string | null>> {
  const second = sn === GARAGE;
  const r = install(t, second);
  const reads = (a: PanelAnswer) => (second ? { panel: 80, garage: a } : { panel: a });
  const list = second ? { ...core(cores), [CORE9]: cores } : core(cores);
  await r.polls(2, { ...reads(82), cores: list });
  await r.poll(reads({ pool: 81, as: 'old' }));
  await r.polls(2, reads(80));
  await r.poll(reads({ pool: 80, as: 'last' }));
  const out: Array<string | null> = [];
  for (const [i, part] of parts.entries()) {
    if (i > 0 && restarts) restart(r);
    for (const a of part) { await r.poll(reads(a)); out.push(alarm(r, second ? GARAGE : undefined)); }
  }
  return out;
}

test('★★★ v1.225.0 a plant where nothing changes: each upload says what the one before it said, and an outage counts from the last of them', async (t) => {
  const REST: PanelAnswer[] = times(70, { same: 'last' });
  for (const sn of [PANEL, GARAGE]) for (const parts of [[times(62, 'offline')], [times(5, 'offline'), times(57, 'offline')]] as PanelAnswer[][][]) {
    const where = `${sn === GARAGE ? 'a second panel' : 'the house panel'}, ${parts.length === 2 ? 'a restart in the outage' : 'no restart'}`;
    const moving = await minutes(t, sn, 'offline', parts, true);
    assert.deepEqual([moving.findIndex((x) => x != null), moving.findIndex((x) => x?.startsWith('critical'))], [14, 59], `premise (${where}): fifteen minutes, and an hour`);
    const rest = await minutes(t, sn, 'offline', [[...REST, ...parts[0]], ...parts.slice(1)], true);
    assert.deepEqual(rest.slice(0, REST.length), REST.map(() => null), `${where}: nothing while it answers`);
    assert.deepEqual(rest.slice(REST.length), moving, where);
  }
});

/* ══ (1) EVERY MINUTE THE SAME, WITH THE RESTART AND WITHOUT ═══════════════════════════════════════════ */

const READ: PanelAnswer[] = [74, 73, 72];
const SCENES: Array<[name: string, parts: PanelAnswer[][]]> = [
  ['at minute 57 of the outage, the panel listed offline before and after', [times(57, 'offline'), [...times(20, 'offline'), ...READ]]],
  ['at minute 10, before the alarm is due', [times(10, 'offline'), [...times(55, 'offline'), ...READ]]],
  ['at minute 20, and the panel comes back with an upload of before the restart that no poll had seen, then falls silent again', [times(20, 'offline'), ['offline', 'offline', late(22), ...times(3, 'replay'), ...times(40, 'offline'), ...READ]]],
  ['at minute 20 of an outage that lets go for a moment, each time with such an upload: before the restart, and after it', [[...times(10, 'offline'), late(9), ...times(9, 'offline')], [...times(10, 'offline'), late(19), ...times(45, 'offline'), ...READ]]],
  ['after such an upload has shown a percent over a pool that read unknown for twenty minutes, and it is dark again: the outage is on file from the first of them', [[...times(20, NO_POOL), ...times(8, 'offline'), late(7), ...times(2, 'offline')], [...times(45, 'offline'), ...READ]]],
  ['the same after forty minutes offline: on file from the first of those', [[...times(40, 'offline'), ...times(5, NO_POOL), ...times(8, 'offline'), late(7), ...times(2, 'offline')], [...times(10, 'offline'), ...READ]]],
  ['at minute 20, straight after such an upload: it takes nothing off the file', [[...times(19, 'offline'), late(9)], [...times(45, 'offline'), ...READ]]],
  ['at minute 3, straight after the last body has come once more, an older one before it: it came AT the outage\'s beginning, and takes nothing off the file', [['offline', OLD, LAST], [...times(62, 'offline'), ...READ]]],
  ['at minute 22, the cloud having gone on with the last body for the first three: the outage began with that body, not with the last time it was served', [[...times(3, LAST), ...times(19, 'offline')], [...times(50, 'offline'), ...READ]]],
  ['of an outage that lets go every ten minutes with the last body, and once with a new one: one new body ends no alarm that stands', [[...Array.from({ length: 6 }, () => [...times(9, 'offline'), LAST]).flat(), 76, ...times(3, 'offline')], [...times(8, 'offline'), ...READ]]],
  ['in the outage\'s first minute', [['offline'], [...times(62, 'offline'), ...READ]]],
  ['twice, at minutes 20 and 62', [times(20, 'offline'), times(42, 'offline'), [...times(10, 'offline'), ...READ]]],
  ['the panel is back with bodies that carry no pool figure, before the restart', [[...times(70, 'offline'), ...times(3, NO_POOL)], [...times(8, NO_POOL), ...READ]]],
  ['the same, seventeen of them: longer than the alarm waits', [[...times(50, 'offline'), ...times(17, NO_POOL)], [...times(4, NO_POOL), ...READ]]],
  ['the panel is back with no pool figure after the restart', [times(57, 'offline'), [...times(8, NO_POOL), ...READ]]],
  ['the cloud serves its body of before the outage, before the restart and after it', [[...times(70, 'offline'), ...times(8, 'replay')], [...times(8, 'replay'), ...READ]]],
  ['the same body for seventy minutes before the restart: longer than an entry nobody renews is believed', [[...times(20, 'offline'), ...times(70, 'replay')], [...times(8, 'replay'), ...READ]]],
  ['the same body after the restart only', [times(57, 'offline'), [...times(8, 'replay'), ...READ]]],
  ['that body, and a second restart in it', [times(57, 'offline'), times(4, 'replay'), [...times(8, 'replay'), ...READ]]],
  ['that body, then listed offline again', [times(57, 'offline'), [...times(8, 'replay'), ...times(6, 'offline'), ...READ]]],
  ['its quota fails after the restart', [times(57, 'offline'), [...times(8, 'fails'), ...READ]]],
  ['the device list drops the panel, then lists it offline', [['unlisted'], [...times(3, 'unlisted'), ...times(62, 'offline'), ...READ]]],
  ['the panel is back with no pool figure, then with an older body served again, and the restart in it', [[...times(40, 'offline'), ...times(8, NO_POOL), OLD, OLD], [OLD, ...times(12, NO_POOL), ...READ]]],
  ['no outage: bodies without a pool figure, then an older one served again, and the restart in it', [[...times(20, NO_POOL), OLD, OLD], [OLD, ...times(6, NO_POOL), ...READ]]],
  ['the same with the older body behind it and more without a pool figure before the restart: one time unread, not two', [[...times(20, NO_POOL), OLD, OLD, ...times(6, NO_POOL)], [...times(6, NO_POOL), ...READ]]],
  ['the replay after the restart, one true body in it, and a second restart', [times(20, 'offline'), [...times(10, 'replay'), 74, ...times(3, 'replay')], [...times(50, 'replay'), ...READ]]],
  ['bodies without a pool figure, more of them after the restart, then an older one for forty minutes', [times(10, NO_POOL), [...times(3, NO_POOL), ...times(62, OLD), ...READ]]],
  // v1.225.0 — the outage counts from the moment the last body came, and that body, served again after another one, came AT it, not after it.
  ['a body without a pool figure, then the LAST one of before the outage, and the restart in it', [[...times(70, 'offline'), NO_POOL, ...times(3, LAST)], [...times(20, LAST), ...READ]]],
  ['the same with an older one before that last one', [[...times(70, 'offline'), OLD, ...times(3, LAST)], [...times(20, LAST), ...READ]]],
];
for (const [name, parts] of SCENES) {
  test(`★★★ a restart ${/^(at|in|twice)/.test(name) ? '' : '— '}${name}: the alarm is the same at every minute as with no restart`, async (t) => {
    for (const cores of [60, 'offline'] as const) for (const sn of [PANEL, GARAGE]) {
      const where = `${sn === GARAGE ? 'a second panel' : 'the house panel'}, Cores ${cores}`;
      const without = await minutes(t, sn, cores, parts, false);
      const at = parts[0].length;
      if (at > 20) assert.ok(without[at] != null, `premise (${where}): the alarm stands at the restart — ${without[at]}`);
      assert.ok(without.some((x) => x?.startsWith('critical')) || parts.flat().length < 62, `premise (${where}): critical at an hour`);
      assert.equal(without.at(-1), null, `premise (${where}): read again, it is over`);
      assert.deepEqual(await minutes(t, sn, cores, parts, true), without, where);
    }
  });
}

// v1.225.0 — A POOL THAT WAS READ MINUTES AGO. A true body that comes while the replay latch is set is a reading: its percent is shown,
// and the ladder speaks on it. The outage of before it stayed on file all the same, for one new body ends no alarm that STANDS
// (section 2); where none stood, the next process raised one at once, critical, with the hour of before that reading in it.
const READ_WHILE_LATCHED: Array<[name: string, parts: PanelAnswer[][]]> = [
  ['nine minutes offline, the body of before for six, one true body, three minutes offline', [[...times(9, 'offline'), ...times(6, 'replay'), 76, ...times(3, 'offline')], times(8, 'offline')]],
  ['its quota fails for 58 minutes, the body of before for six, one true body, two minutes offline', [[...times(58, 'fails'), ...times(6, 'replay'), 76, ...times(2, 'offline')], times(8, 'offline')]],
  ['its quota fails for five minutes, then for an hour one body eight times over and a true one, by turns', [[...times(5, 'fails'), ...[78, 77, 76, 75, 74, 73, 72].flatMap((pct) => [...times(8, 'replay'), pct]), ...times(2, 'replay')], times(6, 'replay')]],
];
for (const [name, parts] of READ_WHILE_LATCHED) {
  test(`★★★ ${name}: a restart raises nothing for a pool read less than fifteen minutes ago`, async (t) => {
    for (const cores of [60, 'offline'] as const) for (const sn of [PANEL, GARAGE]) for (const restarts of [false, true]) {
      assert.deepEqual((await minutes(t, sn, cores, parts, restarts)).filter((x) => x != null), [], `${sn === GARAGE ? 'a second panel' : 'the house panel'}, Cores ${cores}, ${restarts ? 'with' : 'without'} the restart`);
    }
  });
}

test('★★ the same after an earlier alarm that stood and ended: it counts no more', async (t) => {
  const r = install(t);
  await r.polls(4, { panel: 80, cores: core('offline') });
  await r.polls(20, { panel: 'offline' });
  assert.equal(alarm(r), 'warning 20 min', 'premise');
  await r.polls(6, { panel: 79 });
  await r.polls(9, { panel: 'offline' });
  await r.polls(6, { panel: 'replay' });
  await r.poll({ panel: 76 });
  assert.deepEqual(onFile(), {});
  await r.polls(3, { panel: 'offline' });
  restart(r);
  await r.polls(8, { panel: 'offline' });
  assert.equal(alarm(r), null, 'read eleven minutes ago');
});

test('★★ the host clock is set back an hour in an outage: the pool read after that is read, though its time lies before the onset on file', async (t) => {
  const r = install(t);
  await r.polls(4, { panel: 80, cores: core('offline') });
  await r.polls(20, { panel: 'offline' });
  r.advance(-60 * MIN);
  await r.polls(2, { panel: 'offline' });
  await r.poll({ panel: 78 });
  assert.deepEqual([alarm(r), onFile()], [null, {}]);
  restart(r);
  await r.polls(5, { panel: 'offline' });
  assert.equal(alarm(r), null);
});

test('★★ the host clock is set back an hour in an outage, and the add-on restarts twice after it: the first of the new processes sets the clock of the alarm, and the second goes on with it', async (t) => {
  const r = install(t);
  await r.polls(20, { panel: 80, cores: core('offline') });
  r.advance(-60 * MIN);
  const line: Array<string | null> = [];
  for (const [i, n] of [9, 30, 41].entries()) {
    if (i > 0) restart(r);
    for (let m = 0; m < n; m++) { await r.poll({ panel: 'offline' }); line.push(alarm(r)); }
  }
  const from = (what: string): number => line.findIndex((x) => x?.startsWith(what)) + 1;
  assert.deepEqual([from('warning'), from('critical'), line.slice(from('warning') - 1).filter((x) => x == null).length], [25, 71, 0], '★ it left the list at the second restart for a quarter of an hour, and was critical half an hour late');
});

test('★★ dark for five minutes from the start of the add-on, then the body of before for four: an outage, also to the next process. Dark for two: none', async (t) => {
  for (const [dark, stands] of [[5, 16], [2, 22]] as const) for (const how of ['offline', 'fails'] as const) {
    const r = install(t);
    await r.polls(20, { panel: 60, cores: core('offline') });
    await r.poll({ panel: { pool: 60, as: 'last' } });
    restart(r);
    for (const a of [...times(dark, how), ...times(4, LAST)]) await r.poll({ panel: a });
    assert.equal(onFile()[PANEL] != null, dark === 5, `${dark} minutes ${how}: ${JSON.stringify(onFile())}`);
    restart(r);
    let m = dark + 4;
    do { await r.poll({ panel: 'offline' }); m += 1; } while (alarm(r) == null && m < 60);
    assert.equal(m, stands, `${dark} minutes ${how}: the minute of the alarm, counted from the first restart`);
  }
});

test('★★ a message on the panel\'s own channel says OFFLINE twenty seconds after its last body: the outage counts from there, and that body, served again, is of before it', async (t) => {
  const seen: Array<Array<string | null>> = [];
  for (const restarts of [false, true]) {
    const r = install(t);
    const line: Array<string | null> = [];
    const poll = async (panel: PanelAnswer): Promise<void> => { await r.poll({ panel }); line.push(alarm(r)); };
    await r.polls(5, { panel: 80, cores: core('offline') });
    await r.poll({ panel: { pool: 80, as: 'last' } });
    r.advance(20_000);
    r.store.setDeviceOnline(PANEL, false);
    r.advance(-20_000);
    for (const a of [...times(70, 'offline'), NO_POOL, ...times(3, LAST)]) await poll(a);
    if (restarts) restart(r);
    for (const a of [...times(20, LAST), ...READ]) await poll(a);
    seen.push(line);
  }
  assert.equal(seen[0]![72], 'critical 73 min', 'premise: it stands, and counts on');
  assert.deepEqual(seen[1], seen[0]);
});

test('premise of all of them: with no restart the alarm is a warning from minute 15 and a critical from minute 60', async (t) => {
  const seen = await minutes(t, PANEL, 'offline', [times(61, 'offline')], false);
  assert.deepEqual([seen[13], seen[14], seen[58], seen[59]], [null, 'warning 15 min', 'warning 59 min', 'critical 60 min']);
});

/* ══ (2) WHAT IS ON FILE, AND FOR HOW LONG ═════════════════════════════════════════════════════════════ */

test('★★★ a pool that is READ leaves nothing on file, at that very body: an outage that is over is not carried by the next restart', async (t) => {
  const r = install(t);
  await r.polls(3, { panel: 80, cores: core('offline') });
  const read = Date.now();
  await r.polls(20, { panel: 'offline' });
  assert.deepEqual(onFile(), { [PANEL]: { sinceMs: read, lastSeenMs: Date.now() } }, 'premise: the outage is on file, since the last data and seen by the last poll');
  await r.poll({ panel: 'replay' });
  assert.equal(onFile()[PANEL]?.sinceMs, read, 'a body served again is no reading');
  await r.poll({ panel: 79 });
  assert.deepEqual(onFile(), {}, '★ read: gone, not a minute later');
  restart(r);
  await r.polls(14, { panel: 'offline' });
  assert.equal(alarm(r), null, 'and the next process counts the next outage by itself');
  await r.polls(2, { panel: 'offline' });
  assert.match(String(alarm(r)), /^warning 1[56] min$/);
});

test('★★ an outage carried across a restart leaves the file at the first reading in the new process, too', async (t) => {
  const r = install(t);
  await r.polls(3, { panel: 80, cores: core('offline') });
  await r.polls(30, { panel: 'offline' });
  restart(r);
  await r.poll({ panel: 78 });
  assert.equal(alarm(r), null);
  assert.deepEqual(onFile(), {}, 'read by the first body: nothing left to carry');
  restart(r);
  await r.polls(5, { panel: 'offline' });
  assert.equal(alarm(r), null, 'the outage before the reading is not brought back');
});

test('★★★ after an outage the few loads of the panel give it the same figures as before it: its first upload reads the pool, and the outage leaves the file with the alarm', async (t) => {
  const r = install(t);
  await r.poll({ panel: 80, cores: core('offline') });
  for (const as of ['a', 'b', 'c']) await r.poll({ panel: { pool: 80, as } });
  await r.polls(20, { panel: 'offline' });
  for (let m = 0; m < 10; m++) {
    await r.poll({ panel: { again: 'abc'[m % 3]! } });
    assert.ok(alarm(r) != null && onFile()[PANEL] != null, `control: the bodies of before it themselves do not, ${m} minutes back`);
  }
  await r.poll({ panel: { same: 'b' } });
  assert.deepEqual([alarm(r), onFile()], [null, {}], '★ read: nothing left to carry');
  restart(r);
  await r.polls(8, { panel: 'offline' });
  assert.equal(alarm(r), null, 'the next process does not bring it back');
});

test('★★ a panel dark since the add-on started, for forty minutes, and then the cloud serves its body of before the outage: that one is no reading, and a restart brings the outage along', async (t) => {
  const run = async (second: boolean): Promise<Array<string | null>> => {
    const r = install(t);
    await r.poll({ panel: { pool: 81, as: 'old' }, cores: core('offline') });
    await r.poll({ panel: { pool: 80, as: 'last' } });
    restart(r);
    const out: Array<string | null> = [];
    const go = async (...answers: PanelAnswer[]) => { for (const a of answers) { await r.poll({ panel: a }); out.push(alarm(r)); } };
    await go(...times(40, 'offline'), ...times(5, LAST));
    if (second) restart(r);
    await go(...times(20, LAST), ...READ);
    return out;
  };
  const without = await run(false);
  assert.deepEqual([without[39], without[44], without.at(-1)], ['warning 39 min', 'warning 44 min', null], 'premise');
  assert.deepEqual(await run(true), without);
});

test('★★★ a panel with few loads says the same three things in turn, and the add-on restarts: each is an upload of its own, the panel has answered every poll, and restarts are no outage, also where its first quota fails. Where the cloud serves the three OLD uploads in turn, nothing has been read since: from the second restart on "Reserve alarm blind" stands', async (t) => {
  for (const sn of [PANEL, GARAGE]) for (const uploads of ['its own', 'old'] as const) for (const [restarts, every] of [[2, 20], [4, 15]] as const) for (const fails of [0, 1, 3]) {
    const second = sn === GARAGE;
    const r = install(t, second);
    const poll = (a: PanelAnswer) => r.poll({ ...(second ? { panel: 80, garage: a } : { panel: a }), cores: core('offline') });
    let k = 0;
    const inTurn = () => { const name = 'abc'[k++ % 3]!; return poll(uploads === 'old' ? { again: name } : { same: name }); };
    for (const as of ['a', 'b', 'c']) await poll({ pool: 80, as });
    for (let m = 0; m < 40; m++) await inTurn();
    const stood: string[] = [];
    for (let i = 0; i < restarts; i++) {
      restart(r);
      for (let m = 0; m < every + (i + 1 < restarts ? 0 : 40); m++) {
        await (m < fails ? poll('fails') : inTurn());
        if (alarm(r, second ? GARAGE : undefined) != null) stood.push(`${i + 1}. restart + ${m} min`);
      }
    }
    const blind = Array.from({ length: restarts }, (_, i) => Array.from({ length: every + (i + 1 < restarts ? 0 : 40) }, (_, m) => `${i + 1}. restart + ${m} min`)).slice(1).flat();
    assert.deepEqual(stood, uploads === 'old' ? blind : [], `${second ? 'a second panel' : 'the house panel'}, ${uploads} uploads, ${restarts} restarts, one every ${every} minutes, the first ${fails} quotas of each failed`);
  }
});

test('★★ five short dropouts with a reading after each: no alarm, nothing on file after a reading, and a restart counts from the last one', async (t) => {
  const r = install(t);
  await r.polls(3, { panel: 80, cores: core(60) });
  for (let i = 0; i < 5; i++) {
    await r.polls(3, { panel: 'offline' });
    assert.ok(onFile()[PANEL], 'premise: a dropout is on file');
    await r.poll({ panel: 80 - i });
    assert.deepEqual([alarm(r), onFile()], [null, {}], `after dropout ${i + 1}`);
  }
  const read = Date.now();
  await r.polls(2, { panel: 'offline' });
  restart(r);
  await r.poll({ panel: 'offline' });
  assert.equal(onFile()[PANEL]?.sinceMs, read);
  await r.polls(10, { panel: 'offline' });
  assert.equal(alarm(r), null, '13 minutes since the last reading, 33 since the first dropout');
});

test('★★ the panel is back without a pool figure: what is on file is the onset of the OUTAGE, also before the alarm has stood', async (t) => {
  const r = install(t);
  await r.polls(3, { panel: 80, cores: core('offline') });
  const read = Date.now();
  await r.polls(9, { panel: 'offline' });
  await r.polls(3, { panel: NO_POOL });
  assert.equal(alarm(r), null, 'premise: twelve minutes unread');
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, null, 'premise: the pool reads unknown by now');
  assert.equal(onFile()[PANEL]?.sinceMs, read);
  restart(r);
  await r.polls(3, { panel: NO_POOL });
  assert.equal(alarm(r), 'warning 15 min', 'after the restart the pool has been unread for as long as it has');
});

test('★★ a panel that stays listed ONLINE while its quota fails: on file from the fourth minute, since its last body — also where that one was the first of this process and a repeat', async (t) => {
  const r = install(t);
  await r.polls(3, { panel: 80, cores: core('offline') });
  restart(r);
  await r.polls(4, { panel: 'replay' });
  assert.deepEqual(onFile(), {}, 'premise: no outage is known: a percent on show, repeated');
  const last = Date.now();
  await r.polls(3, { panel: 'fails' });
  assert.deepEqual(onFile(), {}, 'three minutes without a body: the percent is still believed');
  await r.polls(2, { panel: 'fails' });
  assert.equal(onFile()[PANEL]?.sinceMs, last, '★ on file, since the last body');
  assert.equal(alarm(r), null, 'and in this process nothing changes: the telemetry alarm covers a panel listed online');
  restart(r);
  await r.polls(8, { panel: 'fails' });
  assert.equal(alarm(r), null, 'thirteen minutes');
  await r.polls(2, { panel: 'offline' });
  assert.equal(alarm(r), 'warning 15 min', 'counted from the last body, not from the restart');
});

test('★★ one new body among replayed ones ends no standing alarm, so it takes nothing off the file; the next one does both', async (t) => {
  const r = install(t);
  await r.polls(3, { panel: 80, cores: core('offline') });
  const read = Date.now();
  await r.polls(20, { panel: 'offline' });
  await r.polls(10, { panel: 'replay' });
  await r.poll({ panel: 74 });
  assert.equal(alarm(r), 'warning 31 min', 'premise: the replay latch lets go at the second new body');
  assert.equal(onFile()[PANEL]?.sinceMs, read, '★ still on file: a restart now must not lose the alarm that stands');
  await r.poll({ panel: 73 });
  assert.deepEqual([alarm(r), onFile()], [null, {}]);
});

test('control: an add-on that was down for longer than an hour carries nothing, one down for less does', async (t) => {
  for (const [downMin, stands] of [[59, true], [62, false]] as const) {
    const r = install(t);
    await r.polls(3, { panel: 80, cores: core('offline') });
    await r.polls(20, { panel: 'offline' });
    restart(r, downMin * MIN);
    await r.poll({ panel: 'offline' });
    assert.equal(alarm(r) != null, stands, `down for ${downMin} minutes: ${alarm(r)}`);
  }
});

/* ══ (3) WHOLE NIGHTS: WHAT IS PUSHED ══════════════════════════════════════════════════════════════════ */

for (const cores of ['dark', 'ok'] as const) {
  test(`★★★ the whole house (${cores === 'dark' ? 'no Core reporting' : 'the Cores reporting'}): the add-on restarts 57 minutes into a panel outage, off-grid — the critical push comes when it is due, not an hour later`, { timeout: 200_000 }, (t) => {
    const house = () => { const d = mkdtempSync(join(tmpdir(), 'ef-blind-onset-night-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
    const before: NightStep[] = [{ cores, gridSta: 0, pool: 60, panel: 'ok', min: 20 }, { panel: 'offline', min: 57 }], after: NightStep[] = [{ min: 75 }];
    const one = night({ dir: house(), reserve: 15, steps: [...before, ...after] });
    const dir = house();
    const p1 = night({ dir, reserve: 15, steps: before }), p2 = night({ dir, reserve: 15, steps: after });
    assert.deepEqual([one, p1, p2].flatMap((e) => e.unhandled), []);
    const blind = (...e: Array<ReturnType<typeof night>>) => e.flatMap((x) => x.pushed).filter((p) => /Reserve alarm blind/.test(p.title)).map((p) => `${Math.floor(p.min)} ${p.severity}`);
    assert.deepEqual(blind(one), ['35 warning', '79 critical'], 'premise: with no restart, at 15 and at 60 minutes of the outage');
    assert.deepEqual(blind(p1, p2), blind(one), '★ and the same with the restart');
    assert.ok(p2.cards[0].some((c) => c.id === 'reserve-alarm-blind' && c.severity === 'critical'));
    assert.deepEqual(p2.pushed.filter((p) => /Resolved/.test(p.title)), [], 'nothing is called over');
  });
}
