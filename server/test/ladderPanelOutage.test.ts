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
 *
 * Every case drives the REAL store, the REAL ladders and the REAL alert computation over one snapshot
 * (helpers/ladderOutageRig.ts), and reads what the ladder was FED from the baseline its engine saves: the sentence is
 * held against the alarm, not against the code that writes the sentence. One poll is one minute.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rig, core, PANEL, GARAGE, CORE9 } from './helpers/ladderOutageRig.js';

const { socAlarmMessage } = await import('../src/batterySocAlarm.js');

const R20 = socAlarmMessage({ pct: 20, priority: 'medium' });
const LIVE = { panel: 40, cores: core(40) } as const;
const KEPT = (pct: number) => `The SoC alarm ladder is reading the panel's last pool figure (${pct}%), which is not live, so it is not following the pool.`;
const fact = (r: ReturnType<typeof rig>, label: string, sn?: string) => r.blind(sn)?.facts?.find((f) => f.label === label)?.value;
const keptPct = (r: ReturnType<typeof rig>, sn = PANEL) => (r.device(sn) as any)?.projection?.backupBatPercent;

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

test('★★★ in every outage shape, at every poll the alert stands: the figure the sentence gives the ladder is the one its engine was fed', async (t) => {
  const shapes = ['offline', 'replay', 'fails', 'flag', { pool: null }] as const;
  const reached = { kept: 0, cores: 0, dark: 0 };
  for (const shape of shapes) {
    for (const cores of [18, 'offline'] as const) {
      for (const restartAt of [null, 25]) {
        const r = rig(t, { pinOnFile: true });
        await r.polls(6, { panel: 40, cores: core(cores === 'offline' ? 'offline' : 40) });
        await r.polls(18, { panel: 'offline', cores: core(cores) }); // every shape begins as a dark panel: the alarm stands
        for (let m = 0; m < 40; m++) {
          if (restartAt === m) r.restart();
          await r.poll({ panel: shape });
          const b = r.blind();
          if (!b || m % 6 !== 5) continue; // the baseline is saved every five minutes: read it where it is the input of now
          if (restartAt != null && m >= restartAt && m < restartAt + 12) continue; // a new engine holds a far lower figure ten minutes
          const where = `${JSON.stringify(shape)}, Cores ${cores}, restart ${restartAt}, minute ${m}: ${b.detail}`;
          const says = /reading the panel's last pool figure \((\d+)%\)/.exec(b.detail);
          const onCores = /running on the Core-fleet fallback \(mean (\d+)%/.exec(b.detail);
          const fed = r.baseline();
          if (says) {
            assert.equal(keptPct(r), Number(says[1]), where);
            assert.equal(fed.soc, Number(says[1]), `the engine was fed that figure — ${where}`);
            assert.ok(fed.agoMin! <= 5, `and is fed it still — ${where}`);
            reached.kept++;
          } else if (onCores) {
            assert.equal(keptPct(r) ?? null, null, where);
            assert.equal(fed.soc, Number(onCores[1]), `the engine was fed the Cores' mean — ${where}`);
            reached.cores++;
          } else {
            assert.match(b.detail, /fully dark/, where);
            assert.equal(keptPct(r) ?? null, null, where);
            assert.ok(fed.agoMin! > 5, `a dark ladder is fed nothing (baseline ${fed.agoMin} min old) — ${where}`);
            reached.dark++;
          }
        }
      }
    }
  }
  // A sweep proves only the states it reaches: each of the three sentences was held against the engine many times.
  assert.ok(reached.kept >= 20 && reached.cores >= 5 && reached.dark >= 5, JSON.stringify(reached));
});
