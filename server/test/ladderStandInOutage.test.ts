/**
 * v1.221.0 — DURING A PANEL OUTAGE THE SoC LADDER FOLLOWS THE POOL'S CORES DOWN, where every one of them is heard on
 * its own stream, and the "Reserve alarm blind" alert says what the ladder itself reads.
 *
 * THE DEFECT. The store keeps a panel's last pool percent while the panel is listed offline, while its quota fails and
 * while the cloud serves one body again. The ladder read that kept percent alone (v1.220.3 changed the alert's words,
 * not the ladder): with the panel dark at 80 % and its Cores falling through 50, 40, 30 and 20 %, no rung was spoken.
 *
 * THE CHANGE. While the panel's figure is only kept (no pool read for ten minutes), the ladder is fed the LOWER of that
 * figure and the pool's stand-in: the mean of the pool's Cores, each counted by the percent its own stream last carried,
 * once it has stood ninety seconds (src/ladderFeed.ts). With no Core heard on its stream it is fed the kept figure on
 * every tick, as before.
 *
 * Every case drives the REAL store (its own clocks: DeviceSnapshot.poolRead and .stream), the REAL ladders and the REAL
 * alert computation over one snapshot (helpers/ladderOutageRig.ts). One poll is one minute; a Core told to stream
 * sends two messages between polls. The rule's bounds, pure: test/ladderFeed.test.ts. The ladders' wiring on a
 * hand-written device map: test/socLaddersStandIn.test.ts. Serials are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { rig, core, stream, live, settle, PANEL, GARAGE, CORE1, CORE2, CORE3, CORE9, CORE_WH, MIN } from './helpers/ladderOutageRig.js';
import type { CoreAnswer, PanelAnswer, PollStep } from './helpers/ladderOutageRig.js';

const { socAlarmMessage, socAlarmAdvisory, BATTERY_SOC_THRESHOLDS } = await import('../src/batterySocAlarm.js');
const { buildAlertMessage, verbalizeForTts } = await import('../src/ttsService.js');
const { POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS: ONE_PASS } = await import('../src/poolOut.js');
const { translateDpuMqtt } = await import('../src/ecoflow/mqttTranslate.js');

type Rig = ReturnType<typeof rig>;
type Blind = Parameters<typeof buildAlertMessage>[1][number];
const say = (pct: number, name?: string): string => socAlarmMessage(BATTERY_SOC_THRESHOLDS.find((t) => t.pct === pct)!, name);
/** The line of a reading that speaks at a MEDIUM rung's priority and has crossed `pct` (socGridDispatch.ts spokenCrossing). */
const medium = (pct: number, name?: string): string => socAlarmMessage({ pct, priority: 'medium' }, name);
const fact = (r: Rig, sn?: string) => r.blind(sn)?.facts?.find((f) => f.label === 'Alarm ladder reads')?.value;
/** The first clause of the detail, how long the panel has been unread: what the spoken form opens with. */
const unread = (detail: string) => /^(.*? backup-pool telemetry has been unreadable for \d+ (?:min|h|d)) — /.exec(detail)![1];
/** The detail around the ladder's sentence, for the house panel and for another. */
const HOUSE = (b: Blind, sentence: string) => `${unread(b.detail)} — the reserve/runway alarms cannot see the pool. ${sentence} If this persists, power-cycle the SHP2 network connection.`;
const OTHER = (b: Blind, sentence: string) => `${unread(b.detail)} — its reserve and runway alarms cannot see the pool. ${sentence} If this persists, power-cycle the panel's network connection.`;
/** What the broadcast says of the alarm, at its level, as the voice reads it. */
const spoken = (a: Blind) => verbalizeForTts(buildAlertMessage(a.severity === 'critical' ? 'red' : 'yellow', [a]));
/** v1.220.3's sentence for the voice, which stands wherever the ladder holds no stand-in (blindAlarmVoice.ts ladderEn). */
const SAID_BEFORE = (pct: number, its = 'The') => `${its} SoC alarm ladder is not following the pool: it holds an older reading, ${pct}%.`;
/** The same alarm with v1.220.3's spoken form in place of this version's. */
const before = (a: Blind, pct: number, its = 'The'): Blind => ({ ...a, spokenDetail: `${unread(a.detail)}. ${SAID_BEFORE(pct, its)}` });
const shown = (r: Rig, sn = PANEL): number | null | undefined => (r.device(sn) as any)?.projection?.backupBatPercent;
const poolRead = (r: Rig, sn = PANEL): { pct: number; agoMin: number } | null => {
  const p = (r.device(sn) as any)?.poolRead;
  return p ? { pct: p.pct, agoMin: (Date.now() - p.atMs) / MIN } : null;
};
const streamOf = (r: Rig, sn: string): { lastAgoS: number; soc: { pct: number; agoS: number } | null } | null => {
  const s = (r.device(sn) as any)?.stream;
  return s ? { lastAgoS: (Date.now() - s.lastAtMs) / 1000, soc: s.soc ? { pct: s.soc.pct, agoS: (Date.now() - s.soc.atMs) / 1000 } : null } : null;
};
/** How long ago the ladder last read what it holds, as the alert prints it (from ninety seconds on: whole minutes). */
const heldAgo = (r: Rig, sn = PANEL) => `${Math.round((Date.now() - r.feed(sn)!.standIn!.atMs) / MIN)} min`;

// ─── The alarm ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('★★★ the panel dark at 80 % while its Cores fall: the ladder speaks 50, 40, 30 and 20 %, each once, and the alert says the ladder is reading the Cores', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) }); // minute 5: the panel's last new body
  // Listed offline from here on. For ten minutes its figure is a reading of ten minutes or less, and is read alone,
  // whatever its Cores say: a few missed polls change nothing.
  await r.polls(9, { panel: 'offline', ...live(49) });
  assert.deepEqual(r.feed(), { soc: 80, reads: 'panel', kept: 80, readAtMs: r.device(PANEL).poolRead!.atMs, standIn: null, restored: false });
  assert.deepEqual(r.said(), []);
  // Ten minutes: the figure is only kept. The Cores' mean has stood for minutes, and is read on this very tick.
  await r.poll();
  assert.deepEqual(r.feed(), { soc: 49, reads: 'cores-below', kept: 80, standIn: { pct: 49, atMs: Date.now(), beside: 80, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(50)], '80 → 49 in one reading is not refused as an implausible drop: a stand-in has stood ninety seconds beside each Core\'s REST body');
  // Each further fall is read once it has stood ninety seconds. Ten points in one message are a reading once the next
  // message says the same (coreStream.ts), so from the fortieth second of its first minute: in the third minute.
  await r.polls(2, live(39));
  assert.equal(r.feed()?.soc, 49, 'eighty seconds of 39 %: not yet');
  await r.poll();
  assert.deepEqual(r.said(), [say(50), say(40)]);
  await r.polls(3, live(29));
  await r.polls(3, live(19));
  assert.deepEqual(r.said(), [say(50), say(40), say(30), say(20)], 'each rung once, at its own crossing');
  assert.deepEqual(r.announced.map((a) => a.priority), ['low', 'low', 'low', 'medium']);
  assert.equal(shown(r), 80, 'the snapshot still shows the panel\'s last figure');
  // The alert, nineteen minutes into the outage, says which figure the ladder reads: on v1.220.3's sentence ("reading
  // the panel's last pool figure (80%), which is not live, so it is not following the pool") it was false of this ladder.
  const b = r.blind()!;
  assert.equal(b.severity, 'warning');
  assert.equal(b.detail, HOUSE(b, 'The SoC alarm ladder is reading the mean of the pool\'s Cores (19%), which is below the panel\'s last pool figure (80%, not live).'));
  assert.equal(unread(b.detail), 'SHP2 backup-pool telemetry has been unreadable for 19 min');
  assert.equal(b.spokenDetail, 'SHP2 backup-pool telemetry has been unreadable for 19 min. The SoC alarm ladder reads the mean of the pool\'s Cores, 19%.');
  assert.equal(fact(r), '19% (the mean of the pool\'s Cores; the panel\'s last figure is 80%, not live)');
  // The on-screen low-backup band is the panel's figure's, as before: none at 80 %. What the ladder reads is on the
  // blind alarm's card.
  assert.deepEqual(r.alerts().filter((a) => a.id.startsWith('backup-soc-')), []);
});

test('★★★ control: with no Core heard on its own stream the ladder is fed the kept figure on every tick and the alert is v1.220.3\'s, word for word', async (t) => {
  for (const streams of [stream('silent'), stream('pack')]) {
    const r = rig(t);
    await r.polls(6, { panel: 80, cores: core(80), streams });
    for (let i = 0; i < 16; i++) {
      // The Cores' REST bodies read 19 %: a body the cloud may be serving again cannot be told from a reading. And a
      // stream that sends pack power and never the unit percent has carried no percent.
      await r.poll({ panel: 'offline', cores: core(19) });
      assert.deepEqual(r.feed(), { soc: 80, reads: i < 9 ? 'panel' : 'kept', kept: 80, ...(i < 9 ? { readAtMs: r.device(PANEL).poolRead!.atMs } : {}), standIn: null, restored: false }, `poll ${i + 1}`);
    }
    assert.deepEqual(r.said(), []);
    const b = r.blind()!;
    assert.equal(b.detail, HOUSE(b, 'The SoC alarm ladder is reading the panel\'s last pool figure (80%), which is not live, so it is not following the pool. The pool\'s Cores listed online read a mean of 19%.'));
    assert.equal(b.spokenDetail, `${unread(b.detail)}. ${SAID_BEFORE(80)}`);
    assert.equal(fact(r), '80% (the panel\'s last figure, not live)');
  }
});

test('★★★ a Core whose stream went silent is not read by one pack-power message an hour later: its percent of an hour ago, still in its REST body, drives no rung', async (t) => {
  const r = rig(t);
  // The pool at 9 %, the Cores on their streams. (A first reading arms the ladder in silence.)
  await r.polls(4, { panel: 9, ...live(9) });
  assert.deepEqual(streamOf(r, CORE1)?.soc, { pct: 9, agoS: 20 });
  // It recharges to 33 %, which the panel reports (every rung from 30 % down is armed again). The Cores' streams
  // fall silent, and the cloud serves their bodies of before again: 9 %.
  await r.polls(8, { panel: 33, cores: core('replay'), streams: stream('silent') });
  assert.equal((r.device(CORE1) as any).projection.soc, 9);
  assert.equal(r.baseline().armed['30'], true);
  // The panel goes dark at 33 %; an hour passes.
  await r.polls(60, { panel: 'offline' });
  assert.deepEqual(r.feed(), { soc: 33, reads: 'kept', kept: 33, standIn: null, restored: false });
  // Each Core's stream is heard again: pack power, no unit percent.
  await r.polls(6, { streams: stream('pack') });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 20, soc: null }, 'a new run of messages, and it has carried no percent');
  assert.deepEqual(r.feed(), { soc: 33, reads: 'kept', kept: 33, standIn: null, restored: false });
  assert.deepEqual(r.said(), [], 'counted by "its readings are changing", the Cores read 9 % and the ladder spoke a critical for a pool at 33 %');
  // The unit percent arrives on the stream, beside a REST body that agrees: read, once it has stood.
  await r.polls(3, live(28));
  assert.deepEqual(r.feed(), { soc: 28, reads: 'cores-below', kept: 33, standIn: { pct: 28, atMs: Date.now(), beside: 33, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(30)]);
});

// ─── What the alert says of a ladder that holds a stand-in ──────────────────────────────────────────────────────────

test('★★★ the house panel\'s alarm in each state of the stand-in: reading the Cores, holding their last mean, the Cores above the kept figure, and their last mean above it; no spoken form is longer than v1.220.3\'s', async (t) => {
  assert.equal(ONE_PASS, 345);
  const r = rig(t, { grid: () => ({ backstopping: false }) });
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(66, { panel: 'offline', ...live(19) });
  // 1. READING the Cores, below the kept figure. Critical after an hour off-grid.
  let b = r.blind()!;
  assert.equal(b.severity, 'critical');
  assert.equal(r.feed()?.reads, 'cores-below');
  assert.equal(b.detail, HOUSE(b, 'The SoC alarm ladder is reading the mean of the pool\'s Cores (19%), which is below the panel\'s last pool figure (80%, not live).'));
  assert.equal(b.spokenDetail, `${unread(b.detail)}. The SoC alarm ladder reads the mean of the pool's Cores, 19%.`);
  const lengths = [spoken(b).length];
  assert.ok(spoken(b).length < spoken(before(b, 80)).length);

  // The streams fall silent. A Core counts for five minutes after its last message, so the mean is read that long.
  await r.polls(4, { streams: stream('silent') });
  assert.equal(r.feed()?.reads, 'cores-below');
  // One minute after the last complete reading the ladder holds it; a stand-in ninety seconds old or less is "read".
  await r.poll();
  assert.deepEqual([r.feed()?.reads, Date.now() - r.feed()!.standIn!.atMs], ['held-below', 60_000]);
  assert.equal(r.blind()!.detail, HOUSE(r.blind()!, 'The SoC alarm ladder is reading the mean of the pool\'s Cores (19%), which is below the panel\'s last pool figure (80%, not live).'));
  // 2. HOLDING it: two minutes old. The alarm says in so many words that the ladder is not following the pool.
  await r.poll();
  b = r.blind()!;
  assert.deepEqual([r.feed()?.reads, heldAgo(r)], ['held-below', '2 min']);
  assert.equal(b.detail, HOUSE(b, 'The SoC alarm ladder is holding the last mean it read of the pool\'s Cores (19%, 2 min ago), which is below the panel\'s last pool figure (80%, not live): it is not following the pool. The pool\'s Cores listed online read a mean of 19%.'));
  assert.equal(b.spokenDetail, `${unread(b.detail)}. The SoC alarm ladder is not following the pool: it holds an old Core mean, 19%.`);
  assert.equal(fact(r), '19% (the last mean of the pool\'s Cores, read 2 min ago; the panel\'s last figure is 80%, not live)');
  lengths.push(spoken(b).length);
  assert.equal(spoken(b).length, spoken(before(b, 80)).length, 'as long as v1.220.3\'s sentence of the same alarm, to the character');
  // The Cores' REST bodies go on arriving, and the pool goes on falling: the alarm says what they read beside what the
  // ladder holds. (Without that sentence the 9 % stood nowhere in it, where v1.220.3 printed it beside every figure.)
  await r.polls(20, { cores: core(9) });
  assert.match(r.blind()!.detail, / \(19%, 22 min ago\), which is below the panel's last pool figure \(80%, not live\): it is not following the pool\. The pool's Cores listed online read a mean of 9%\. /);
  assert.deepEqual(r.said(), [say(20)], 'held, the ladder says nothing more: the alert is what tells it');
  await r.poll({ cores: core('offline') });
  assert.match(r.blind()!.detail, / \(19%, 23 min ago\), .*: it is not following the pool\. It has no mean of the pool's Cores to read now\. /);

  // The streams are heard again, at 85 %: the pool has been recharged. UP is read at once, on the first complete
  // reading, with no ninety seconds to wait: forty seconds into the minute, at the third Core's SECOND message (a first
  // percent so far from what its Core showed is not a reading before something bears it out: coreStream.ts).
  await r.poll({ cores: core(9) });
  await r.poll(live(85));
  assert.deepEqual(r.feed(), { soc: 80, reads: 'kept', kept: 80, standIn: { pct: 85, atMs: Date.now() - 20_000, beside: 80, of: PANEL }, restored: false });
  await r.polls(2);
  // 3. The Cores read ABOVE the kept figure: the ladder takes the lower of the two, the kept figure, and says so.
  b = r.blind()!;
  assert.deepEqual(r.feed(), { soc: 80, reads: 'kept', kept: 80, standIn: { pct: 85, atMs: Date.now(), beside: 80, of: PANEL }, restored: false });
  assert.equal(b.detail, HOUSE(b, 'The SoC alarm ladder is reading the panel\'s last pool figure (80%), which is not live; the pool\'s Cores read a mean of 85%, and the ladder takes the lower of the two.'));
  assert.equal(b.spokenDetail, `${unread(b.detail)}. The SoC alarm ladder reads the panel's last figure, 80%; Cores at 85%.`);
  assert.equal(fact(r), '80% (the panel\'s last figure, not live; the pool\'s Cores read 85%)');
  lengths.push(spoken(b).length);
  assert.ok(spoken(b).length <= spoken(before(b, 80)).length);

  // 4. Silent again, their last mean above the kept figure: the ladder reads the kept figure alone, and the alarm is
  // v1.220.3's, word for word. What it holds above that figure is no part of what it reads.
  await r.polls(6, { cores: core(84), streams: stream('silent') });
  b = r.blind()!;
  assert.deepEqual([r.feed()?.reads, r.feed()?.soc, r.feed()?.standIn?.pct, heldAgo(r)], ['kept', 80, 85, '2 min']);
  assert.equal(b.detail, HOUSE(b, 'The SoC alarm ladder is reading the panel\'s last pool figure (80%), which is not live, so it is not following the pool. The pool\'s Cores listed online read a mean of 84%.'));
  assert.equal(b.spokenDetail, `${unread(b.detail)}. ${SAID_BEFORE(80)}`, 'v1.220.3\'s spoken form: a ladder on a kept figure is not following the pool');
  assert.equal(fact(r), '80% (the panel\'s last figure, not live)');
  lengths.push(spoken(b).length);
  for (const n of lengths) assert.ok(n <= ONE_PASS, `${n} characters`);
});

test('★★★ no announcement of the house panel\'s critical is longer with a stand-in than v1.220.3\'s longest (341 characters): 340 at the most', async (t) => {
  const at = async (kept: number, cores: number) => {
    const r = rig(t, { grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: kept, ...live(kept) });
    await r.polls(80, { panel: 'offline', ...live(cores) });
    const reading = r.blind()!;
    assert.equal(reading.severity, 'critical');
    assert.match(unread(reading.detail), /for 8\d min$/, 'the longest form of the age: two digits of minutes');
    await r.polls(7, { streams: stream('silent') });
    return { reading, holding: r.blind()! };
  };
  // The Cores below the kept figure, at the longest percents: 99 % beside 100 %.
  const below = await at(100, 99);
  assert.match(below.reading.spokenDetail!, /The SoC alarm ladder reads the mean of the pool's Cores, 99%\.$/);
  assert.match(below.holding.spokenDetail!, /it holds an old Core mean, 99%\.$/);
  // The Cores above it: 99 % beside 98 %.
  const above = await at(98, 99);
  assert.match(above.reading.spokenDetail!, /reads the panel's last figure, 98%; Cores at 99%\.$/);
  assert.match(above.holding.spokenDetail!, /it holds an older reading, 98%\.$/, 'v1.220.3\'s sentence');
  const made = [below.reading, below.holding, above.reading, above.holding].map((a) => spoken(a).length);
  assert.deepEqual(made, [322, 340, 338, 340]);
  for (const n of made) assert.ok(n <= ONE_PASS);
  // With the Cores' mean printing "100%" and the age in minutes, where the voice had read the lead alone until v1.222.0.
  const full = await at(100, 100);
  assert.match(full.reading.spokenDetail!, /reads the panel's last figure, 100%; Cores at 100%\.$/);
  assert.match(full.holding.spokenDetail!, /it holds an older reading, 100%\.$/);
  assert.deepEqual([spoken(full.reading).length, spoken(full.holding).length], [340, 341]);
  assert.match(full.reading.detail, /is reading the panel's last pool figure \(100%\), which is not live; the pool's Cores read a mean of 100%, and the ladder takes the lower of the two\./);
});

test('★★★ another panel\'s alarm says the same of ITS ladder and ITS Cores, and its critical fits one spoken pass', async (t) => {
  const r = rig(t, { garage: true, grid: () => ({ backstopping: false }) });
  const garage = (pct: number) => ({ cores: { [CORE9]: pct }, streams: { [CORE9]: pct } });
  await r.polls(6, { panel: 60, garage: 45, cores: { ...core(60), [CORE9]: 45 }, streams: { [CORE9]: 45 } });
  await r.polls(72, { garage: 'offline', ...garage(38) });
  assert.deepEqual(r.said(), [say(40, 'Garage Panel')], 'its ladder followed its own Core, under its own name');
  assert.deepEqual(r.feed(PANEL), { soc: 60, reads: 'panel', kept: 60, readAtMs: r.device(PANEL).poolRead!.atMs, standIn: null, restored: false }, 'the house panel\'s ladder is not moved by it');
  let b = r.blind(GARAGE)!;
  assert.equal(b.severity, 'critical');
  assert.equal(b.detail, OTHER(b, 'Its SoC alarm ladder is reading the mean of its Cores (38%), which is below the panel\'s last pool figure (45%, not live).'));
  assert.equal(b.spokenDetail, `${unread(b.detail)}. Its SoC alarm ladder reads the mean of its Cores, 38%.`);
  assert.equal(fact(r, GARAGE), '38% (the mean of its Cores; the panel\'s last figure is 45%, not live)');
  assert.ok(spoken(b).length < spoken(before(b, 45, 'Its')).length);
  assert.equal(r.blind(), undefined, 'the house panel reports: no alarm of its own');

  await r.polls(6, { streams: { [CORE9]: 'silent' } });
  b = r.blind(GARAGE)!;
  assert.equal(b.detail, OTHER(b, 'Its SoC alarm ladder is holding the last mean it read of its Cores (38%, 2 min ago), which is below the panel\'s last pool figure (45%, not live): it is not following the pool. Its Cores listed online read a mean of 38%.'));
  assert.equal(b.spokenDetail, 'Its pool has been unreadable for 78 min. Its SoC alarm ladder is not following the pool: it holds an old Core mean, 38%.', 'its title names the panel twice: the shorter wording');
  assert.ok(spoken(b).length <= ONE_PASS);
  await r.poll({ cores: { [CORE9]: 9 } });
  assert.match(r.blind(GARAGE)!.detail, /it is not following the pool\. Its Cores listed online read a mean of 9%\. /);
  await r.poll({ cores: { [CORE9]: 'offline' } });
  assert.match(r.blind(GARAGE)!.detail, /it is not following the pool\. It has no mean of its Cores to read now\. /);

  await r.poll(garage(52));
  b = r.blind(GARAGE)!;
  assert.equal(b.detail, OTHER(b, 'Its SoC alarm ladder is reading the panel\'s last pool figure (45%), which is not live; its Cores read a mean of 52%, and the ladder takes the lower of the two.'));
  assert.equal(b.spokenDetail, `Its pool has been unreadable for ${/for (\d+ min)/.exec(b.detail)![1]}. Its SoC alarm ladder reads the panel's last figure, 45%; Cores at 52%.`);
  assert.ok(spoken(b).length <= ONE_PASS);

  await r.polls(6, { cores: { [CORE9]: 51 }, streams: { [CORE9]: 'silent' } });
  b = r.blind(GARAGE)!;
  assert.deepEqual([r.feed(GARAGE)?.reads, r.feed(GARAGE)?.standIn?.pct], ['kept', 52]);
  assert.equal(b.detail, OTHER(b, 'Its SoC alarm ladder is reading the panel\'s last pool figure (45%), which is not live, so it is not following the pool. Its Cores listed online read a mean of 51%.'));
  assert.equal(b.spokenDetail, `Its pool has been unreadable for ${/for (\d+ (?:min|h))/.exec(b.detail)![1]}. ${SAID_BEFORE(45, 'Its')}`);
  assert.equal(fact(r, GARAGE), '45% (the panel\'s last figure, not live)');
});

test('★★★ on a plant with two panels the house ladder follows the HOUSE pool\'s own Cores while its panel is dark; the other panel\'s Core is no part of its mean', async (t) => {
  const r = rig(t, { garage: true });
  const plant = (house: number) => ({ cores: { ...core(house), [CORE9]: 45 }, streams: { ...stream(house), [CORE9]: 45 } });
  await r.polls(6, { panel: 80, garage: 45, ...plant(80) });
  await r.polls(16, { panel: 'offline', ...plant(39) });
  // The mean of the house pool's three Cores: 39 %. With the other panel's Core in it, 40.5 %.
  assert.deepEqual(r.feed(PANEL), { soc: 39, reads: 'cores-below', kept: 80, standIn: { pct: 39, atMs: Date.now(), beside: 80, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(40)]);
  assert.deepEqual(r.feed(GARAGE), { soc: 45, reads: 'panel', kept: 45, readAtMs: r.device(GARAGE).poolRead!.atMs, standIn: null, restored: false });
  assert.match(r.blind()!.detail, /The SoC alarm ladder is reading the mean of the pool's Cores \(39%\), which is below the panel's last pool figure \(80%, not live\)\./);
  assert.equal(r.blind(GARAGE), undefined);
});

test('★★★ another panel\'s ladder on its own Cores takes every rule of the house ladder\'s: no plausibility refusal, one line at the highest priority crossed, the critical at its own grid drop, the switched-off priority', async (t) => {
  let grid = { backstopping: true, importLive: true };
  const r = rig(t, { garage: true, grid: (sn) => (sn === GARAGE ? grid : { backstopping: false }) });
  const garage = (pct: number) => ({ cores: { [CORE9]: pct }, streams: { [CORE9]: pct } });
  await r.polls(6, { panel: 60, garage: 80, cores: { ...core(60), [CORE9]: 80 }, streams: { [CORE9]: 80 } });
  await r.polls(12, { garage: 'offline', ...garage(9) });
  // 80 → 9 in one reading, on the grid: read (a stand-in is not refused as an implausible drop), as a medium alarm at
  // 10 %, whose critical is on record.
  assert.deepEqual(r.announced.map((a) => [a.priority, a.message]), [['medium', medium(10, 'Garage Panel')]]);
  assert.deepEqual((r.file(GARAGE) as any).downgraded, [10]);
  grid = { backstopping: false, importLive: false };
  await r.poll();
  assert.deepEqual(r.said().slice(1), [say(10, 'Garage Panel')]);
  assert.deepEqual((r.file(GARAGE) as any).downgraded, [], 'off its file at once');
  assert.equal(r.feed(PANEL)?.reads, 'panel');

  // With the low priority switched off in Alert Settings: the same line, where the deepest rung alone (the 10 %
  // advisory, low) was nothing at all.
  const q = rig(t, { garage: true, grid: (sn) => (sn === GARAGE ? { backstopping: true, importLive: true } : { backstopping: false }), isPriorityEnabled: (p) => p !== 'low' });
  await q.polls(6, { panel: 60, garage: 80, cores: { ...core(60), [CORE9]: 80 }, streams: { [CORE9]: 80 } });
  await q.polls(12, { garage: 'offline', ...garage(9) });
  assert.deepEqual(q.said(), [medium(10, 'Garage Panel')]);
});

test('★★★ the alert takes the ladder\'s own account only where it is an account of the figure the alert prints: one tick behind the snapshot, or with none, v1.220.3\'s sentence stands', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(16, { panel: 'offline', ...live(19) });
  const feed = r.feed()!;
  assert.equal(feed.reads, 'cores-below');
  const earlier = (b: Blind) => HOUSE(b, 'The SoC alarm ladder is reading the panel\'s last pool figure (80%), which is not live, so it is not following the pool. The pool\'s Cores listed online read a mean of 19%.');
  // The ladder was last fed beside another figure (the snapshot has moved since its tick).
  const behind = r.blind(undefined, () => ({ ...feed, kept: 79 }))!;
  assert.equal(behind.detail, earlier(behind));
  assert.equal(behind.spokenDetail, `${unread(behind.detail)}. ${SAID_BEFORE(80)}`);
  // It has not been fed in this process, or the monitor was given no account.
  const none = r.blind(undefined, () => null)!;
  assert.equal(none.detail, earlier(none));
  // It holds no stand-in beside the figure.
  const noStandIn = r.blind(undefined, () => ({ ...feed, soc: 80, reads: 'kept' as const, standIn: null }))!;
  assert.equal(noStandIn.detail, earlier(noStandIn));
  assert.equal(noStandIn.facts?.find((f) => f.label === 'Alarm ladder reads')?.value, '80% (the panel\'s last figure, not live)');
  // Control: its own account.
  assert.match(r.blind()!.detail, /is reading the mean of the pool's Cores \(19%\)/);
  // "Reading" is a stand-in read within ninety seconds, a poll and a half; one millisecond older, it is held.
  const aged = (ms: number) => r.blind(undefined, () => ({ ...feed, standIn: { ...feed.standIn!, atMs: Date.now() - ms } }))!;
  assert.match(aged(90_000).detail, /is reading the mean of the pool's Cores \(19%\), which is below/);
  assert.match(aged(90_001).detail, /is holding the last mean it read of the pool's Cores \(19%, 2 min ago\), which is below/);
  assert.match(aged(90_001).spokenDetail!, /is not following the pool: it holds an old Core mean, 19%\.$/);
  // A stamp AHEAD of the host clock (the clock was set back since the ladder read it): no age can be read off it, and
  // it is no reading of now. Counted as age 0 it read "is reading the mean" for as long as the clock stayed behind it,
  // with every Core silent. The ladder is holding it, and the words give no age.
  for (const ahead of [1, 60_000, 3 * 3_600_000]) {
    const f = aged(-ahead);
    assert.equal(f.detail, HOUSE(f, 'The SoC alarm ladder is holding the last mean it read of the pool\'s Cores (19%), which is below the panel\'s last pool figure (80%, not live): it is not following the pool. The pool\'s Cores listed online read a mean of 19%.'), `${ahead} ms ahead`);
    assert.equal(f.spokenDetail, `${unread(f.detail)}. The SoC alarm ladder is not following the pool: it holds an old Core mean, 19%.`);
    assert.equal(f.facts?.find((x) => x.label === 'Alarm ladder reads')?.value, '19% (the last mean of the pool\'s Cores; the panel\'s last figure is 80%, not live)');
  }
  // A last mean ABOVE the kept figure is said only while it is read. Older, or stamped ahead of the clock, it is no part
  // of what the ladder reads: v1.220.3's alarm, word for word.
  const above = (ms: number) => r.blind(undefined, () => ({ ...feed, soc: 80, reads: 'kept' as const, standIn: { pct: 85, atMs: Date.now() - ms, beside: 80, of: PANEL } }))!;
  assert.equal(above(0).detail, HOUSE(above(0), 'The SoC alarm ladder is reading the panel\'s last pool figure (80%), which is not live; the pool\'s Cores read a mean of 85%, and the ladder takes the lower of the two.'));
  assert.match(above(90_000).detail, /the pool's Cores read a mean of 85%, and the ladder takes the lower of the two\./);
  for (const ms of [90_001, 5 * 60_000, -1, -3 * 3_600_000]) {
    const a = above(ms);
    assert.equal(a.detail, earlier(a), `${ms} ms old`);
    assert.equal(a.spokenDetail, `${unread(a.detail)}. ${SAID_BEFORE(80)}`);
    assert.equal(a.facts?.find((x) => x.label === 'Alarm ladder reads')?.value, '80% (the panel\'s last figure, not live)');
  }
  // A held mean that IS the kept figure is not below it either.
  const level = r.blind(undefined, () => ({ ...feed, soc: 80, reads: 'kept' as const, standIn: { pct: 80, atMs: Date.now() - 5 * 60_000, beside: 80, of: PANEL } }))!;
  assert.equal(level.detail, earlier(level));
  // Two figures that print as one whole percent and differ are written to a tenth ("80%, which is below 80%" says
  // nothing); the voice keeps whole percents.
  const close = r.blind(undefined, () => ({ ...feed, soc: 79.6, standIn: { pct: 79.6, atMs: Date.now(), beside: 80, of: PANEL } }))!;
  assert.match(close.detail, /is reading the mean of the pool's Cores \(79\.6%\), which is below the panel's last pool figure \(80\.0%, not live\)\./);
  assert.match(close.spokenDetail!, /The SoC alarm ladder reads the mean of the pool's Cores, 80%\.$/);
  assert.equal(close.facts?.find((f) => f.label === 'Alarm ladder reads')?.value, '79.6% (the mean of the pool\'s Cores; the panel\'s last figure is 80.0%, not live)');
});

/** The ladders' lines about what they read: without the two lines of the boot gate, which every start writes. */
const lines = (r: Rig) => r.logs.filter((l) => l.startsWith('soc-ladder:') && !/withholding the SoC ladders|the first poll settled/.test(l));

test('★★ the add-on log says where a ladder\'s reading beside a kept figure changes, one line a state; with no Core heard on its own stream it says nothing new', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(9, { panel: 'offline', ...live(49) });
  assert.deepEqual(lines(r), [], 'the panel\'s figure is read alone for ten minutes: nothing to say');
  await r.poll();
  const READS = 'soc-ladder: House Panel: its pool figure (80.0%) was read 10 min ago or longer, or before the add-on started, or before the older bodies the cloud serves — its SoC ladder reads the mean of its Cores (49.0%), which is lower';
  assert.deepEqual(lines(r), [READS]);
  // A fall of the Cores is the ladder's business (it speaks the rung), not a change of what it reads: no line.
  await r.polls(3, live(39));
  assert.deepEqual(r.said(), [say(50), say(40)]);
  assert.deepEqual(lines(r), [READS]);
  // The Cores' streams go silent: the ladder holds. One line when what it holds has gone ten minutes unread, none
  // before (a stream that comes and goes would write a line a minute).
  await r.polls(4, { cores: core(39), streams: stream('silent') });
  assert.equal(r.feed()?.reads, 'cores-below', 'a stream silent for five minutes or less still counts');
  await r.poll();
  assert.equal(r.feed()?.reads, 'held-below');
  await r.polls(8);
  assert.deepEqual(lines(r), [READS], 'held for nine minutes: no line yet');
  await r.poll();
  const HOLDS = 'soc-ladder: House Panel: no newer mean of its Cores has stood for 90 s — its SoC ladder still holds the one read 10 min ago (39.0%), below the panel\'s last figure (80.0%)';
  assert.deepEqual(lines(r), [READS, HOLDS]);
  await r.polls(3, live(39));
  const AGAIN = 'soc-ladder: House Panel: its SoC ladder reads the mean of its Cores again (39.0%), below the panel\'s last figure (80.0%)';
  assert.deepEqual(lines(r), [READS, HOLDS, AGAIN]);
  // The panel reports.
  await r.polls(2, { panel: 70, ...live(39) });
  assert.deepEqual(lines(r), [READS, HOLDS, AGAIN, 'soc-ladder: House Panel: its SoC ladder reads the panel\'s own figure alone again (70.0%)']);
  assert.deepEqual(r.said(), [say(50), say(40)], 'nothing was spoken a second time on the way: the panel\'s own 70 % crosses no rung');
  // With no Core heard on its own stream (the plant with no Core reporting is this, with no Core at all): no line.
  const c = rig(t);
  await c.polls(6, { panel: 80, cores: core(80), streams: stream('silent') });
  await c.polls(16, { panel: 'offline', cores: core(19) });
  assert.deepEqual(lines(c), []);
});

test('★★ the log after a restart with no Core heard yet: the ladder HOLDS their last mean, one line; the Cores back above the kept figure: the ladder reads that figure', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(12, { panel: 'replay', ...live(39) });
  r.restart();
  r.logs.length = 0;
  await r.polls(20, { panel: 'replay', cores: core('replay'), streams: stream('silent') });
  assert.equal(lines(r).length, 1, lines(r).join('\n'));
  assert.match(lines(r)[0], /^soc-ladder: House Panel: its pool figure \(80\.0%\) was read 10 min ago or longer, or before the add-on started, or before the older bodies the cloud serves — its SoC ladder holds the mean of its Cores read \d+ min ago \(39\.0%\), which is lower$/);
  await r.polls(3, live(85));
  assert.equal(r.feed()?.reads, 'kept');
  assert.equal(lines(r).at(-1), 'soc-ladder: House Panel: the mean of its Cores (85.0%) is not below the panel\'s last figure (80.0%) — its SoC ladder reads that figure');
});

test('★★ the log says what the ladder reads and no more than it knows of why: a host clock set back is no "new body", and a panel back without its pool figure is not one that reports it', async (t) => {
  const OWN = (pct: number): string => `soc-ladder: House Panel: its SoC ladder reads the panel's own figure alone again (${pct}.0%)`;
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(14, { panel: 'offline', ...live(39) });
  assert.equal(lines(r).length, 1);
  r.advance(-20 * MIN);
  await r.poll();
  assert.equal(r.feed()?.reads, 'panel', 'its stamp is "in the future": read alone, as before this version');
  assert.deepEqual(lines(r).slice(1), [OWN(80)]);
  const q = rig(t);
  await q.polls(6, { panel: 60, ...live(60) });
  await q.polls(14, { panel: 'offline', ...live(39) });
  await q.polls(2, { panel: { pool: null }, ...live(39) });
  assert.deepEqual(lines(q).slice(1), ['soc-ladder: House Panel: the panel shows no pool figure now — its SoC ladder reads the mean of its Cores listed online (39.0%)']);
  await q.polls(3, { panel: 39, ...live(39) });
  assert.deepEqual(lines(q).slice(2), [OWN(39)], 'the last line of an outage says that it is over');
});

test('★★ the log says what ANOTHER panel\'s ladder reads too', async (t) => {
  const both = (garage: number): PollStep => ({ cores: { ...core(60), [CORE9]: garage }, streams: { ...stream('silent'), [CORE9]: garage } });
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 60, garage: 80, ...both(80) });
  await r.polls(12, { garage: 'offline', ...both(39) });
  assert.deepEqual(lines(r), ['soc-ladder: Garage Panel: its pool figure (80.0%) was read 10 min ago or longer, or before the add-on started, or before the older bodies the cloud serves — its SoC ladder reads the mean of its Cores (39.0%), which is lower']);
});

// ─── The stand-in is never older than the figure it replaces ────────────────────────────────────────────────────────

test('★★★ the pool percent\'s clock is the arrival of the BODY that carries the percent shown: where the store shows a body\'s own percent only on a repeat of it, the figure is as old as the body', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 60, cores: core(60) });
  assert.deepEqual(poolRead(r), { pct: 60, agoMin: 0 });
  // A new body at 25 %: thirty-five points in one poll. The store holds its last good figure over it (ecoflow/project.ts
  // backupPoolWithGraceHold) and shows 60 %; the cloud then serves that body again and again.
  await r.poll({ panel: 25, cores: core(25) });
  assert.equal(shown(r), 60);
  assert.deepEqual(poolRead(r), { pct: 60, agoMin: 1 }, 'the body\'s own percent is not shown: no stamp');
  await r.polls(9, { panel: 'replay' });
  assert.equal(shown(r), 60);
  // Ten minutes after its last good figure the store's hold runs out, and it shows the body's own 25 %: on a REPEAT.
  // The figure is ten minutes old, the age of the body, and is only kept from this tick on.
  await r.poll();
  assert.equal(shown(r), 25);
  assert.deepEqual(poolRead(r), { pct: 25, agoMin: 10 }, 'stamped with the poll, a body ten minutes old was read alone for ten minutes more');
  assert.deepEqual(r.feed(), { soc: 25, reads: 'kept', kept: 25, standIn: null, restored: false });

  // Control: NEW bodies at 25 % through the same ten minutes. When the hold runs out the body shown is this poll's.
  const n = rig(t);
  await n.polls(6, { panel: 60, cores: core(60) });
  await n.polls(11, { panel: 25, cores: core(25) });
  assert.equal(shown(n), 25);
  assert.deepEqual(poolRead(n), { pct: 25, agoMin: 0 });
  assert.equal(n.feed()?.reads, 'panel');
});

test('★★★ a stand-in the ladder holds is dropped where it is OLDER than the body that brought the figure now shown; one read after that body is kept', async (t) => {
  // The panel's body served again from minute 5; its Cores at 20 %, on their streams. Then the streams fall silent.
  const older = rig(t);
  await older.polls(6, { panel: 60, ...live(60) });
  await older.polls(10, { panel: 'replay', ...live(20) });
  assert.deepEqual(older.said(), [say(20)]);
  await older.polls(8, { streams: stream('silent') });
  const heldAt = older.feed()!.standIn!.atMs;
  assert.deepEqual([older.feed()?.reads, Date.now() - heldAt], ['held-below', 4 * MIN]);
  // A new body at 25 %, which the store holds its 60 % over, and which the cloud serves again for ten minutes.
  await older.poll({ panel: 25 });
  const arrivedAt = Date.now();
  assert.ok(heldAt < arrivedAt);
  await older.polls(9, { panel: 'replay' });
  assert.deepEqual(older.feed(), { soc: 20, reads: 'held-below', kept: 60, standIn: { pct: 20, atMs: heldAt, beside: 60, of: PANEL }, restored: false });
  // The store shows the body's 25 %. What the ladder holds was read before that body arrived: the body is the newer
  // reading of the pool, and the stand-in is dropped. Kept, the ladder read 20 % for a pool its panel had since put at 25.
  await older.poll();
  assert.equal(shown(older), 25);
  assert.equal((older.device(PANEL) as any).poolRead.atMs, arrivedAt);
  assert.deepEqual(older.feed(), { soc: 25, reads: 'kept', kept: 25, standIn: null, restored: false });

  // The same with the streams heard throughout: the stand-in is of this very tick, newer than the body, and is kept.
  const newer = rig(t);
  await newer.polls(6, { panel: 60, ...live(60) });
  await newer.polls(14, { panel: 'replay', ...live(20) });
  await newer.poll({ panel: 25 });
  await newer.polls(10, { panel: 'replay' });
  assert.equal(shown(newer), 25);
  assert.deepEqual(newer.feed(), { soc: 20, reads: 'cores-below', kept: 25, standIn: { pct: 20, atMs: Date.now(), beside: 25, of: PANEL }, restored: false });
});

test('★★★ a new body from the panel ends the stand-in: its own figure is read alone again, and what the ladder held is not taken up when that figure is kept in its turn', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(12, { panel: 'offline', ...live(39) });
  assert.deepEqual(r.said(), [say(50), say(40)].slice(1), 'one reading from 80 to 39 speaks its deepest rung');
  await r.polls(8, { streams: stream('silent') });
  assert.equal(r.feed()?.reads, 'held-below');
  assert.equal((r.file() as any).standIn.pct, 39);
  // The panel reports again: 41 %.
  await r.poll({ panel: 41 });
  assert.equal(shown(r), 41);
  assert.deepEqual(r.feed(), { soc: 41, reads: 'panel', kept: 41, readAtMs: r.device(PANEL).poolRead!.atMs, standIn: null, restored: false });
  // And it is off the state file on this very tick, by the ladder's own save (the engine writes at a crossing, a
  // re-arm and every five minutes, and this reading is none of them: its last save was a minute ago). Left on file,
  // a restart now would take the 39 % up again beside a figure the panel has read since.
  assert.equal((r.file() as any).standIn, undefined);
  assert.equal(r.baseline().agoMin, 1);
  // Dark again. Ten minutes on, its figure is kept: read alone, since no Core is heard. The 39 % of before is gone.
  await r.polls(9, { panel: 'offline' });
  assert.deepEqual(r.said(), [say(40)]);
  await r.polls(3);
  assert.deepEqual(r.feed(), { soc: 41, reads: 'kept', kept: 41, standIn: null, restored: false });
  // The panel's own 41 % crosses the 50 % rung, which the Cores had crossed before: the version before said so ten minutes
  // after the body (39 points in one reading are first refused as implausible), and this one says it at that same tick.
  assert.deepEqual(r.said(), [say(40), say(50)]);
});

// ─── What a kept percent owed before this version, it still owes ────────────────────────────────────────────────────

test('★★★ a drop the engine REFUSES as implausible is still spoken once its ten minutes run out, with a restart while it is being refused too: once, and no later', async (t) => {
  // The panel dark for twelve minutes at 60 %, which the ladder is fed on every tick, then one body at 25 %, served again
  // from there on. (Within ten minutes of a body the STORE holds its 60 % over such a drop, and the engine is never shown
  // it: written so, this test passed with the engine's guard switched off.)
  const waited: number[] = [];
  for (const restartAfter of [null, 4]) {
    const what = restartAfter == null ? 'no restart' : 'a restart while the drop is being refused';
    const r = rig(t);
    await r.polls(6, { panel: 60, cores: core(60) });
    await r.polls(12, { panel: 'offline' });
    const lastAt = r.minute();
    await r.poll({ panel: 25, cores: core(25) });
    assert.equal(shown(r), 25);
    let minutes = r.minute() - lastAt;
    while (r.said().length === 0 && minutes < 30) {
      assert.equal(r.baseline().soc, 60, `${what}: refused, and no baseline`);
      if (minutes === restartAfter) r.restart();
      await r.poll({ panel: 'replay' });
      minutes = r.minute() - lastAt;
    }
    // 60 → 25 crosses 50, 40 and 30 %: the deepest is announced, once the engine takes the reading.
    assert.deepEqual(r.said(), [say(30)], what);
    assert.equal(r.baseline().soc, 25);
    waited.push(minutes);
    await r.polls(15);
    assert.equal(r.said().length, 1, `${what}: once`);
  }
  // Ten minutes after the last figure it took, the engine takes the next one. (The list of devices is a tick of its own at
  // the head of a poll: the ladder is fed the 60 % once more in the minute of the body.) A restart reads that figure back
  // from the file, where it is up to five minutes older than in memory: three here.
  assert.deepEqual(waited, [12, 9]);
});

test('★★★ the critical owed at a grid drop: for a rung spoken as an advisory on the Cores\' mean, and, as before, for one spoken on the panel\'s own figure now kept', async (t) => {
  // On the grid, the panel dark at 30 %, its Cores falling to 9 %.
  let grid = { backstopping: true, importLive: true };
  const r = rig(t, { grid: () => grid });
  await r.polls(6, { panel: 30, ...live(30) });
  await r.polls(12, { panel: 'offline', ...live(9) });
  // One reading through 20, 15 and 10 %: one medium alarm at 10 %, whose critical is on record.
  assert.deepEqual(r.said(), [medium(10)]);
  assert.deepEqual([...r.records()], [[10, 'critical']]);
  assert.deepEqual((r.file() as any).downgraded, [10], 'and on file, for a restart');
  grid = { backstopping: false, importLive: false };
  await r.poll();
  assert.deepEqual(r.said(), [medium(10), say(10)]);
  assert.equal(r.records().size, 0);
  assert.deepEqual((r.file() as any).downgraded, [], 'and off the file at once: read back at a restart it was spoken a second time');
  await r.polls(3);
  assert.equal(r.said().length, 2, 'once');

  // As before this version: the advisory spoken on the panel's own figure, the panel dark since, no Core heard.
  let grid2 = { backstopping: true, importLive: false };
  const k = rig(t, { grid: () => grid2 });
  await k.polls(6, { panel: 11, cores: core(11) });
  await k.polls(2, { panel: 9, cores: core(9) });
  assert.deepEqual(k.said(), [socAlarmAdvisory(10)]);
  await k.polls(15, { panel: 'offline' });
  assert.deepEqual(k.feed(), { soc: 9, reads: 'kept', kept: 9, standIn: null, restored: false });
  grid2 = { backstopping: false, importLive: false };
  await k.poll();
  assert.deepEqual(k.said(), [socAlarmAdvisory(10), say(10)]);
});

// ─── Which Cores, and how they are weighed ──────────────────────────────────────────────────────────────────────────

test('★★★ the mean is weighted by each Core\'s capacity as the panel\'s own body gives it: a five-battery Core at 20 % beside two one-battery Cores at 50 % is a pool at 29 %, not at 40 %', async (t) => {
  const mix = { cores: { [CORE1]: 20, [CORE2]: 50, [CORE3]: 50 }, streams: { [CORE1]: 20, [CORE2]: 50, [CORE3]: 50 } };
  const weighted = rig(t, { slotWh: { [CORE1]: 30_720, [CORE2]: 6_144, [CORE3]: 6_144 } });
  await weighted.polls(6, { panel: 80, ...mix });
  await weighted.polls(12, { panel: 'offline' });
  // (20 × 30,720 + 50 × 6,144 + 50 × 6,144) / 43,008 = 28.6 %.
  assert.deepEqual(weighted.feed(), { soc: 29, reads: 'cores-below', kept: 80, standIn: { pct: 29, atMs: Date.now(), beside: 80, of: PANEL }, restored: false });
  assert.deepEqual(weighted.said(), [say(30)]);
  // Three slots of one capacity: every Core counts the same.
  const level = rig(t);
  await level.polls(6, { panel: 80, ...mix });
  await level.polls(12, { panel: 'offline' });
  assert.equal(level.feed()?.soc, 40);
  assert.deepEqual(level.said(), [say(40)]);
});

test('★★★ where the panel\'s percent is of ANOTHER set of Cores than its roster, the ladder reads the kept figure alone: a pool that counts two of its three connected Cores, or a last body that gives a slot no capacity', async (t) => {
  // 14 November 2026: the pool\'s capacity fell by one slot\'s for 44 hours, with all three listed connected and no error
  // code; the panel\'s percent was then the mean of two. The third Core at 10 %, the two at 70: the panel says 70.
  const two = { cores: { [CORE1]: 70, [CORE2]: 70, [CORE3]: 10 }, streams: { [CORE1]: 70, [CORE2]: 70, [CORE3]: 10 } };
  const out = rig(t);
  await out.polls(6, { panel: { pool: 70, poolWh: 2 * CORE_WH }, ...two });
  await out.polls(30, { panel: 'offline' });
  assert.deepEqual(out.feed(), { soc: 70, reads: 'kept', kept: 70, standIn: null, restored: false });
  assert.deepEqual(out.said(), [], 'averaged in, the third Core made a pool of 50 %, and the 50 % rung was spoken for one that stood at 70');
  assert.match(out.blind()!.detail, /is reading the panel's last pool figure \(70%\), which is not live, so it is not following the pool\. The pool's Cores listed online read a mean of 50%\./, 'the alarm is v1.220.3\'s');

  // The last body before the outage gives one slot no capacity: nothing says how that Core counts.
  const mix = { cores: { [CORE1]: 20, [CORE2]: 50, [CORE3]: 50 }, streams: { [CORE1]: 20, [CORE2]: 50, [CORE3]: 50 } };
  const bare = rig(t);
  await bare.polls(5, { panel: 80, ...mix });
  await bare.poll({ panel: { pool: 80, slotWh: { [CORE3]: null } } });
  await bare.polls(30, { panel: 'offline' });
  assert.deepEqual(bare.feed(), { soc: 80, reads: 'kept', kept: 80, standIn: null, restored: false });
  assert.deepEqual(bare.said(), []);

  // The same of another panel's pool: two Cores\' worth of percent, and its ladder reads what its panel last said.
  const g = rig(t, { garage: true });
  const plant = { cores: { ...core(60), [CORE9]: 20 }, streams: { ...stream(60), [CORE9]: 20 } };
  await g.polls(6, { panel: 60, garage: { pool: 70, poolWh: 2 * CORE_WH }, ...plant });
  await g.polls(30, { garage: 'offline' });
  assert.deepEqual(g.feed(GARAGE), { soc: 70, reads: 'kept', kept: 70, standIn: null, restored: false });
  assert.deepEqual(g.said(), []);
});

test('★★★ a last body that does not say which slots are connected: the pool\'s Cores are the ones the panel listed before it, and the ladder follows them', async (t) => {
  const r = rig(t);
  await r.polls(4, { panel: 80, ...live(80) });
  await r.polls(2, { panel: { pool: 80, connect: null } });
  assert.deepEqual((r.device(PANEL) as any).projection.sources.map((s: any) => s.isConnected), [false, false, false], 'no slot reads as connected');
  await r.polls(12, { panel: 'offline', ...live(39) });
  assert.deepEqual(r.feed(), { soc: 39, reads: 'cores-below', kept: 80, standIn: { pct: 39, atMs: Date.now(), beside: 80, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(40)]);
});

test('★★★ a Core moved here from another panel, and hours later BOTH panels dark at once: the other\'s last body says that it has none, and this pool\'s ladder follows its Cores', async (t) => {
  const r = rig(t, { garage: true });
  const at = (soc: number): PollStep => ({ cores: core(soc), streams: stream(soc) });
  await r.polls(3, { panel: { pool: 60, slots: [CORE1, CORE2] }, garage: { pool: 60, slots: [CORE3] }, ...at(60) });
  // Core 3 changes panels. From here on the garage panel's body names it and says that it is not connected.
  await r.polls(8, { panel: 60, garage: { pool: 60, slots: [CORE3], connect: 0 }, ...at(60) });
  assert.deepEqual((r.device(GARAGE) as any).lastRoster, [CORE3], 'what that panel listed last is remembered');
  await r.polls(10, { panel: 'offline', garage: 'offline', ...at(60) });
  for (let soc = 59; soc >= 38; soc--) await r.polls(2, { panel: 'offline', garage: 'offline', ...at(soc) });
  assert.deepEqual(r.feed(), { soc: 38, reads: 'cores-below', kept: 60, standIn: { pct: 38, atMs: Date.now(), beside: 60, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(50), say(40)], 'read from the roster it remembers, that Core was the garage panel\'s, and no Core of this pool was read for the whole outage');
});

test('★★★ the panel comes back with a pool of 0 %: refused as it is with the panel reporting throughout, by a ladder that followed the Cores down as by one that did not', async (t) => {
  // A panel that has just reconnected can send one body of zeros. The engine refuses a drop of more than 25 points from
  // a baseline of 30 % or more. With the Cores\' readings for a baseline (24 %, under the 30) nothing was refused, and a
  // critical "Backup pool at 2 percent" was spoken for a pool at 24.
  const last: number[] = [];
  // The second plant's streams send pack power and no percent: the same ticks, and nothing to read the Cores by.
  for (const [what, streams] of [['the Cores read', (pct: number) => live(pct)], ['no Core\'s percent on its stream', (pct: number) => ({ cores: core(pct), streams: stream('pack') })]] as const) {
    const r = rig(t);
    await r.polls(6, { panel: 80, ...streams(80) });
    await r.polls(12, { panel: 'offline', ...streams(24) });
    const followed = what === 'the Cores read';
    assert.deepEqual(r.said(), followed ? [say(30)] : [], what);
    assert.equal(r.feed()?.soc, followed ? 24 : 80);
    // Eleven minutes and more after the panel\'s last body, so the store holds nothing over the zeros (its own hold
    // is ten minutes): they are the figure the ladder is shown.
    await r.poll({ panel: 0 });
    assert.equal(shown(r), 0, what);
    assert.deepEqual(r.said(), followed ? [say(30)] : [], `${what}: refused`);
    await r.polls(2, { panel: 24 });
    assert.equal(shown(r), 24);
    assert.deepEqual(r.said(), followed ? [say(30)] : [], `${what}: two bodies bear out nothing`);
    await r.poll({ panel: 24 });
    assert.deepEqual(r.said(), followed ? [say(30), say(30)] : [say(30)], `${what}: the third`);
    // The panel's own 24 %: 56 points under the figure it last gave. Refused in its turn until something bears it out: the
    // third body in a row that says so (v1.225.0), and not the ten minutes of the guard's baseline (every release before).
    await r.polls(12, { panel: 24 });
    // What the panel's own figure crosses is spoken when it crosses it, spoken before on the Cores' word or not: at the
    // same minute in both.
    assert.deepEqual(r.said(), followed ? [say(30), say(30)] : [say(30)], what);
    last.push(r.announced[r.announced.length - 1].atMin);
  }
  assert.equal(last[0], last[1]);
});

// ─── Across a restart ───────────────────────────────────────────────────────────────────────────────────────────────

test('★★★ a restart inside the outage: what the ladder held is on file, is used beside the percent it was held beside, and no rung is spoken a second time', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(12, { panel: 'replay', ...live(39) });
  assert.deepEqual(r.said(), [say(40)]);
  const onFile = (r.file() as any).standIn;
  assert.deepEqual([onFile.pct, onFile.beside], [39, 80]);
  r.restart();
  // The new process's first poll: the cloud serves the panel's body of before (not a reading: no stamp, kept at
  // once), and no stream has been heard yet. The ladder is on what it held. Fed the kept 80 % instead, it re-armed
  // 50 and 40 %, and spoke 40 % again ninety seconds later.
  await r.poll({ panel: 'replay', ...live(39) });
  assert.equal(poolRead(r), null);
  assert.deepEqual(r.feed(), { soc: 39, reads: 'held-below', kept: 80, standIn: { pct: 39, atMs: onFile.atMs, beside: 80, of: PANEL }, restored: false });
  await r.polls(3);
  assert.deepEqual(r.feed(), { soc: 39, reads: 'cores-below', kept: 80, standIn: { pct: 39, atMs: Date.now(), beside: 80, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(40)], 'once');
});

test('★★★ a restart with the panel listed OFFLINE (no figure in the new process): the ladder is fed the fallback of before, what it held waits, and is used when the panel\'s figure is shown again', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(14, { panel: 'offline', ...live(39) });
  assert.deepEqual(r.said(), [say(40)]);
  r.restart();
  await r.polls(4, { panel: 'offline', ...live(35) });
  assert.equal(shown(r), undefined, 'no body of an offline panel is asked: the new process has no figure of it');
  assert.equal(r.feed(), null);
  assert.equal((r.file() as any).standIn.pct, 39, 'still on file: the Cores\' mean of now, 35 %, does not stand two points above it');
  // The panel is listed online; the cloud serves its body of before the outage. The Cores cannot be read before it: until
  // a body of the panel says what each slot counts for, nothing says how. The ladder is on what it held, so no rung
  // under the 80 % is armed again; ninety seconds after that body the Cores\' mean of now takes its place.
  await r.poll({ panel: 'replay' });
  assert.equal(shown(r), 80);
  assert.deepEqual([r.feed()?.soc, r.feed()?.reads, r.feed()?.standIn?.pct, r.feed()?.standIn?.beside], [39, 'held-below', 39, 80]);
  await r.polls(2);
  assert.deepEqual(r.feed(), { soc: 35, reads: 'cores-below', kept: 80, standIn: { pct: 35, atMs: Date.now(), beside: 80, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(40)], 'once');
});

test('★★★ a restart with the panel offline and its Cores unheard since: what the ladder held is used when the panel\'s figure is shown again, beside the percent it was held beside', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(14, { panel: 'offline', ...live(39) });
  r.restart();
  await r.polls(4, { panel: 'offline', cores: core('replay'), streams: stream('silent') });
  await r.poll({ panel: 'replay' });
  assert.equal(shown(r), 80);
  const held = (r.file() as any).standIn;
  assert.deepEqual(r.feed(), { soc: 39, reads: 'held-below', kept: 80, standIn: { pct: 39, atMs: held.atMs, beside: 80, of: PANEL }, restored: false });
  assert.deepEqual(r.said(), [say(40)], 'once');
});

// ─── One wrong percent in a stream ──────────────────────────────────────────────────────────────────────────────────

test('★★★ ONE wrong percent in a Core\'s stream is no reading: with every quota failing (the outage that keeps the panel\'s figure, and leaves the message nothing to be compared with) one message of 0, 20, 255 or −1 moves the ladder by nothing', async (t) => {
  for (const rest of ['fails', 60] as const) {
    for (const wrong of [0, 20, 255, -1]) {
      const r = rig(t);
      await r.polls(6, { panel: 60, ...live(60) });
      // The pool stands at 60 %: its percent does not change, so the streams send pack power and no percent.
      await r.polls(12, { panel: 'fails', cores: core(rest), streams: stream('pack') });
      assert.deepEqual([r.feed()?.reads, r.feed()?.soc, r.feed()?.standIn?.pct], ['kept', 60, 60]);
      await r.message(CORE1, wrong);
      for (let i = 0; i < 6; i++) {
        await r.poll();
        assert.equal(r.feed()?.soc, 60, `the Cores' quotas: ${rest}; one message of ${wrong}; minute ${i + 1}`);
      }
      assert.deepEqual(r.said(), [], 'taken for a reading, the mean of the three fell by twenty points and 50 and 40 % were spoken for a pool at 60 %');
    }
  }
});

test('★★★ one wrong percent and ONE failed quota of that Core (its ninety seconds are over before a body contradicts it): nothing is spoken, at 60 % and at 14 %', async (t) => {
  for (const pool of [60, 14]) {
    const r = rig(t);
    await r.polls(4, { panel: 60, ...live(60) });
    for (let soc = 56; soc > pool; soc -= 4) await r.polls(2, { panel: soc, ...live(soc) });
    await r.polls(3, { panel: pool, ...live(pool) });
    await r.polls(12, { panel: 'offline', cores: core(pool), streams: stream('pack') });
    const n = r.said().length;
    await r.message(CORE1, 0);
    await r.poll({ cores: { [CORE1]: 'fails' } });
    await r.poll({ cores: { [CORE1]: pool } });
    await r.polls(3);
    assert.deepEqual(r.said().slice(n), [], `the pool at ${pool} %`);
    assert.equal(r.feed()?.soc, pool);
  }
});

test('★★★ one wrong percent ABOVE the pool (17 or 100 % of one Core, the pool at 9 %) re-arms no rung: the critical is not said twice, and one owed at a grid drop is still said', async (t) => {
  for (const wrong of [17, 100]) {
    for (const onGridFirst of [false, true]) {
      let up = onGridFirst;
      const r = rig(t, { grid: () => ({ backstopping: up, importLive: up, knownGone: !up }) });
      await r.polls(6, { panel: 80, ...live(80) });
      await r.polls(12, { panel: 'offline', ...live(30) });
      for (const soc of [20, 15, 9]) await r.polls(3, live(soc));
      const TEN = onGridFirst ? socAlarmAdvisory(10, undefined, true) : say(10);
      assert.deepEqual(r.said(), [say(30), say(20), say(15), TEN]);
      await r.poll({ streams: stream('pack') });
      await r.message(CORE1, wrong);
      await r.polls(4);
      assert.equal(r.feed()?.soc, 9);
      up = false;
      await r.polls(4);
      assert.deepEqual(r.said().slice(4), onGridFirst ? [say(10)] : [], `one message of ${wrong} %, the grid ${onGridFirst ? 'up, then down' : 'down'}`);
    }
  }
});

// ─── The state files ────────────────────────────────────────────────────────────────────────────────────────────────

test('★★★ another panel: what its ladder holds is on ITS file, taken off it on the tick a new body arrives, and a restart inside its outage repeats no rung', async (t) => {
  const both = (garage: number): PollStep => ({ cores: { ...core(60), [CORE9]: garage }, streams: { ...stream('silent'), [CORE9]: garage } });
  const held = (r: Rig) => { const s = (r.file(GARAGE) as any).standIn; return s && [s.pct, s.beside, s.of]; };
  const r = rig(t, { garage: true, pinOnFile: true });
  await r.polls(6, { panel: 60, garage: 80, ...both(80) });
  await r.polls(12, { garage: 'replay', ...both(39) });
  assert.deepEqual(r.said(), [say(40, 'Garage Panel')]);
  assert.deepEqual(held(r), [39, 80, GARAGE]);
  r.restart();
  await r.polls(6, { garage: 'replay', ...both(39) });
  assert.deepEqual(r.said(), [say(40, 'Garage Panel')], 'once');
  const c = rig(t, { garage: true });
  await c.polls(6, { panel: 60, garage: 80, ...both(80) });
  await c.polls(12, { garage: 'offline', ...both(39) });
  assert.deepEqual(held(c), [39, 80, GARAGE]);
  await c.poll({ garage: 41 });
  assert.equal(held(c), undefined);
});

test('★★ a stand-in from the file that the first tick after a start drops is off the file on that tick', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(12, { panel: 'offline', ...live(39) });
  assert.equal((r.file() as any).standIn.pct, 39);
  r.restart();
  await r.poll({ panel: 41, ...live(41) });
  assert.equal(r.feed()?.reads, 'panel');
  assert.equal((r.file() as any).standIn, undefined);
});

test('★★ the state file is not written at every tick while the Cores are read: on the engine\'s own five minutes, and where what is held changes sides of a rung', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(12, { panel: 'offline', ...live(39) });
  assert.equal(r.feed()?.reads, 'cores-below');
  // A write puts a new file in the place of the old one, so each has an inode of its own.
  const written = new Set<number>();
  for (let i = 0; i < 30; i++) { await r.poll(live(i % 2 ? 38 : 39)); written.add(statSync(r.statePath()).ino); }
  assert.ok(written.size >= 2 && written.size <= 7, `written ${written.size} times in thirty minutes`);
});

// ─── The store's two clocks ─────────────────────────────────────────────────────────────────────────────────────────

test('★★ the pool percent\'s clock moves on a new body that carries the percent shown, and on nothing else', async (t) => {
  const r = rig(t);
  await r.polls(3, { panel: 50, cores: core(50) });
  assert.deepEqual(poolRead(r), { pct: 50, agoMin: 0 });
  await r.polls(3, { panel: 'replay' });
  assert.deepEqual(poolRead(r), { pct: 50, agoMin: 3 }, 'the body served again');
  await r.poll({ panel: { pool: null } });
  assert.deepEqual([shown(r), poolRead(r)], [50, { pct: 50, agoMin: 4 }], 'a new body with no pool figures: the store shows the figure it holds, which no body brought now');
  await r.poll({ panel: 51 });
  assert.deepEqual(poolRead(r), { pct: 51, agoMin: 0 });
  await r.poll({ panel: 'fails' });
  await r.poll({ panel: 'flag' });
  await r.poll({ panel: 'offline' });
  assert.deepEqual([shown(r), poolRead(r)], [51, { pct: 51, agoMin: 3 }], 'kept through a failed quota, a poll with no body and the device list of an offline panel');
});

test('★★ a device\'s stream clock: a run of messages, its newest, and the unit percent a message of THIS run carried', async (t) => {
  const r = rig(t);
  await r.polls(3, { panel: 50, ...live(50) });
  // Streaming began after the first poll (a message for a device not yet listed is dropped): two messages a minute.
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 20, soc: { pct: 50, agoS: 20 } });
  assert.equal(streamOf(r, PANEL), null, 'the rig\'s panel sends no stream');
  // A REST body does not move it: the Cores' bodies read 47 %, their streams are silent.
  await r.poll({ cores: core(47), streams: stream('silent') });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 80, soc: { pct: 50, agoS: 80 } });
  // Pack power, no unit percent: the run goes on, and the percent it carried stays.
  await r.poll({ streams: { [CORE1]: 'pack' } });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 20, soc: { pct: 50, agoS: 140 } });
  assert.deepEqual(streamOf(r, CORE2), { lastAgoS: 140, soc: { pct: 50, agoS: 140 } });
  // Silence of five minutes or less does not end a run; a message after more than five begins a new one, with no
  // percent until a message carries one.
  await r.polls(5, { streams: stream('silent') });
  assert.equal(streamOf(r, CORE1)?.lastAgoS, 320);
  await r.poll({ streams: { [CORE1]: 'pack' } });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 20, soc: null });
  await r.poll({ cores: { [CORE1]: 44 }, streams: { [CORE1]: 44 } });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 20, soc: { pct: 44, agoS: 20 } });
  // Carried through every device list (each poll rebuilds the device from the list).
  assert.equal(streamOf(r, CORE2)?.soc?.pct, 50);
});

test('★★ the pool percent\'s clock takes two bodies that differ only in the pool figures as two, and believes a body that cannot be judged a repeat', async (t) => {
  const r = rig(t);
  await r.polls(3, { panel: 50, cores: core(50) });
  const loads = [7, 141, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60];
  const body = (pct: number, watts: number[] | null): Record<string, unknown> => ({
    ...(watts ? { 'loadInfo.hall1Watt': watts } : {}), 'wattInfo.gridWatt': 0, backupReserveSoc: 5,
    'backupIncreInfo.backupBatPer': pct, 'backupIncreInfo.backupFullCap': 92_160, 'backupIncreInfo.backupDischargeRmainBatCap': (pct / 100) * 92_160,
  });
  const next = (b: Record<string, unknown>) => { r.advance(MIN); r.store.setDeviceQuota(PANEL, b); };
  // The same loads to the watt, the pool one point lower each time: each is another body, arrived on its own poll.
  next(body(49, loads));
  assert.deepEqual(poolRead(r), { pct: 49, agoMin: 0 });
  next(body(48, loads));
  assert.deepEqual(poolRead(r), { pct: 48, agoMin: 0 }, 'told apart by the loads alone, the 48 % was stamped with the arrival of the body before it');
  // Served again: not a reading.
  next(body(48, loads));
  assert.deepEqual(poolRead(r), { pct: 48, agoMin: 1 });
  // A body with no circuit watts cannot be told from a repeat of itself. It is believed, each time: the figure is
  // then read alone, as before this version.
  next(body(48, null));
  assert.deepEqual(poolRead(r), { pct: 48, agoMin: 0 });
  next(body(48, null));
  assert.deepEqual(poolRead(r), { pct: 48, agoMin: 0 });
  await settle();
});

test('★★ a run of stream messages ends with a silence of MORE than five minutes, or with a message stamped before the one before it; a message that translates to nothing is still the stream being heard', async (t) => {
  const r = rig(t);
  await r.polls(3, { panel: 50, ...live(50) });
  const send = async (cmdId: number, param: Record<string, unknown>) => {
    r.store.setMqttMessage(CORE1, cmdId, param, translateDpuMqtt(cmdId, param, r.store.getRaw(CORE1)));
    await settle();
  };
  const pack = (w: number) => ({ bpInfo: [{ bpNo: 1, bpPwr: -w }] });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 20, soc: { pct: 50, agoS: 20 } });
  // Five minutes to the millisecond after its last message: the run goes on, with the percent it carried.
  r.advance(5 * MIN - 20_000);
  await send(4, pack(120));
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 0, soc: { pct: 50, agoS: 300 } });
  // A message the translator makes nothing of is the stream being heard all the same.
  r.advance(5 * MIN);
  assert.equal(translateDpuMqtt(21, { other: 1 }, r.store.getRaw(CORE1)), null);
  await send(21, { other: 1 });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 0, soc: { pct: 50, agoS: 600 } });
  // One millisecond more than five minutes: a new run, with no percent until a message carries one.
  r.advance(5 * MIN + 1);
  await send(4, pack(121));
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 0, soc: null });
  // Its first percent is six points from what the Core showed: kept apart until something bears it out (coreStream.ts),
  // here the next message.
  await send(1, { soc: 44, wattsOutSum: 310 });
  assert.deepEqual([streamOf(r, CORE1), (r.device(CORE1) as any).stream.odd.pct], [{ lastAgoS: 0, soc: null }, 44]);
  await send(1, { soc: 44, wattsOutSum: 311 });
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 0, soc: { pct: 44, agoS: 0 } });
  // The host clock set back: a message stamped before the one before it proves nothing of the run. A new one.
  r.advance(-1_000);
  await send(4, pack(122));
  assert.deepEqual(streamOf(r, CORE1), { lastAgoS: 0, soc: null });
});

// ─── Records of before a restart ────────────────────────────────────────────────────────────────────────────────────

test('★★★ right after a restart with the panel dark, the grid resolver itself says nothing is known of the grid: not enough for a record read back from the file', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, { panel: 30, cores: core(30) });
  r.restart();
  await r.poll({ panel: 'offline', cores: core(30) });
  assert.equal(shown(r), undefined);
  const verdict = r.verdict();
  // No reading of the grid, and nothing declared: "not backstopping" is the resolver's answer to no evidence either
  // way, the safe one for a new crossing. A critical of before the restart is not spoken on it (socGridDispatch.ts
  // reEscalateGridDrop; test/socLaddersStandIn.test.ts).
  assert.deepEqual([verdict.backstopping, verdict.presenceUnknown], [false, true]);
});
