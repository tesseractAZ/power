/**
 * v1.220.3 — during a PANEL OUTAGE the "Reserve alarm blind" alert says which figure the audible SoC ladder reads.
 *
 * THE DEFECT. The store keeps a panel's projection while the panel is listed offline (no quota is asked of an offline
 * device). The ladder takes the Core fallback only when that projection's pool percent is NULL (socLadders.ts tick), so
 * through such an outage it goes on reading the kept percent: with the panel dark at 40 % and its Cores at 18 %, no
 * rung sounds. The alert said "The SoC alarm ladder is running on the Core-fleet fallback (mean 18% across reporting
 * Cores)" all the while: a sentence about an alarm that was following nothing.
 *
 * THE FIX IS THE SENTENCE. The ladder is unchanged (socLadders.ts and batterySocAlarm.ts are v1.220.2's, byte for byte).
 * The alert takes the ladder's own rule: while the snapshot holds a pool percent for the panel, kept or replayed, it
 * says the ladder is reading the panel's last figure, which is not live, and gives the mean of the Cores listed online
 * beside it as a reading of the pool. Only with no percent does it say the ladder runs on the Cores, or is dark.
 * Of the one figure that may be a reading (the first new body after repeated ones, on which the alarm still stands) it
 * says "not confirmed as live". And the voice says it: the written sentence does not fit inside the 200 characters the
 * broadcast reads of a detail, so the alert carries its own spoken form (Alert.spokenDetail), one short sentence after
 * how long the panel has been unread. It carries that form only where v1.220.2's voice reached its own sentence of
 * the ladder: where it read the lead alone the announcement is v1.220.2's, word for word (the two tests that hold the
 * new announcement against v1.220.2's). A critical says its title twice around it, and a spoken pass that outlasts its
 * limit is not played at all: every critical shape of the HOUSE panel that carries the spoken form is held inside the
 * 345 characters one pass is measured to hold. Another panel's is not (its title names the panel twice, and the spoken
 * form a third time). With no percent held the alarm has no spoken form and its critical is read from the detail as
 * on v1.220.2: up to 399 characters for the house panel (370 with no Core reporting).
 *
 * Every case drives the REAL store, the REAL ladders and the REAL alert computation over one snapshot
 * (helpers/ladderOutageRig.ts), and reads what the ladder was FED from the baseline its engine saves: the sentence is
 * held against the alarm, not against the code that writes the sentence. One poll is one minute.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, core, PANEL, GARAGE, CORE1, CORE2, CORE3, CORE9 } from './helpers/ladderOutageRig.js';

const { socAlarmMessage } = await import('../src/batterySocAlarm.js');
const { buildAlertMessage, SPOKEN_DETAIL_MAX_CHARS, shortenDetail, verbalizeForTts } = await import('../src/ttsService.js');
const { POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS: ONE_PASS } = await import('../src/poolOut.js');

const R20 = socAlarmMessage({ pct: 20, priority: 'medium' });
const LIVE = { panel: 40, cores: core(40) } as const;
const KEPT = (pct: number) => `The SoC alarm ladder is reading the panel's last pool figure (${pct}%), which is not live, so it is not following the pool.`;
const UNCONFIRMED = (pct: number) => `The SoC alarm ladder is reading the panel's last pool figure (${pct}%), which is not confirmed as live.`;
const fact = (r: ReturnType<typeof rig>, label: string, sn?: string) => r.blind(sn)?.facts?.find((f) => f.label === label)?.value;
/** The lead of the detail: its first sentence, which the voice has always read. */
const lead = (detail: string) => /^.*? cannot see the pool\./.exec(detail)![0];
/** Its first clause, how long the panel has been unread: what the spoken form opens with. */
const unread = (detail: string) => /^(.*? backup-pool telemetry has been unreadable for \d+ (?:min|h|d)) — /.exec(detail)![1];
/** The ladder's sentence FOR THE VOICE (alerts.ts blindLadderSpoken): short, for one spoken pass. */
const SAID = (pct: number, its = 'The') => `${its} SoC alarm ladder is not following the pool: it holds an older reading, ${pct}%.`;
const SAID_UNCONFIRMED = (pct: number, its = 'The') => `${its} SoC alarm ladder reads the panel's last figure, ${pct}%, not confirmed as live.`;
const latched = (r: ReturnType<typeof rig>, sn = PANEL) => ((r.device(sn) as any)?.contentStaleSinceMs ?? null) != null;
const keptPct = (r: ReturnType<typeof rig>, sn = PANEL) => (r.device(sn) as any)?.projection?.backupBatPercent;
type Blind = Parameters<typeof buildAlertMessage>[1][number];
/** What the broadcast says of the alarm, at its level. */
const announced = (a: Blind) => buildAlertMessage(a.severity === 'critical' ? 'red' : 'yellow', [a]);
/** The sentence v1.220.2 wrote of the ladder in EVERY state (this release writes it only with no percent held), for the
 *  house panel and for another. `mean`: what the Cores listed online read, as the sentence prints it. */
const EARLIER = (mean: number | 'offline') => mean === 'offline' ? 'No home Core is reporting either — the SoC alarm ladder is fully dark.' : `The SoC alarm ladder is running on the Core-fleet fallback (mean ${mean}% across reporting Cores).`;
const EARLIER_ITS = (mean: number | 'offline') => mean === 'offline' ? 'None of its Cores is reporting either — its SoC alarm ladder is dark.' : `Its SoC alarm ladder is running on its own Cores (mean ${mean}%).`;
/** What v1.220.2 announced of the same alarm, off-grid: its detail was the lead, that sentence and the advice, read
 *  through the cut (ttsService.ts shortenDetail). The lengths the tests name were measured on v1.220.2's own sources. */
const announcedBefore = (a: Blind, earlier: string) => announced({ ...a, spokenDetail: undefined, detail: `${lead(a.detail)} ${earlier} ${/If this persists, .*$/.exec(a.detail)![0]}` });

// ── the defect, and the sentence that is now true ────────────────────────────

test('★★★ the panel listed offline at 40 %, its Cores at 18 %: the ladder sits on the kept 40 %, and the alert says so', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(30, { panel: 'offline', cores: core(18) });
  assert.equal((r.device(PANEL) as any).online, false);
  assert.equal(keptPct(r), 40, 'the store keeps the last projection of a panel listed offline');
  // What the ladder was fed: its engine's baseline is the kept figure, and no rung was spoken on the Cores' 18 %.
  assert.equal(r.baseline().soc, 40);
  assert.ok(r.baseline().agoMin! <= 5, 'the kept figure is fed on every tick (the baseline is fresh)');
  assert.deepEqual(r.said(), [], 'nothing at 30 % or 20 %: the ladder does not read the Cores while the panel has a percent');
  const b = r.blind();
  assert.equal(b?.severity, 'warning');
  assert.ok(b!.detail.includes(`${KEPT(40)} The home Cores listed online read a mean of 18%.`), b!.detail);
  assert.ok(!/running on the Core-fleet fallback|fully dark/.test(b!.detail), 'not the sentence of a ladder that reads the Cores, nor of one that reads nothing');
  assert.equal(fact(r, 'Alarm ladder reads'), "40% (the panel's last figure, not live)");
  assert.equal(fact(r, 'Fallback ladder'), undefined, 'no figure is shown as a fallback the ladder is not on');
  assert.match(b!.detail, /^SHP2 backup-pool telemetry has been unreadable for \d+ min — the reserve\/runway alarms cannot see the pool\. /);
  assert.match(b!.detail, / If this persists, power-cycle the SHP2 network connection\.$/);
});

test('★★★ the same an hour on, off-grid: the critical carries the same sentence, and the Cores\' mean it gives is the mean of that moment', async (t) => {
  const r = rig(t, { grid: () => ({ backstopping: false }) });
  await r.polls(6, LIVE);
  await r.polls(70, { panel: 'offline', cores: core(18) });
  await r.poll({ cores: core(12) });
  const b = r.blind();
  assert.equal(b?.severity, 'critical');
  assert.equal(b?.title, 'Reserve alarm blind — off-grid');
  assert.ok(b!.detail.includes(`${KEPT(40)} The home Cores listed online read a mean of 12%.`), b!.detail);
  assert.equal(r.baseline().soc, 40);
  assert.deepEqual(r.said(), []);
});

test('★★★ no Core listed online (the plant as it runs today): the alert no longer says "fully dark" of a ladder that holds the kept figure', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 40, cores: core('offline') });
  await r.polls(30, { panel: 'offline' });
  assert.equal(keptPct(r), 40);
  assert.equal(r.baseline().soc, 40);
  assert.ok(r.baseline().agoMin! <= 5, 'the ladder is still fed the kept figure');
  const b = r.blind();
  assert.ok(b!.detail.includes(`${KEPT(40)} No home Core is reporting either.`), b!.detail);
  assert.ok(!/fully dark|listed online read a mean/.test(b!.detail));
  assert.equal(fact(r, 'Alarm ladder reads'), "40% (the panel's last figure, not live)");
});

// ── the states in which the old sentences were true, and still are ───────────

test('control ★★★ a pool that reads NULL: the ladder IS on the Cores (a rung is spoken on them), and the alert says "running on the Core-fleet fallback"', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(30, { panel: { pool: null }, cores: core(18) });
  assert.equal(keptPct(r), null, 'past the store\'s hold the panel has no percent');
  assert.equal(r.baseline().soc, 18, 'the ladder was fed the Cores\' mean');
  assert.deepEqual(r.said(), [R20], 'and spoke the rung they crossed');
  const b = r.blind();
  assert.ok(b!.detail.includes('The SoC alarm ladder is running on the Core-fleet fallback (mean 18% across reporting Cores).'), b!.detail);
  assert.ok(!/panel's last pool figure/.test(b!.detail));
  assert.equal(fact(r, 'Fallback ladder'), '18% (Core-fleet mean)');
  assert.equal(fact(r, 'Alarm ladder reads'), undefined);
});

test('control ★★ a pool that reads NULL with no Core listed online: "fully dark", and the ladder is fed nothing', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 40, cores: core('offline') });
  await r.polls(40, { panel: { pool: null } });
  assert.equal(keptPct(r), null);
  assert.ok(r.baseline().agoMin! >= 25, `the baseline is as old as the last figure fed (${r.baseline().agoMin} min)`);
  const b = r.blind();
  assert.ok(b!.detail.includes('No home Core is reporting either — the SoC alarm ladder is fully dark.'), b!.detail);
  assert.equal(fact(r, 'Fallback ladder'), 'unavailable');
});

test('★★★ a restart during the outage drops the kept figure: each sentence is true of its own process', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, LIVE);
  await r.polls(20, { panel: 'offline', cores: core(18) });
  assert.ok(r.blind()!.detail.includes(KEPT(40)), 'before the restart the ladder holds the kept 40 %');
  assert.equal(r.baseline().soc, 40);
  r.restart();
  await r.polls(30, { panel: 'offline', cores: core(18) });
  assert.equal(r.device(PANEL)?.projection, undefined, 'a new process has no projection of a panel it has not read');
  assert.equal(r.baseline().soc, 18, 'so its ladder is fed the Cores\' mean');
  const b = r.blind();
  assert.ok(b!.detail.includes('The SoC alarm ladder is running on the Core-fleet fallback (mean 18% across reporting Cores).'), b!.detail);
  assert.ok(!/panel's last pool figure/.test(b!.detail));
});

test('★★★ the alarm that stands on a replayed body after the panel\'s flag returns names the replayed figure, then ends on a reading', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(20, { panel: 'offline', cores: core(18) });
  assert.ok(r.blind()!.detail.includes(KEPT(40)));
  await r.polls(8, { panel: 'replay' }); // listed online again; the cloud serves the body of before the outage
  assert.equal((r.device(PANEL) as any).online, true);
  assert.equal(keptPct(r), 40);
  const b = r.blind();
  assert.ok(b, 'a replayed body is not a reading of the pool: the alarm stands (v1.220.2)');
  assert.ok(b!.detail.includes(`${KEPT(40)} The home Cores listed online read a mean of 18%.`), b!.detail);
  assert.equal(r.baseline().soc, 40, 'and the ladder reads that same replayed figure');
  await r.polls(2, { panel: 35 });
  assert.equal(r.blind(), undefined, 'a new body is a reading: the alarm ends');
});

// ── the figure that may be a reading ─────────────────────────────────────────

test('★★★ the first NEW body after repeated ones: the ladder acts on it, the alarm stands until a second, and the figure is called "not confirmed as live"', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(20, { panel: 'offline', cores: core(18) });
  await r.polls(10, { panel: 'replay' }); // listed online again; the cloud repeats the body of before the outage
  assert.ok(latched(r), 'the replay latch is set');
  assert.ok(r.blind()!.detail.includes(KEPT(40)), 'a repeated body is not live');
  await r.poll({ panel: 29 }); // ONE new body: the latch releases at a second one (shp2Shadow.ts)
  assert.ok(latched(r), 'still latched');
  assert.equal(keptPct(r), 29);
  assert.equal(r.baseline().soc, 29, 'the ladder was fed the new figure');
  assert.deepEqual(r.said(), [socAlarmMessage({ pct: 30, priority: 'low' })], 'and spoke the rung it crossed: for the ladder this figure is the pool');
  const b = r.blind();
  assert.ok(b, 'the alarm stands until a second new body (v1.220.2)');
  assert.ok(b!.detail.includes(`${UNCONFIRMED(29)} The home Cores listed online read a mean of 18%.`), b!.detail);
  assert.ok(!/which is not live|not following the pool/.test(b!.detail), 'not the words of a figure that cannot be a reading');
  assert.equal(fact(r, 'Alarm ladder reads'), "29% (the panel's last figure, not confirmed as live)");
  assert.equal(b!.spokenDetail, `${unread(b!.detail)}. ${SAID_UNCONFIRMED(29)}`, 'nor does the voice say "not following the pool" of it');
  await r.poll({ panel: 28 });
  assert.equal(r.blind(), undefined, 'a second new body: the panel is read, the alarm ends');
});

test('★★ that figure is "not live" again once it cannot be a reading: the panel listed offline after it, and a flag that returns with no body', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(20, { panel: 'offline', cores: core(18) });
  await r.polls(10, { panel: 'replay' });
  await r.poll({ panel: 35 });
  const bodyMinute = r.minute();
  assert.ok(r.blind()!.detail.includes(UNCONFIRMED(35)), r.blind()!.detail);
  // The status topic lists the panel offline in the second after that body (the flag has not changed since it was read).
  r.store.setDeviceOnline(PANEL, false);
  assert.equal((r.device(PANEL) as any).online, false);
  assert.ok(latched(r), 'the latch is as the last body left it');
  assert.ok(r.blind()!.detail.includes(`${KEPT(35)} The home Cores listed online read a mean of 18%.`), `listed offline, it is the last figure before an outage — ${r.blind()!.detail}`);
  assert.equal(fact(r, 'Alarm ladder reads'), "35% (the panel's last figure, not live)");
  await r.poll({ panel: 'offline' });
  assert.ok(r.blind()!.detail.includes(KEPT(35)));
  // Listed online again two minutes after that body, and no body yet. The body is still young enough to be a reading
  // (three minutes), it brought new content and the panel is listed online: only "read since it was last listed
  // online" tells that the flag vouches for nothing.
  await r.poll({ panel: 'flag' });
  assert.equal((r.device(PANEL) as any).online, true);
  assert.ok(latched(r));
  const d = r.device(PANEL) as any;
  assert.equal(r.minute() - bodyMinute, 2, 'control: the body is two minutes old, inside the three minutes it counts as a reading');
  assert.ok(d.contentNewAtMs === d.lastQuotaAtMs && d.onlineChangedAtMs > d.lastQuotaAtMs, 'control: the newest body brought new content, and the flag changed after it');
  assert.ok(r.blind()!.detail.includes(KEPT(35)), `the percent is the one of before the outage — ${r.blind()!.detail}`);
  assert.equal(fact(r, 'Alarm ladder reads'), "35% (the panel's last figure, not live)");
  assert.equal(r.blind()!.spokenDetail, `${unread(r.blind()!.detail)}. ${SAID(35)}`);
  // And it stays so when the flag has stood for longer than the body counts as a reading.
  await r.polls(3, { panel: 'flag' });
  assert.ok(r.blind()!.detail.includes(KEPT(35)));
});

test('★★ nor is it a possible reading for long: the quota failing after that one body, the panel still listed online, the figure is "not live" once it is older than the recorder asks of a reading (three minutes)', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(20, { panel: 'offline', cores: core(18) });
  await r.polls(10, { panel: 'replay' });
  await r.poll({ panel: 35 });
  assert.ok(r.blind()!.detail.includes(UNCONFIRMED(35)), r.blind()!.detail);
  await r.polls(2, { panel: 'fails' }); // listed online, every quota call fails: no body follows the new one
  assert.equal((r.device(PANEL) as any).online, true);
  assert.ok(latched(r), 'the latch is as that body left it');
  assert.equal(keptPct(r), 35);
  assert.ok(r.blind()!.detail.includes(UNCONFIRMED(35)), `two minutes old, it may still be a reading — ${r.blind()!.detail}`);
  await r.polls(2, { panel: 'fails' });
  const b = r.blind()!;
  assert.ok(b.detail.includes(`${KEPT(35)} The home Cores listed online read a mean of 18%.`), `four minutes old: no longer what the recorder would write down as a reading — ${b.detail}`);
  assert.equal(fact(r, 'Alarm ladder reads'), "35% (the panel's last figure, not live)");
  assert.equal(b.spokenDetail, `${unread(b.detail)}. ${SAID(35)}`);
  assert.equal(r.baseline().soc, 35, 'and the ladder is still fed it');
  await r.polls(120, { panel: 'fails' });
  assert.ok(r.blind()!.detail.includes(KEPT(35)), 'two hours on it is not called a possible reading');
});

test('★★ a host clock set back after that one body: the figure is a possible reading only while the clock reads within three minutes of the body\'s stamp, either way (known limit: that can be later than three minutes after the body)', async (t) => {
  // The first new body is read; the host clock is then set back (two minutes, ten minutes) and the quota fails from there
  // on, the panel still listed online, so no body follows. The age is counted either way, as the recorder counts a
  // sample: with the one-sided test (age <= three minutes) the figure stayed "not confirmed as live" for the whole step
  // and three minutes more (13 polls after a step of ten minutes). KNOWN LIMIT, pinned below: the rule reads the host
  // clock, so the figure is called a possible reading at every poll where the clock reads within three minutes of the
  // body's stamp: five polls after a step of two minutes (two of them more than three minutes after the body), and the
  // seven polls from minute 7 to minute 13 after a step of ten. A rule that refused a body dated ahead of the clock
  // would say "not live" of a figure one minute old, and still call it a possible reading for four polls once the
  // clock had caught up. An exact age needs a clock that cannot be set back.
  for (const stepMin of [2, 10]) {
    const r = rig(t);
    await r.polls(6, LIVE);
    await r.polls(20, { panel: 'offline', cores: core(18) });
    await r.polls(10, { panel: 'replay' });
    await r.poll({ panel: 35 });
    const bodyAtMs = (r.device(PANEL) as any).lastQuotaAtMs as number;
    assert.ok(r.blind()!.detail.includes(UNCONFIRMED(35)), r.blind()!.detail);
    r.advance(-stepMin * 60_000); // the host clock is set back
    const unconfirmedAt: number[] = [];
    for (let k = 1; k <= stepMin + 6; k++) { // one poll a minute, every quota call failing
      await r.poll({ panel: 'fails' });
      const d = r.device(PANEL) as any;
      assert.ok(d.online && d.lastQuotaAtMs === bodyAtMs && d.contentNewAtMs === bodyAtMs && (d.onlineChangedAtMs ?? 0) <= bodyAtMs, 'control: listed online, no body since, that one brought new content and was read since the panel was listed online');
      assert.equal(Date.now() - bodyAtMs, (k - stepMin) * 60_000, 'control: the age of the body by the clock');
      const b = r.blind()!;
      assert.ok(b, 'control: the alarm stands through the step');
      assert.equal(keptPct(r), 35);
      if (b.detail.includes(UNCONFIRMED(35))) { // written, in the fact row and spoken alike
        assert.equal(fact(r, 'Alarm ladder reads'), "35% (the panel's last figure, not confirmed as live)");
        assert.equal(b.spokenDetail, `${unread(b.detail)}. ${SAID_UNCONFIRMED(35)}`);
        unconfirmedAt.push(k);
        continue;
      }
      assert.ok(b.detail.includes(`${KEPT(35)} The home Cores listed online read a mean of 18%.`), `minute ${k} after a step of ${stepMin} min — ${b.detail}`);
      assert.equal(fact(r, 'Alarm ladder reads'), "35% (the panel's last figure, not live)");
      assert.equal(b.spokenDetail, `${unread(b.detail)}. ${SAID(35)}`);
    }
    const within: number[] = [];
    for (let k = Math.max(1, stepMin - 3); k <= stepMin + 3; k++) within.push(k);
    assert.deepEqual(unconfirmedAt, within,
      `★ a step of ${stepMin} min: "not confirmed as live" at the polls where the clock reads within three minutes of the body's stamp, and "not live" at every other`);
  }
});

test('★★ a panel that went dark at 0 %: a kept zero is a kept figure, and the alert names it (not the Cores\' mean, not "dark")', async (t) => {
  for (const cores of [18, 'offline'] as const) {
    const r = rig(t);
    await r.polls(6, { panel: 0, cores: core(cores) });
    await r.polls(30, { panel: 'offline' });
    assert.equal(keptPct(r), 0);
    assert.equal(r.baseline().soc, 0, 'the ladder holds the kept 0 %');
    const b = r.blind();
    assert.ok(b!.detail.includes(`${KEPT(0)} ${cores === 18 ? 'The home Cores listed online read a mean of 18%.' : 'No home Core is reporting either.'}`), b!.detail);
    assert.ok(!/Core-fleet fallback|fully dark/.test(b!.detail), b!.detail);
    assert.equal(fact(r, 'Alarm ladder reads'), "0% (the panel's last figure, not live)");
    assert.equal(fact(r, 'Fallback ladder'), undefined);
    assert.equal(b!.spokenDetail, `${unread(b!.detail)}. ${SAID(0)}`);
  }
  const g = rig(t, { garage: true });
  await g.polls(6, { panel: 60, garage: 0, cores: { ...core(60), [CORE9]: 18 } });
  await g.polls(30, { garage: 'offline' });
  assert.equal(keptPct(g, GARAGE), 0);
  assert.ok(g.blind(GARAGE)!.detail.includes("Its SoC alarm ladder is reading the panel's last pool figure (0%), which is not live, so it is not following the pool. Its Cores listed online read a mean of 18%."), g.blind(GARAGE)!.detail);
  assert.equal(fact(g, 'Alarm ladder reads', GARAGE), "0% (the panel's last figure, not live)");
});

// ── what the voice reads ─────────────────────────────────────────────────────

test('★★★ the announcement says that the ladder is not following the pool, and which figure it holds: the written sentence does not fit inside the cut, so the alert carries a spoken form', async (t) => {
  for (const cores of [18, 'offline'] as const) {
    const r = rig(t, { grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: 40, cores: core(cores === 18 ? 40 : 'offline') });
    await r.polls(30, { panel: 'offline', cores: core(cores) });
    const w = r.blind()!;
    assert.equal(w.severity, 'warning');
    // The defect of the first text fix: the cut of the detail ends after the lead, and the voice said nothing of the ladder.
    assert.ok(w.detail.length > SPOKEN_DETAIL_MAX_CHARS);
    assert.equal(shortenDetail(w.detail), lead(w.detail), 'fixture: cut as any other detail, only the lead is left');
    assert.equal(w.spokenDetail, `SHP2 backup-pool telemetry has been unreadable for 30 min. ${SAID(40)}`);
    assert.equal(buildAlertMessage('yellow', [w]),
      'High priority alarm. Connectivity. Reserve alarm blind. smart panel backup-pool telemetry has been unreadable for 30 minutes. The state of charge alarm ladder is not following the pool: it holds an older reading, 40 percent.');
    await r.polls(45, {});
    const c = r.blind()!;
    assert.equal(c.severity, 'critical');
    assert.equal(buildAlertMessage('red', [c]),
      'Critical alarm. Critical alarm. Connectivity. Reserve alarm blind, off-grid. smart panel backup-pool telemetry has been unreadable for 75 minutes. The state of charge alarm ladder is not following the pool: it holds an older reading, 40 percent. Acknowledge at console. Repeat. Critical alarm. Critical alarm. Reserve alarm blind, off-grid.',
      'nor the sentence v1.220.2 spoke of a ladder that was reading the kept figure (the Core-fleet fallback, or "fully dark")');
  }
});

test('★★★ the spoken message of every critical shape of the house panel that carries the spoken form fits one spoken pass: at most 345 characters, where the written sentence beside the lead made 424 to 426, and v1.220.2 spoke 399 with the Cores at 18 % and 370 with no Core reporting', async (t) => {
  assert.equal(ONE_PASS, 345);
  const en = (a: Parameters<typeof buildAlertMessage>[1][number]) => verbalizeForTts(buildAlertMessage('red', [a]));
  const lengths: number[] = [];
  // The panel dark at 0 %, 9 %, 40 % and 100 %, the Cores reporting or not, 60 to 89 minutes unread ("N min": the longest
  // age the voice reads; from 90 minutes on it is "N h" and from 48 hours "N d", which are shorter: built below).
  for (const pct of [0, 9, 40, 100]) {
    for (const cores of [18, 'offline'] as const) {
      for (const minutes of [62, 89]) {
        const r = rig(t, { grid: () => ({ backstopping: false }) });
        await r.polls(6, { panel: pct, cores: core(cores === 18 ? 40 : 'offline') });
        await r.polls(minutes, { panel: 'offline', cores: core(cores) });
        const c = r.blind()!;
        assert.equal(c.severity, 'critical', `${pct} %, ${minutes} min`);
        assert.equal(c.spokenDetail, `SHP2 backup-pool telemetry has been unreadable for ${minutes} min. ${SAID(pct)}`);
        const said = en(c);
        lengths.push(said.length);
        assert.ok(said.length <= ONE_PASS, `${said.length} characters — ${said}`);
        assert.ok(said.endsWith('Critical alarm. Critical alarm. Reserve alarm blind, off-grid.'), 'control: the critical frame says the title twice');
        // What the two earlier texts made of the same alarm: the written sentence read whole, and v1.220.2's cut.
        const whole = en({ ...c, spokenDetail: `${lead(c.detail)} ${KEPT(pct)}` });
        assert.equal(whole.length, 423 + String(pct).length, 'the written sentence beside the lead: 424 to 426, by the digits of the percent');
        assert.ok(whole.length > ONE_PASS, `the written sentence beside the lead: ${whole.length}`);
        const before = en({ ...c, spokenDetail: undefined, detail: `${lead(c.detail)} ${cores === 18 ? 'The SoC alarm ladder is running on the Core-fleet fallback (mean 18% across reporting Cores).' : 'No home Core is reporting either — the SoC alarm ladder is fully dark.'} If this persists, power-cycle the SHP2 network connection.` });
        assert.equal(before.length, cores === 18 ? 399 : 370, 'what v1.220.2 spoke in this state, as its own sources make it');
        assert.ok(said.length < before.length && before.length > ONE_PASS, `shorter than v1.220.2's ${before.length}, which did not fit`);
      }
    }
  }
  // The figure that may be a reading, at critical: an hour dark, the body repeated, then one new body.
  const r = rig(t, { grid: () => ({ backstopping: false }) });
  await r.polls(6, { panel: 100, cores: core('offline') });
  await r.polls(70, { panel: 'offline' });
  await r.polls(5, { panel: 'replay' });
  await r.poll({ panel: 100 - 1 });
  const u = r.blind()!;
  assert.equal(u.severity, 'critical');
  assert.equal(u.spokenDetail, `${unread(u.detail)}. ${SAID_UNCONFIRMED(99)}`);
  lengths.push(en(u).length);
  assert.ok(en(u).length <= ONE_PASS, `${en(u).length} characters — ${en(u)}`);
  assert.deepEqual([Math.min(...lengths), Math.max(...lengths)], [339, 341], 'while the age is counted in minutes');
  // The other forms of the age (fmtAge: hours from 90 minutes, days from 48 hours), at the longest percent: none is
  // longer than the minutes form, so 341 is the most this alarm's critical makes at any age.
  for (const [minutes, age] of [[95, '2 h'], [600, '10 h'], [48 * 60 + 10, '2 d']] as const) {
    const o = rig(t, { grid: () => ({ backstopping: false }) });
    await o.polls(6, { panel: 100, cores: core('offline') });
    await o.polls(minutes, { panel: 'offline' });
    const c = o.blind()!;
    assert.equal(c.severity, 'critical', age);
    assert.equal(c.spokenDetail, `SHP2 backup-pool telemetry has been unreadable for ${age}. ${SAID(100)}`);
    lengths.push(en(c).length);
  }
  assert.equal(Math.max(...lengths), 341, 'as docs/reference/10-audible-broadcast.md states');
});

test('★★★ the house panel: no announcement of this alarm is longer than v1.220.2\'s — where its voice read the lead alone (the Cores\' mean printing 100 % while the age is counted in minutes) the alarm carries no spoken form, and the announcement is v1.220.2\'s word for word', async (t) => {
  const at = async (kept: number, mean: number | 'offline', minutes: number) => {
    const r = rig(t, { grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: kept, cores: core(mean) });
    await r.polls(minutes, { panel: 'offline', cores: core(mean) });
    return r.blind()!;
  };
  // Batteries full when the outage begins, the usual state on grid: the panel dark at a kept 100 %, the Cores at 100 %.
  // v1.220.2's sentence ended one character past the cut there (106 + 1 + 94 = 201), so its voice read the lead alone.
  const c = await at(100, 100, 62);
  assert.equal(c.severity, 'critical');
  assert.ok(c.detail.includes(`${KEPT(100)} The home Cores listed online read a mean of 100%.`), `the push and the card say it as in every other state — ${c.detail}`);
  assert.equal(c.facts?.find((f) => f.label === 'Alarm ladder reads')?.value, "100% (the panel's last figure, not live)");
  assert.ok(!('spokenDetail' in c), 'no spoken form: it made this announcement 341 characters, where v1.220.2 read 288');
  assert.equal(announced(c), 'Critical alarm. Critical alarm. Connectivity. Reserve alarm blind, off-grid. smart panel backup-pool telemetry has been unreadable for 62 minutes, the reserve/runway alarms cannot see the pool. Acknowledge at console. Repeat. Critical alarm. Critical alarm. Reserve alarm blind, off-grid.');
  assert.equal(announced(c).length, 288);
  assert.equal(announced(c), announcedBefore(c, EARLIER(100)), 'word for word what v1.220.2 read');
  // The warning of the same state, for an install that has warnings spoken.
  const w = await at(100, 100, 30);
  assert.equal(w.severity, 'warning');
  assert.equal(w.spokenDetail, undefined);
  assert.equal(announced(w), 'High priority alarm. Connectivity. Reserve alarm blind. smart panel backup-pool telemetry has been unreadable for 30 minutes, the reserve/runway alarms cannot see the pool.');
  assert.equal(announced(w), announcedBefore(w, EARLIER(100)));
  // One point lower v1.220.2's sentence ended exactly at the cut (106 + 1 + 93 = 200) and was spoken: the spoken form replaces it.
  const n = await at(100, 99, 62);
  assert.equal(n.spokenDetail, `SHP2 backup-pool telemetry has been unreadable for 62 min. ${SAID(100)}`);
  assert.deepEqual([announced(n).length, announcedBefore(n, EARLIER(99)).length], [341, 399]);
  // From 90 minutes on the age is shorter ("2 h"): v1.220.2's sentence was spoken at any mean, and is replaced.
  const h = await at(100, 100, 95);
  assert.equal(h.spokenDetail, `SHP2 backup-pool telemetry has been unreadable for 2 h. ${SAID(100)}`);
  assert.deepEqual([announced(h).length, announcedBefore(h, EARLIER(100)).length], [338, 397]);
  // A mean that is not a whole number counts as v1.220.2 PRINTED it (toFixed(0)), not as it is: one Core a point down
  // from full (99.67) printed "100%" and the voice read the lead alone; two a point down (99.33) printed "99%" and its
  // sentence was spoken. The lengths of v1.220.2 are those of its own sources in these two states.
  const uneven = async (...socs: [number, number, number]) => {
    const cores = { [CORE1]: socs[0], [CORE2]: socs[1], [CORE3]: socs[2] };
    const r = rig(t, { grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: 100, cores });
    await r.polls(62, { panel: 'offline', cores });
    return r.blind()!;
  };
  const up = await uneven(100, 100, 99);
  assert.ok(up.detail.includes('The home Cores listed online read a mean of 100%.'), `fixture: 99.67 prints 100% — ${up.detail}`);
  assert.ok(!('spokenDetail' in up), 'a mean of 99.67 prints "100%": no spoken form, as at a mean of 100');
  assert.equal(announced(up), announcedBefore(up, EARLIER(100)), 'word for word what v1.220.2 read');
  assert.equal(announced(up).length, 288);
  const down = await uneven(100, 99, 99);
  assert.ok(down.detail.includes('The home Cores listed online read a mean of 99%.'), `fixture: 99.33 prints 99% — ${down.detail}`);
  assert.equal(down.spokenDetail, `SHP2 backup-pool telemetry has been unreadable for 62 min. ${SAID(100)}`, 'a mean of 99.33 prints "99%": v1.220.2 spoke its sentence, and the spoken form replaces it');
  assert.deepEqual([announced(down).length, announcedBefore(down, EARLIER(99)).length], [341, 399]);
  // Across the percent, the Cores' mean and the age: never longer; v1.220.2's own words where there is no spoken form,
  // and only there; shorter everywhere else.
  for (const kept of [9, 100]) {
    for (const mean of [5, 18, 99, 100, 'offline'] as const) {
      for (const minutes of [62, 89, 95, 600]) {
        const a = await at(kept, mean, minutes);
        const [now, then] = [announced(a), announcedBefore(a, EARLIER(mean))];
        const where = `kept ${kept} %, Cores ${mean}, ${minutes} min: ${now.length} against ${then.length}`;
        assert.equal(a.spokenDetail === undefined, mean === 100 && minutes < 90, where);
        if (a.spokenDetail === undefined) assert.equal(now, then, where);
        else assert.ok(now.length < then.length, where);
      }
    }
  }
});

test('control ★★ with no percent the voice reads the detail as before: the fallback sentence, or "fully dark"', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(30, { panel: { pool: null }, cores: core(18) });
  assert.equal(r.blind()!.spokenDetail, undefined, 'no spoken form of its own: the earlier sentence fits inside the cut, and is read as v1.220.2 read it');
  assert.ok(buildAlertMessage('yellow', [r.blind()!]).endsWith('The state of charge alarm ladder is running on the Core-fleet fallback mean 18 percent across reporting Cores.'), buildAlertMessage('yellow', [r.blind()!]));
  const d = rig(t);
  await d.polls(6, { panel: 40, cores: core('offline') });
  await d.polls(40, { panel: { pool: null } });
  assert.equal(d.blind()!.spokenDetail, undefined);
  assert.ok(buildAlertMessage('yellow', [d.blind()!]).endsWith('No home Core is reporting either, the state of charge alarm ladder is fully dark.'), buildAlertMessage('yellow', [d.blind()!]));
});

test('accepted limit ★★ the words no longer change with the Cores\' mean: in an outage counted in hours a critical that returns a few minutes later is word for word the one before, where v1.220.2\'s words named the mean and differed when it had moved a point; and with no Core reporting a critical that returns with a new figure differs, where v1.220.2\'s said "fully dark" both times', async (t) => {
  // What follows from the words is the broadcast's: it does not say the same words twice inside ten minutes
  // (broadcast.ts SAME_MESSAGE_GAP_MS; test/stormGateRepeatAndAllClear.test.ts holds that gate), so the first pair is
  // announced once where v1.220.2 announced it twice, and the last pair twice where v1.220.2 announced it once.
  const twice = async (dark: number) => {
    let gridUp = false;
    const r = rig(t, { grid: () => ({ backstopping: gridUp }) });
    await r.polls(6, LIVE);
    await r.polls(dark, { panel: 'offline', cores: core(18) });
    const first = r.blind()!;
    gridUp = true;
    await r.polls(4, { cores: core(17) }); // the grid is back for four minutes; the Cores go on discharging
    assert.equal(r.blind()!.severity, 'warning', 'a warning again, which the broadcast does not speak by default');
    gridUp = false;
    await r.poll();
    const second = r.blind()!;
    assert.deepEqual([first.severity, second.severity], ['critical', 'critical']);
    assert.ok(first.detail.includes('read a mean of 18%.') && second.detail.includes('read a mean of 17%.'), 'the push and the card carry the mean of each moment');
    return { first, second };
  };
  // 125 and 130 minutes dark are both "2 h": the kept figure and the age have not moved, and the mean is not spoken.
  const hours = await twice(125);
  assert.equal(announced(hours.second), announced(hours.first), 'the same words');
  assert.notEqual(announcedBefore(hours.second, EARLIER(17)), announcedBefore(hours.first, EARLIER(18)), 'v1.220.2\'s words differed by the mean');
  // Under 90 minutes the age is counted in minutes and changes the words of both versions.
  const minutes = await twice(70);
  assert.notEqual(announced(minutes.second), announced(minutes.first));
  assert.notEqual(announcedBefore(minutes.second, EARLIER(17)), announcedBefore(minutes.first, EARLIER(18)));
  // The other way round, with no Core reporting: the panel is back and repeating its body while the grid is up, then
  // sends ONE new body as the grid drops. The figure and what is said of it have changed, so the words have, and the
  // critical is announced again; v1.220.2 said "fully dark" both times, and so once.
  let gridUp = false;
  const r = rig(t, { grid: () => ({ backstopping: gridUp }) });
  await r.polls(6, { panel: 40, cores: core('offline') });
  await r.polls(125, { panel: 'offline' });
  const first = r.blind()!;
  gridUp = true;
  await r.polls(5, { panel: 'replay' });
  gridUp = false;
  await r.poll({ panel: 39 });
  const second = r.blind()!;
  assert.deepEqual([first.severity, second.severity], ['critical', 'critical']);
  assert.equal(second.spokenDetail, `${unread(second.detail)}. ${SAID_UNCONFIRMED(39)}`);
  assert.notEqual(announced(second), announced(first));
  assert.equal(announcedBefore(second, EARLIER('offline')), announcedBefore(first, EARLIER('offline')));
});

// ── another panel's pool ─────────────────────────────────────────────────────

test('★★★ another panel\'s pool: listed offline at 40 % with its Core at 18 %, its ladder sits on the kept figure and its alert says so', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: 40 } });
  await r.polls(30, { garage: 'offline', cores: { [CORE9]: 18 } });
  assert.equal(keptPct(r, GARAGE), 40);
  assert.equal(r.baseline(GARAGE).soc, 40);
  assert.deepEqual(r.said(), []);
  const b = r.blind(GARAGE);
  assert.ok(b!.detail.includes("Its SoC alarm ladder is reading the panel's last pool figure (40%), which is not live, so it is not following the pool. Its Cores listed online read a mean of 18%."), b!.detail);
  assert.ok(!/running on its own Cores|ladder is dark/.test(b!.detail));
  assert.equal(fact(r, 'Alarm ladder reads', GARAGE), "40% (the panel's last figure, not live)");
  assert.equal(fact(r, 'Fallback ladder', GARAGE), undefined);
  assert.equal(r.blind(), undefined, 'the house panel is read: no alarm of its own');
  await r.polls(8, { garage: 'replay' }); // listed online again, with the body of before the outage
  assert.equal((r.device(GARAGE) as any).online, true);
  assert.ok(r.blind(GARAGE)!.detail.includes("Its SoC alarm ladder is reading the panel's last pool figure (40%), which is not live"), 'the standing alarm names the replayed figure, which its ladder reads');
  assert.equal(r.baseline(GARAGE).soc, 40);
  await r.polls(2, { cores: { [CORE9]: 'offline' } });
  assert.ok(r.blind(GARAGE)!.detail.includes("which is not live, so it is not following the pool. None of its Cores is reporting either."), r.blind(GARAGE)!.detail);
  assert.ok(!/ladder is dark/.test(r.blind(GARAGE)!.detail));
});

test('★★★ another panel\'s pool: the voice reads its sentence too, and its first new body after repeated ones is "not confirmed as live"', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: 40 } });
  await r.polls(30, { garage: 'offline', cores: { [CORE9]: 18 } });
  const b = r.blind(GARAGE)!;
  assert.match(b.detail, /^Garage Panel backup-pool telemetry has been unreadable for 30 min — its reserve and runway alarms cannot see the pool\. /);
  assert.equal(b.spokenDetail, `Garage Panel backup-pool telemetry has been unreadable for 30 min. ${SAID(40, 'Its')}`);
  const said = buildAlertMessage('yellow', [b]);
  assert.ok(said.endsWith('Garage Panel backup-pool telemetry has been unreadable for 30 minutes. Its state of charge alarm ladder is not following the pool: it holds an older reading, 40 percent.'), said);
  // Shorter than what v1.220.2 read of this alarm at this twelve-character name (its lead and its Cores' mean). At a
  // longer name v1.220.2's voice read the lead alone, and so does this release: the test of the name's length, below.
  assert.ok(b.spokenDetail!.length < shortenDetail(`${lead(b.detail)} Its SoC alarm ladder is running on its own Cores (mean 18%). If this persists, power-cycle the panel's network connection.`).length);
  await r.polls(10, { garage: 'replay' });
  assert.ok(latched(r, GARAGE));
  await r.poll({ garage: 29 });
  assert.ok(latched(r, GARAGE), 'one new body does not release the latch');
  const u = r.blind(GARAGE)!;
  assert.ok(u, 'its alarm stands until a second new body');
  assert.equal(r.baseline(GARAGE).soc, 29, 'its ladder was fed the new figure');
  assert.ok(u.detail.includes("Its SoC alarm ladder is reading the panel's last pool figure (29%), which is not confirmed as live. Its Cores listed online read a mean of 18%."), u.detail);
  assert.ok(!/which is not live|not following the pool/.test(u.detail));
  assert.equal(fact(r, 'Alarm ladder reads', GARAGE), "29% (the panel's last figure, not confirmed as live)");
  assert.equal(u.spokenDetail, `${unread(u.detail)}. ${SAID_UNCONFIRMED(29, 'Its')}`);
  await r.poll({ garage: 28 });
  assert.equal(r.blind(GARAGE), undefined);
  // Its critical is NOT held to one spoken pass: the title names the panel, a critical says the title twice, and the
  // spoken form names it once more. Shorter than what v1.220.2 read of it, still more than one pass is measured to hold.
  for (const [own, was] of [[18, 399], ['offline', 402]] as const) {
    const c = rig(t, { garage: true, grid: () => ({ backstopping: false }) });
    await c.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: 40 } });
    await c.polls(75, { garage: 'offline', cores: { [CORE9]: own } });
    const red = c.blind(GARAGE)!;
    assert.equal(red.severity, 'critical');
    assert.equal(buildAlertMessage('red', [red]).length, 369, 'as docs/reference/10-audible-broadcast.md states, for the twelve characters of "Garage Panel"');
    const before = buildAlertMessage('red', [{ ...red, spokenDetail: undefined, detail: `${lead(red.detail)} ${own === 18 ? 'Its SoC alarm ladder is running on its own Cores (mean 18%).' : 'None of its Cores is reporting either — its SoC alarm ladder is dark.'} If this persists, power-cycle the panel's network connection.` }]);
    assert.equal(before.length, was, "what v1.220.2 read of it");
    assert.ok(buildAlertMessage('red', [red]).length > ONE_PASS && before.length > ONE_PASS);
  }
});

test('★★★ another panel: the same rule by the length of its name — where v1.220.2\'s voice read its lead alone the announcement is v1.220.2\'s word for word, and on either side of each threshold and at the longest name it is never the longer', async (t) => {
  const NAME = 'Smart Home Panel 2 Garage Workshop Annex Building'; // cut to n characters; a device name keeps 48 (snapshot.ts)
  const at = async (n: number, own: number | 'offline', minutes: number) => {
    const r = rig(t, { garage: true, garageName: NAME.slice(0, n), grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: own } });
    await r.polls(minutes, { garage: 'offline', cores: { [CORE9]: own } });
    const c = r.blind(GARAGE)!;
    assert.equal(c.severity, 'critical');
    assert.equal(c.device, NAME.slice(0, n), 'fixture: the name is kept whole');
    return c;
  };
  // [name length, its Core, minutes unread, a spoken form?, characters now, characters on v1.220.2 (its own sources)]
  const rows: Array<[number, number | 'offline', number, boolean, number, number]> = [
    [12, 18, 62, true, 369, 399], [12, 'offline', 62, true, 369, 402],          // its sentence was spoken: the new one is shorter
    [24, 'offline', 62, true, 405, 438], [25, 'offline', 62, false, 360, 360],  // none of its Cores reporting: spoken up to 24 characters
    [33, 18, 62, true, 432, 462], [34, 18, 62, false, 387, 387],                // its Cores' mean of two digits: up to 33
    [32, 100, 62, true, 429, 460], [33, 100, 62, false, 384, 384],              // of three digits: up to 32
    [37, 5, 95, true, 441, 470], [38, 5, 95, false, 396, 396],                  // of one digit, the age "2 h": up to 37
    [33, 99.5, 62, false, 384, 384], [33, 99.4, 62, true, 432, 462],            // a mean that is not a whole number counts as v1.220.2 printed it: "100%" and "99%"
    [34, 9.5, 62, false, 387, 387], [34, 9.4, 62, true, 435, 464],              // and "10%" and "9%" (the rig's second panel has one Core: its reading stands for a mean)
    [27, 'offline', 95, true, 411, 444], [28, 'offline', 95, false, 366, 366],  // the age "2 h" is three characters shorter than "62 min"
    [48, 18, 62, false, 429, 429], [48, 'offline', 62, false, 429, 429],        // the longest name: v1.220.2's in every state
  ];
  for (const [n, own, minutes, spoken, now, then] of rows) {
    const c = await at(n, own, minutes);
    const where = `${n} characters, its Core ${own}, ${minutes} min`;
    const printed = own === 'offline' ? own : Number(own.toFixed(0)); // as v1.220.2 printed the mean in its sentence
    assert.ok(c.detail.includes("Its SoC alarm ladder is reading the panel's last pool figure (40%), which is not live, so it is not following the pool."), `the push and the card say it at any name — ${c.detail}`);
    assert.equal('spokenDetail' in c, spoken, where);
    assert.deepEqual([announced(c).length, announcedBefore(c, EARLIER_ITS(printed)).length], [now, then], where);
    if (spoken) assert.equal(c.spokenDetail, `${unread(c.detail)}. ${SAID(40, 'Its')}`, where);
    else assert.equal(announced(c), announcedBefore(c, EARLIER_ITS(printed)), `word for word what v1.220.2 read — ${where}`);
  }
});

test('control ★★ another panel\'s pool that reads NULL: its ladder is on its own Cores, and the alert says "running on its own Cores"', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: 40 } });
  await r.polls(30, { garage: { pool: null }, cores: { [CORE9]: 18 } });
  assert.equal(keptPct(r, GARAGE), null);
  assert.equal(r.baseline(GARAGE).soc, 18);
  const b = r.blind(GARAGE);
  assert.ok(b!.detail.includes('Its SoC alarm ladder is running on its own Cores (mean 18%).'), b!.detail);
  assert.equal(fact(r, 'Fallback ladder', GARAGE), "18% (this panel's Cores)");
  assert.equal(fact(r, 'Alarm ladder reads', GARAGE), undefined);
  await r.polls(2, { cores: { [CORE9]: 'offline' } });
  assert.ok(r.blind(GARAGE)!.detail.includes('None of its Cores is reporting either — its SoC alarm ladder is dark.'), r.blind(GARAGE)!.detail);
});

// ── the sentence against the alarm, over every shape of outage ───────────────

test('★★★ in every outage shape, at every poll the alert stands: one ladder sentence, its figure is the store\'s, its Cores clause and fact row agree, and the engine was fed that figure', async (t) => {
  const shapes = ['offline', 'replay', 'fails', 'flag', { pool: null }] as const;
  const cells: Record<string, { kept: number; cores: number; dark: number; engine: number; afterRestart: number }> = {};
  for (const shape of shapes) {
    for (const cores of [18, 'offline'] as const) {
      for (const restartAt of [null, 25]) {
        const n = (cells[`${JSON.stringify(shape)} | Cores ${cores} | restart ${restartAt}`] = { kept: 0, cores: 0, dark: 0, engine: 0, afterRestart: 0 });
        const mean = cores === 18 ? 18 : null; // of the Cores listed online, through the whole run
        const r = rig(t, { pinOnFile: true });
        await r.polls(6, { panel: 40, cores: core(cores === 'offline' ? 'offline' : 40) });
        await r.polls(18, { panel: 'offline', cores: core(cores) }); // every shape begins as a dark panel: the alarm stands
        // After a restart the alarm is off the list for its fifteen minutes: the run goes on until it stands again.
        for (let m = 0; m < (restartAt == null ? 40 : 70); m++) {
          if (restartAt === m) r.restart();
          await r.poll({ panel: shape });
          const b = r.blind();
          if (!b) continue;
          const where = `${JSON.stringify(shape)}, Cores ${cores}, restart ${restartAt}, minute ${m}: ${b.detail}`;
          const says = /The SoC alarm ladder is reading the panel's last pool figure \((\d+)%\), which is ([a-z ,]+)\. (?:The home Cores listed online read a mean of (\d+)%\.|(No home Core is reporting either\.)) /.exec(b.detail);
          const onCores = /The SoC alarm ladder is running on the Core-fleet fallback \(mean (\d+)% across reporting Cores\)\. /.exec(b.detail);
          const dark = /No home Core is reporting either — the SoC alarm ladder is fully dark\. /.test(b.detail);
          assert.equal([says != null, onCores != null, dark].filter(Boolean).length, 1, `one sentence about the ladder, and only one — ${where}`);
          // The engine's baseline is saved every five minutes: read it where it is the input of now. A new engine holds
          // a far lower figure for ten minutes, so not in the twelve after a restart.
          const engineReadable = m % 6 === 5 && !(restartAt != null && m >= restartAt && m < restartAt + 12);
          const fed = r.baseline();
          if (says) {
            assert.equal(keptPct(r), Number(says[1]), where);
            // No new body is served under a set latch in these shapes, so the figure can never be a reading.
            assert.equal(says[2], 'not live, so it is not following the pool', where);
            assert.equal(says[3] == null ? null : Number(says[3]), mean, `the Cores beside it — ${where}`);
            assert.equal(fact(r, 'Alarm ladder reads'), `${says[1]}% (the panel's last figure, not live)`, where);
            assert.equal(fact(r, 'Fallback ladder'), undefined, where);
            assert.equal(b.spokenDetail, `${unread(b.detail)}. ${SAID(Number(says[1]))}`, where);
            if (engineReadable) {
              assert.equal(fed.soc, Number(says[1]), `the engine was fed that figure — ${where}`);
              assert.ok(fed.agoMin! <= 5, `and is fed it still — ${where}`);
              n.engine++;
            }
            n.kept++;
          } else if (onCores) {
            assert.equal(keptPct(r) ?? null, null, where);
            assert.equal(Number(onCores[1]), mean, where);
            assert.equal(fact(r, 'Fallback ladder'), `${onCores[1]}% (Core-fleet mean)`, where);
            assert.equal(fact(r, 'Alarm ladder reads'), undefined, where);
            assert.equal(b.spokenDetail, undefined, where);
            if (engineReadable) {
              assert.equal(fed.soc, Number(onCores[1]), `the engine was fed the Cores' mean — ${where}`);
              n.engine++;
            }
            n.cores++;
          } else {
            assert.equal(keptPct(r) ?? null, null, where);
            assert.equal(mean, null, where);
            assert.equal(fact(r, 'Fallback ladder'), 'unavailable', where);
            assert.equal(b.spokenDetail, undefined, where);
            if (engineReadable) {
              assert.ok(fed.agoMin! > 5, `a dark ladder is fed nothing (baseline ${fed.agoMin} min old) — ${where}`);
              n.engine++;
            }
            n.dark++;
          }
          if (restartAt != null && m >= restartAt) n.afterRestart++;
        }
      }
    }
  }
  // A sweep proves only the states it reaches, so the reach is asserted cell by cell (shape, Cores, restart).
  for (const [cell, n] of Object.entries(cells)) {
    const poolNull = cell.startsWith('{"pool":null}');
    const withCores = cell.includes('Cores 18');
    const restarted = cell.endsWith('restart 25');
    assert.ok(n.kept + n.cores + n.dark >= 25, `${cell}: the alert was examined at ${n.kept + n.cores + n.dark} polls`);
    assert.ok(n.engine >= 4, `${cell}: the engine's baseline was read ${n.engine} times`);
    // With a kept percent (every shape but a pool that reads null) the kept sentence is the one that stands before a restart.
    if (!poolNull) assert.ok(n.kept >= 25, `${cell}: kept sentence ${n.kept} times`);
    else assert.ok((withCores ? n.cores : n.dark) >= 40, `${cell}: ${JSON.stringify(n)}`);
    // A new process has no projection of a panel it has not read: the sentence after a restart is the Cores' or "dark".
    // Not for a panel that answers with the body of before: listed online with a percent, it raises no alarm after a
    // restart (left as it is, CHANGELOG 1.220.3), so that cell reaches nothing there.
    if (restarted && !cell.startsWith('"replay"')) {
      assert.ok(n.afterRestart >= 25, `${cell}: examined ${n.afterRestart} times after the restart`);
      assert.ok((withCores ? n.cores : n.dark) >= 25, `${cell}: ${JSON.stringify(n)}`);
    }
  }
  assert.equal(Object.keys(cells).length, 20);
});
