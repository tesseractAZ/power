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
 * how long the panel has been unread. A critical says its title twice around it, and a spoken pass that outlasts its
 * limit is not played at all: every critical shape is held inside the 345 characters one pass is measured to hold.
 *
 * v1.222.0 — IN EVERY STATE, AND FOR ANOTHER PANEL TOO (blindAlarmVoice.ts). Until then the alarm had no spoken form where
 * v1.220.2's voice had read its lead alone, nor with no percent held, and another panel's was held to nothing: its
 * criticals ran to 402 characters under a name of twelve, and the voice could stop before the ladder was named.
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
/** The ladder's sentence FOR THE VOICE (blindAlarmVoice.ts): short, for one spoken pass. */
const SAID = (pct: number, its = 'The') => `${its} SoC alarm ladder is not following the pool: it holds an older reading, ${pct}%.`;
const SAID_UNCONFIRMED = (pct: number, its = 'The') => `${its} SoC alarm ladder reads the panel's last figure, ${pct}%, not confirmed as live.`;
const latched = (r: ReturnType<typeof rig>, sn = PANEL) => ((r.device(sn) as any)?.contentStaleSinceMs ?? null) != null;
const keptPct = (r: ReturnType<typeof rig>, sn = PANEL) => (r.device(sn) as any)?.projection?.backupBatPercent;
type Blind = Parameters<typeof buildAlertMessage>[1][number];
/** What the broadcast says of the alarm, at its level. */
const announced = (a: Blind) => buildAlertMessage(a.severity === 'critical' ? 'red' : 'yellow', [a]);
/** What the card and the push write of the ladder with no percent of the panel held, for the house panel. */
const NO_PERCENT = (mean: number | 'offline') => mean === 'offline' ? 'The SoC alarm ladder is fully dark: it has no Core to read.' : `The SoC alarm ladder is running on the mean of the pool's Cores listed online (${mean}%).`;
/** The sentence v1.220.2 wrote of the ladder in EVERY state (v1.220.3 and v1.221.0: only with no percent held), for the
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
  assert.ok(b!.detail.includes(`${KEPT(40)} The pool's Cores listed online read a mean of 18%.`), b!.detail);
  assert.ok(!/ladder is running on|fully dark/.test(b!.detail), 'not the sentence of a ladder that reads the Cores, nor of one that reads nothing');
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
  assert.ok(b!.detail.includes(`${KEPT(40)} The pool's Cores listed online read a mean of 12%.`), b!.detail);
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
  assert.ok(b!.detail.includes(`${KEPT(40)} It has no mean of the pool's Cores to read now.`), b!.detail);
  assert.ok(!/fully dark|listed online read a mean/.test(b!.detail));
  assert.equal(fact(r, 'Alarm ladder reads'), "40% (the panel's last figure, not live)");
});

// ── the states in which the old sentences were true, and still are ───────────

test('control ★★★ a pool that reads NULL: the ladder IS on the Cores (a rung is spoken on them), and the alert says it runs on their mean', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(30, { panel: { pool: null }, cores: core(18) });
  assert.equal(keptPct(r), null, 'past the store\'s hold the panel has no percent');
  assert.equal(r.baseline().soc, 18, 'the ladder was fed the Cores\' mean');
  assert.deepEqual(r.said(), [R20], 'and spoke the rung they crossed');
  const b = r.blind();
  assert.ok(b!.detail.includes("The SoC alarm ladder is running on the mean of the pool's Cores listed online (18%)."), b!.detail);
  assert.ok(!/panel's last pool figure/.test(b!.detail));
  assert.equal(fact(r, 'Fallback ladder'), "18% (mean of the pool's Cores listed online)");
  assert.equal(fact(r, 'Alarm ladder reads'), undefined);
});

test('control ★★ a pool that reads NULL with no Core listed online: "fully dark", and the ladder is fed nothing', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 40, cores: core('offline') });
  await r.polls(40, { panel: { pool: null } });
  assert.equal(keptPct(r), null);
  assert.ok(r.baseline().agoMin! >= 25, `the baseline is as old as the last figure fed (${r.baseline().agoMin} min)`);
  const b = r.blind();
  assert.ok(b!.detail.includes('The SoC alarm ladder is fully dark: it has no Core to read.'), b!.detail);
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
  assert.ok(b!.detail.includes("The SoC alarm ladder is running on the mean of the pool's Cores listed online (18%)."), b!.detail);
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
  assert.ok(b!.detail.includes(`${KEPT(40)} The pool's Cores listed online read a mean of 18%.`), b!.detail);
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
  assert.ok(b!.detail.includes(`${UNCONFIRMED(29)} The pool's Cores listed online read a mean of 18%.`), b!.detail);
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
  assert.ok(r.blind()!.detail.includes(`${KEPT(35)} The pool's Cores listed online read a mean of 18%.`), `listed offline, it is the last figure before an outage — ${r.blind()!.detail}`);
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
  assert.ok(b.detail.includes(`${KEPT(35)} The pool's Cores listed online read a mean of 18%.`), `four minutes old: no longer what the recorder would write down as a reading — ${b.detail}`);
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
      assert.ok(b.detail.includes(`${KEPT(35)} The pool's Cores listed online read a mean of 18%.`), `minute ${k} after a step of ${stepMin} min — ${b.detail}`);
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
    assert.ok(b!.detail.includes(`${KEPT(0)} ${cores === 18 ? "The pool's Cores listed online read a mean of 18%." : "It has no mean of the pool's Cores to read now."}`), b!.detail);
    assert.ok(!/ladder is running on|fully dark/.test(b!.detail), b!.detail);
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

test('★★★ the spoken message of every critical shape of the house panel on a kept figure fits one spoken pass: at most 345 characters, where the written sentence beside the lead made 424 to 426, and v1.220.2 spoke 399 with the Cores at 18 % and 370 with no Core reporting', async (t) => {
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

test('★★★ the house panel: the voice says what the ladder reads in EVERY state, inside one spoken pass — with the Cores\' mean printing 100 % while the age is counted in minutes too, where it had read the lead alone', async (t) => {
  const at = async (kept: number, mean: number | 'offline', minutes: number) => {
    const r = rig(t, { grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: kept, cores: core(mean) });
    await r.polls(minutes, { panel: 'offline', cores: core(mean) });
    return r.blind()!;
  };
  // Batteries full when the outage begins, the usual state on grid: the panel dark at a kept 100 %, the Cores at 100 %.
  // v1.220.2's sentence ended one character past the cut there (106 + 1 + 94 = 201), so its voice read the lead alone, and
  // so did v1.220.3's and v1.221.0's: 288 characters that say nothing of whether anything still watches the pool.
  const c = await at(100, 100, 62);
  assert.equal(c.severity, 'critical');
  assert.ok(c.detail.includes(`${KEPT(100)} The pool's Cores listed online read a mean of 100%.`), `the push and the card say it as in every other state — ${c.detail}`);
  assert.equal(c.facts?.find((f) => f.label === 'Alarm ladder reads')?.value, "100% (the panel's last figure, not live)");
  assert.equal(c.spokenDetail, `SHP2 backup-pool telemetry has been unreadable for 62 min. ${SAID(100)}`);
  assert.equal(announced(c), "Critical alarm. Critical alarm. Connectivity. Reserve alarm blind, off-grid. smart panel backup-pool telemetry has been unreadable for 62 minutes. The state of charge alarm ladder is not following the pool: it holds an older reading, 100 percent. Acknowledge at console. Repeat. Critical alarm. Critical alarm. Reserve alarm blind, off-grid.");
  assert.deepEqual([announced(c).length, announcedBefore(c, EARLIER(100)).length], [341, 288]);
  // The warning of the same state, for an install that has warnings spoken.
  const w = await at(100, 100, 30);
  assert.equal(w.severity, 'warning');
  assert.equal(announced(w), 'High priority alarm. Connectivity. Reserve alarm blind. smart panel backup-pool telemetry has been unreadable for 30 minutes. The state of charge alarm ladder is not following the pool: it holds an older reading, 100 percent.');
  // Across the percent, the Cores' mean and the age: one pass, the ladder's sentence in full, and shorter than v1.220.2's
  // wherever that version's voice reached its own sentence of the ladder.
  for (const kept of [9, 100]) {
    for (const mean of [5, 18, 99, 100, 'offline'] as const) {
      for (const minutes of [62, 89, 95, 600]) {
        const a = await at(kept, mean, minutes);
        const [now, then] = [announced(a), announcedBefore(a, EARLIER(mean))];
        const where = `kept ${kept} %, Cores ${mean}, ${minutes} min: ${now.length} against ${then.length}`;
        assert.ok(a.spokenDetail!.endsWith(` ${SAID(kept)}`), `${where} — ${a.spokenDetail}`);
        assert.ok(now.length <= ONE_PASS, where);
        assert.equal(now.length < then.length, !(mean === 100 && minutes < 90), where);
      }
    }
  }
});

test('★★★ with no percent held the voice says it shortly: the ladder reads the mean of the Cores listed online, or is dark — and the critical fits one pass, where it ran to 399 and 370 characters', async (t) => {
  for (const [cores, says, was] of [
    [18, "The SoC alarm ladder reads the mean of the pool's Cores listed online, 18%.", 399],
    ['offline', 'The SoC alarm ladder is dark: it has no Core to read.', 370],
  ] as const) {
    const r = rig(t, { grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: 40, cores: core(cores === 18 ? 40 : 'offline') });
    await r.polls(30, { panel: { pool: null }, cores: core(cores) });
    const w = r.blind()!;
    assert.equal(w.severity, 'warning');
    assert.equal(w.spokenDetail, `${unread(w.detail)}. ${says}`);
    assert.ok(w.detail.includes(NO_PERCENT(cores)), w.detail);
    await r.polls(36);
    const c = r.blind()!;
    assert.equal(c.severity, 'critical');
    assert.equal(c.spokenDetail, `${unread(c.detail)}. ${says}`);
    assert.equal(announcedBefore(c, EARLIER(cores)).length, was, 'what it made read from the detail');
    assert.ok(announced(c).length <= ONE_PASS, `${announced(c).length} characters — ${announced(c)}`);
  }
});

test('★★ with no percent held and every Core listed online at 0 %: a mean of zero is a mean, and the voice gives it, not "it has no Core to read"', async (t) => {
  const r = rig(t, { grid: () => ({ backstopping: false }) });
  await r.polls(6, { panel: 40, cores: core(40) });
  await r.polls(30, { panel: { pool: null }, cores: core(0) });
  const w = r.blind()!;
  assert.equal(w.spokenDetail, `${unread(w.detail)}. The SoC alarm ladder reads the mean of the pool's Cores listed online, 0%.`);
  assert.ok(w.detail.includes(NO_PERCENT(0)), w.detail);
});

test('★★★ the ladder switched off (BATTERY_SOC_ALARM_ENABLED): the card, the push and the voice say so, with a percent held or none, for either panel; it had been said to go on reading', async (t) => {
  t.after(() => { delete process.env.BATTERY_SOC_ALARM_ENABLED; });
  const OFF = 'nothing: it is switched off (BATTERY_SOC_ALARM_ENABLED)';
  const r = rig(t, { garage: true, grid: () => ({ backstopping: false }) });
  await r.polls(6, { panel: 40, garage: 40, cores: { ...core(40), [CORE9]: 40 } });
  await r.polls(30, { panel: 'offline', garage: 'offline', cores: { ...core(18), [CORE9]: 'offline' } });
  // `reading`: the ladder on. Each switch is read at the alert's own evaluation.
  assert.match(r.blind()!.detail, /The SoC alarm ladder is reading the panel's last pool figure \(40%\)/);
  process.env.BATTERY_SOC_ALARM_ENABLED = 'false';
  const [w, g] = [r.blind()!, r.blind(GARAGE)!];
  assert.ok(w.detail.includes("cannot see the pool. The SoC alarm ladder is switched off. The pool's Cores listed online read a mean of 18%. If this persists,"), w.detail);
  assert.ok(g.detail.includes('cannot see the pool. Its SoC alarm ladder is switched off. If this persists,'), `with no mean of its Cores there is nothing to add — ${g.detail}`);
  assert.equal(w.spokenDetail, `${unread(w.detail)}. The SoC alarm ladder is switched off.`);
  assert.equal(g.spokenDetail, `${unread(g.detail)}. Its SoC alarm ladder is switched off.`);
  for (const sn of [undefined, GARAGE]) {
    assert.equal(fact(r, 'Alarm ladder reads', sn), OFF);
    assert.equal(fact(r, 'Fallback ladder', sn), undefined);
  }
  // No percent held: neither "running on the mean of the pool's Cores" nor "dark".
  await r.polls(6, { panel: { pool: null }, garage: { pool: null }, cores: { ...core(18), [CORE9]: 18 } });
  for (const [b, its] of [[r.blind()!, 'The'], [r.blind(GARAGE)!, 'Its']] as const) {
    assert.match(b.detail, new RegExp(`cannot see the pool\\. ${its} SoC alarm ladder is switched off\\. `));
    assert.doesNotMatch(b.detail, /ladder is running on|dark/);
  }
  // On, by its own word or by none (the option's default).
  for (const on of ['true', undefined]) {
    if (on == null) delete process.env.BATTERY_SOC_ALARM_ENABLED; else process.env.BATTERY_SOC_ALARM_ENABLED = on;
    assert.doesNotMatch(r.blind()!.detail + r.blind(GARAGE)!.detail, /switched off/);
  }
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
  assert.ok(!/ladder is running on|ladder is dark/.test(b!.detail));
  assert.equal(fact(r, 'Alarm ladder reads', GARAGE), "40% (the panel's last figure, not live)");
  assert.equal(fact(r, 'Fallback ladder', GARAGE), undefined);
  assert.equal(r.blind(), undefined, 'the house panel is read: no alarm of its own');
  await r.polls(8, { garage: 'replay' }); // listed online again, with the body of before the outage
  assert.equal((r.device(GARAGE) as any).online, true);
  assert.ok(r.blind(GARAGE)!.detail.includes("Its SoC alarm ladder is reading the panel's last pool figure (40%), which is not live"), 'the standing alarm names the replayed figure, which its ladder reads');
  assert.equal(r.baseline(GARAGE).soc, 40);
  await r.polls(2, { cores: { [CORE9]: 'offline' } });
  assert.ok(r.blind(GARAGE)!.detail.includes("which is not live, so it is not following the pool. It has no mean of its Cores to read now."), r.blind(GARAGE)!.detail);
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
  // Shorter than what v1.220.2 read of this alarm at this twelve-character name (its lead and its Cores' mean).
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
  // Its critical: the title names the panel and is said twice, so its words are the shorter ones (blindAlarmVoice.ts), and it
  // fits one spoken pass, where v1.220.2's made 399 and 402 characters and v1.220.3's 369.
  for (const [own, was] of [[18, 399], ['offline', 402]] as const) {
    const c = rig(t, { garage: true, grid: () => ({ backstopping: false }) });
    await c.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: 40 } });
    await c.polls(75, { garage: 'offline', cores: { [CORE9]: own } });
    const red = c.blind(GARAGE)!;
    assert.equal(red.severity, 'critical');
    assert.equal(red.spokenDetail, `Its pool has been unreadable for 75 min. ${SAID(40, 'Its')}`);
    assert.deepEqual([announced(red).length, announcedBefore(red, EARLIER_ITS(own)).length], [343, was]);
  }
});

test('★★★ another panel: whatever the length of its name, its critical fits one spoken pass and says what its ladder reads', async (t) => {
  const NAME = 'Smart Home Panel 2 Garage Workshop Annex Building'; // cut to n characters; a device name keeps 48 (snapshot.ts)
  const HOLDS = 'Its alarm ladder holds an older reading, 40%.';
  // [name length, its Core, minutes unread, what is said, characters now, characters on v1.220.2 (its own sources)]
  const rows: Array<[number, number | 'offline', number, string, number, number]> = [
    [12, 18, 62, `Its pool has been unreadable for 62 min. ${SAID(40, 'Its')}`, 343, 399],
    [24, 'offline', 62, `Its pool has been unreadable for 62 min. ${HOLDS}`, 321, 438],
    [25, 'offline', 62, `Its pool has been unreadable for 62 min. ${HOLDS}`, 323, 360], // v1.220.2's voice, and v1.221.0's, read the lead alone from here on
    [34, 18, 62, `Its pool has been unreadable for 62 min. ${HOLDS}`, 341, 387],
    [38, 5, 95, `Unreadable for 2 h. ${HOLDS}`, 328, 396],
    [48, 18, 62, HOLDS, 324, 429], // the longest name: the age is on the card and the push
  ];
  const got: typeof rows = [];
  for (const [n, own, minutes] of rows) {
    const r = rig(t, { garage: true, garageName: NAME.slice(0, n), grid: () => ({ backstopping: false }) });
    await r.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: own } });
    await r.polls(minutes, { garage: 'offline', cores: { [CORE9]: own } });
    const c = r.blind(GARAGE)!;
    assert.equal(c.severity, 'critical');
    assert.equal(c.device, NAME.slice(0, n), 'fixture: the name is kept whole');
    assert.ok(c.detail.includes("Its SoC alarm ladder is reading the panel's last pool figure (40%), which is not live, so it is not following the pool."), `the push and the card say it at any name — ${c.detail}`);
    got.push([n, own, minutes, c.spokenDetail!, announced(c).length, announcedBefore(c, EARLIER_ITS(own)).length]);
  }
  assert.deepEqual(got, rows);
});

test('control ★★ another panel\'s pool that reads NULL: its ladder is on its own Cores, and the alert says so', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: 40 } });
  await r.polls(30, { garage: { pool: null }, cores: { [CORE9]: 18 } });
  assert.equal(keptPct(r, GARAGE), null);
  assert.equal(r.baseline(GARAGE).soc, 18);
  const b = r.blind(GARAGE);
  assert.ok(b!.detail.includes('Its SoC alarm ladder is running on the mean of its Cores listed online (18%).'), b!.detail);
  assert.equal(fact(r, 'Fallback ladder', GARAGE), "18% (mean of this panel's Cores listed online)");
  assert.equal(fact(r, 'Alarm ladder reads', GARAGE), undefined);
  await r.polls(2, { cores: { [CORE9]: 'offline' } });
  assert.ok(r.blind(GARAGE)!.detail.includes('Its SoC alarm ladder is dark: it has no Core to read.'), r.blind(GARAGE)!.detail);
});

// ── a mean of Cores that bring nothing new ───────────────────────────────────

test('★★★ no percent held and the Cores listed online bring nothing new for more than ten minutes: the ladder is fed their old mean, and the card, the push and the voice say that it follows nothing; until then, and as soon as ONE of them brings something, it is a mean of now', async (t) => {
  // The list goes on calling a Core online while its polls fail, or while the cloud serves its old body again.
  for (const silent of ['replay', 'fails'] as const) {
    const r = rig(t, { grid: () => ({ backstopping: false }) });
    await r.polls(6, LIVE);
    await r.polls(10, { panel: { pool: null } });       // the pool unread from here, the Cores alive at 40 %
    await r.polls(10, { cores: core(silent) });          // ten minutes without anything new: not yet
    const now = r.blind()!;
    assert.ok(now.detail.includes(NO_PERCENT(40)), `${silent}, at ten minutes — ${now.detail}`);
    assert.equal(now.spokenDetail, `${unread(now.detail)}. The SoC alarm ladder reads the mean of the pool's Cores listed online, 40%.`);
    await r.poll();                                      // eleven
    const old = r.blind()!;
    assert.ok(old.detail.includes("The SoC alarm ladder is running on an old mean of the pool's Cores (40%), which have brought nothing new for 11 min, so it is not following the pool."), `${silent} — ${old.detail}`);
    assert.doesNotMatch(old.detail, /listed online/);
    assert.equal(old.spokenDetail, `${unread(old.detail)}. The SoC alarm ladder is not following the pool: it holds an old Core mean, 40%.`);
    assert.equal(fact(r, 'Fallback ladder'), "40% (an old mean of the pool's Cores, nothing new for 11 min)");
    // An hour on, off-grid: the critical says it too, and fits one pass. The ladder was fed that mean all along.
    await r.polls(50);
    const c = r.blind()!;
    assert.equal(c.severity, 'critical');
    assert.match(c.detail, /an old mean of the pool's Cores \(40%\), which have brought nothing new for 61 min, so it is not following the pool\. /);
    assert.equal(c.spokenDetail, `${unread(c.detail)}. The SoC alarm ladder is not following the pool: it holds an old Core mean, 40%.`);
    assert.ok(announced(c).length <= ONE_PASS, `${announced(c).length}: ${announced(c)}`);
    assert.equal(r.baseline().soc, 40);
    // One Core of the three reports again: the mean holds a reading of now.
    await r.poll({ cores: { [CORE2]: 28 } });
    const one = r.blind()!;
    assert.ok(one.detail.includes(NO_PERCENT(36)), `(40 + 28 + 40) / 3 — ${one.detail}`);
    assert.equal(one.spokenDetail, `${unread(one.detail)}. The SoC alarm ladder reads the mean of the pool's Cores listed online, 36%.`);
    assert.equal(fact(r, 'Fallback ladder'), "36% (mean of the pool's Cores listed online)");
  }
});

test('★★★ a process that has never been brought anything new by its Cores says so: their old bodies served again since a restart, after ten minutes of it', async (t) => {
  const r = rig(t, { grid: () => ({ backstopping: false }) });
  await r.polls(6, LIVE);
  await r.polls(10, { panel: 'offline' });
  r.restart();                                           // no projection of the panel is left, and no Core's clock
  await r.polls(20, { cores: core('replay') });
  const b = r.blind()!;
  assert.ok(b.detail.includes("The SoC alarm ladder is running on an old mean of the pool's Cores (40%), which have brought nothing new since the add-on started, so it is not following the pool."), b.detail);
  assert.equal(fact(r, 'Fallback ladder'), "40% (an old mean of the pool's Cores, nothing new since the add-on started)");
  await r.poll({ cores: core(37) });
  assert.ok(r.blind()!.detail.includes(NO_PERCENT(37)), r.blind()!.detail);
});

test('★★ beside a kept figure too the mean of Cores that bring nothing new is given as the last one read, with its age; with the ladder switched off as well', async (t) => {
  t.after(() => { delete process.env.BATTERY_SOC_ALARM_ENABLED; });
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(8, { panel: 'offline', cores: core(18) });
  await r.polls(25, { cores: core('replay') });
  const says = "The pool's Cores listed online last read a mean of 18% and have brought nothing new for 25 min.";
  assert.ok(r.blind()!.detail.includes(`${KEPT(40)} ${says}`), r.blind()!.detail);
  assert.equal(r.blind()!.spokenDetail, `${unread(r.blind()!.detail)}. ${SAID(40)}`, 'the voice says what the ladder holds: the kept figure');
  process.env.BATTERY_SOC_ALARM_ENABLED = 'false';
  assert.ok(r.blind()!.detail.includes(`The SoC alarm ladder is switched off. ${says}`), r.blind()!.detail);
});

test('★★★ another panel\'s alarm asks ITS Cores: the house\'s bringing something new does not make its old mean one of now, nor the other way round', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 60, garage: 40, cores: { ...core(60), [CORE9]: 40 } });
  await r.polls(5, { panel: { pool: null }, garage: { pool: null } });
  await r.polls(20, { cores: { ...core(58), [CORE9]: 'replay' } });
  const its = r.blind(GARAGE)!;
  assert.ok(its.detail.includes('Its SoC alarm ladder is running on an old mean of its Cores (40%), which have brought nothing new for 20 min, so it is not following the pool.'), its.detail);
  assert.equal(its.spokenDetail, `${unread(its.detail)}. Its SoC alarm ladder is not following the pool: it holds an old Core mean, 40%.`);
  assert.equal(fact(r, 'Fallback ladder', GARAGE), "40% (an old mean of this panel's Cores, nothing new for 20 min)");
  assert.ok(r.blind()!.detail.includes(NO_PERCENT(58)), r.blind()!.detail);
  await r.polls(20, { cores: { ...core('replay'), [CORE9]: 33 } });
  assert.ok(r.blind()!.detail.includes("The SoC alarm ladder is running on an old mean of the pool's Cores (58%), which have brought nothing new for 20 min, so it is not following the pool."), r.blind()!.detail);
  assert.ok(r.blind(GARAGE)!.detail.includes('Its SoC alarm ladder is running on the mean of its Cores listed online (33%).'), r.blind(GARAGE)!.detail);
  await r.polls(15, { garage: 'offline', cores: { [CORE9]: 'replay' } }); // its projection still holds no percent
  assert.match(r.blind(GARAGE)!.detail, /an old mean of its Cores \(33%\), which have brought nothing new for 15 min/);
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
          const says = /The SoC alarm ladder is reading the panel's last pool figure \((\d+)%\), which is ([a-z ,]+)\. (?:The pool's Cores listed online read a mean of (\d+)%\.|(It has no mean of the pool's Cores to read now\.)) /.exec(b.detail);
          const onCores = /The SoC alarm ladder is running on the mean of the pool's Cores listed online \((\d+)%\)\. /.exec(b.detail);
          const dark = /The SoC alarm ladder is fully dark: it has no Core to read\. /.test(b.detail);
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
            assert.equal(fact(r, 'Fallback ladder'), `${onCores[1]}% (mean of the pool's Cores listed online)`, where);
            assert.equal(fact(r, 'Alarm ladder reads'), undefined, where);
            assert.equal(b.spokenDetail, `${unread(b.detail)}. The SoC alarm ladder reads the mean of the pool's Cores listed online, ${onCores[1]}%.`, where);
            if (engineReadable) {
              assert.equal(fed.soc, Number(onCores[1]), `the engine was fed the Cores' mean — ${where}`);
              n.engine++;
            }
            n.cores++;
          } else {
            assert.equal(keptPct(r) ?? null, null, where);
            assert.equal(mean, null, where);
            assert.equal(fact(r, 'Fallback ladder'), 'unavailable', where);
            assert.equal(b.spokenDetail, `${unread(b.detail)}. The SoC alarm ladder is dark: it has no Core to read.`, where);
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
