/**
 * v1.220.3 — the audible SoC ladder during a PANEL OUTAGE reads a figure that is a reading.
 *
 * THE DEFECT. The store keeps a panel's projection while the panel is listed offline (no quota is asked of an offline
 * device), while its quota fails and while the cloud replays one body. The ladder took the Core fallback only when that
 * projection's pool percent was NULL, so through such an outage it went on reading the kept percent: with the panel
 * dark at 80 % and its Cores falling through 50, 40, 30 and 20 %, no rung sounded, while the reserve-alarm-blind alert
 * (a critical, off-grid) said "The SoC alarm ladder is running on the Core-fleet fallback (mean 18% across reporting
 * Cores)". With no Core reporting the kept percent also kept the ladder's baseline fresh, and the first real reading
 * after the outage was refused for ten minutes as an implausible drop.
 *
 * THE RULE (socLadders.ts panelPoolFigureStale, liveFigure). A panel's figure is fed to its ladder for
 * LADDER_PANEL_STALE_MS (10 min) after the last body that brought new content. After that the ladder reads the mean of
 * the pool's Cores listed online, and nothing when none is (it keeps its armed rungs and its baseline). A body with new
 * content is read on the poll that brings it, as before: the rule never drops a reading, it stops repeating an old one.
 *
 * Every case drives the REAL store, the REAL ladders and the REAL alert computation over one snapshot
 * (helpers/ladderOutageRig.ts): the kept projection, the online flag, the content clocks and the cloud-shadow latch are
 * the store's own. One poll is one minute.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rig, core, PANEL, GARAGE, CORE1, CORE2, CORE3, CORE9, MIN } from './helpers/ladderOutageRig.js';

const { socAlarmMessage, socAlarmAdvisory } = await import('../src/batterySocAlarm.js');
const { panelPoolFigureStale, panelPoolFigureAtMs, panelFigureOwed, gridPassFigure, LADDER_PANEL_STALE_MS } = await import('../src/socLadders.js');

const rung = (pct: number, priority: 'low' | 'medium' | 'critical', name?: string) => socAlarmMessage({ pct, priority }, name);
const R50 = rung(50, 'low');
const R40 = rung(40, 'low');
const R30 = rung(30, 'low');
const R20 = rung(20, 'medium');
const LIVE = { panel: 80, cores: core(80) } as const;
const fallbackLine = (l: string) => l.includes('is not fed to its SoC ladder');

/** The Cores fall one point a poll from `from` to `to`; returns the minute at which each percent was first read. */
async function fall(r: ReturnType<typeof rig>, from: number, to: number, list?: string[]): Promise<Map<number, number>> {
  const at = new Map<number, number>();
  for (let soc = from; soc >= to; soc--) {
    await r.poll({ cores: core(soc, list) });
    at.set(soc, r.minute());
  }
  return at;
}

// ── the defect ───────────────────────────────────────────────────────────────

test('★★★ the panel dark at 80 %, its Cores falling to 18 %: every rung the Cores cross is spoken, once, when they cross it', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'offline' });
  assert.equal((r.device(PANEL) as any).online, false);
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 80, 'the store keeps the last projection of a panel listed offline');
  const at = await fall(r, 79, 18);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [
    [at.get(50), R50], [at.get(40), R40], [at.get(30), R30], [at.get(20), R20],
  ], 'four rungs, each on the poll the Core mean reached it');
  const b = r.blind();
  assert.equal(b?.severity, 'critical');
  assert.match(b!.detail, /The SoC alarm ladder is running on the Core-fleet fallback \(mean 18% across reporting Cores\)\./, 'and what the alert says of the ladder is what the ladder does');
});

test('★★★ the alert first says "running on the Core-fleet fallback" after the ladder has left the kept figure, never before', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  let switchedAt: number | null = null;
  let saidAt: number | null = null;
  for (let i = 0; i < 25; i++) {
    await r.poll({ panel: 'offline', cores: core(70) });
    if (switchedAt == null && r.logs.some(fallbackLine)) switchedAt = r.minute();
    if (saidAt == null && r.blind() != null) saidAt = r.minute();
  }
  assert.equal(switchedAt, 15, 'ten minutes after the last new body (minute 5)');
  assert.equal(saidAt, 20, 'reserve-alarm-blind: fifteen minutes');
  assert.match(r.blind()!.detail, /running on the Core-fleet fallback \(mean 70%/);
  assert.deepEqual(r.logs.filter(fallbackLine), [
    'soc-ladder: House Panel has brought no new pool reading for 10 min or more — its last figure (80%) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online (70.0%)',
  ], 'one line, at the change');
  assert.deepEqual(r.said(), [], 'a ten-point step down crosses no rung');
});

test('★★★ another panel\'s pool: its own ladder leaves its kept figure for its own Cores, and says its name', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 80, garage: 80, cores: { ...core(80), [CORE9]: 80 } });
  await r.polls(12, { garage: 'offline' });
  assert.equal((r.device(GARAGE) as any).projection.backupBatPercent, 80);
  const at = await fall(r, 79, 38, [CORE9]);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [
    [at.get(50), rung(50, 'low', 'Garage Panel')], [at.get(40), rung(40, 'low', 'Garage Panel')],
  ], 'the house pool (live at 80 %) says nothing');
  assert.match(r.blind(GARAGE)!.detail, /Its SoC alarm ladder is running on its own Cores \(mean 38%\)\./);
  assert.equal(r.blind(), undefined);
  assert.equal(r.logs.filter(fallbackLine).length, 1);
  assert.match(r.logs.find(fallbackLine)!, /^soc-ladder: Garage Panel has brought no new pool reading .* the ladder reads the mean of its Cores listed online \(80\.0%\)$/);
});

test('★★★ a frozen feed (the panel listed online, the cloud replaying one body): the same rule', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'replay' });
  assert.equal((r.device(PANEL) as any).online, true);
  assert.notEqual((r.device(PANEL) as any).contentStaleSinceMs, null, 'the cloud-shadow latch is set');
  const at = await fall(r, 79, 38);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[at.get(50), R50], [at.get(40), R40]]);
});

test('★★★ the alarm that stands on a replayed body after the panel\'s flag returns (v1.220.2) says the ladder is on the Cores, and it is', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(25, { panel: 'offline', cores: core(60) });
  assert.ok(r.blind(), 'raised while offline');
  await r.polls(12, { panel: 'replay' }); // listed online again, the cloud serving the body of before the outage
  assert.equal((r.device(PANEL) as any).online, true);
  const at = await fall(r, 59, 38);
  assert.match(r.blind()!.detail, /The SoC alarm ladder is running on the Core-fleet fallback \(mean 38% across reporting Cores\)\./);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[at.get(50), R50], [at.get(40), R40]]);
});

test('★★★ a refreshed body inside a long replay is a reading: read on the poll that brings it, for ten minutes; then the Cores again', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 60, cores: core(60) });
  await r.polls(12, { panel: 'replay' });
  await fall(r, 59, 45);
  assert.deepEqual(r.said(), [R50]);
  await r.poll({ panel: 46 }); // one new body; the cloud-shadow latch holds (its release needs two)
  assert.notEqual((r.device(PANEL) as any).contentStaleSinceMs, null);
  assert.equal(r.logs.at(-1), 'soc-ladder: House Panel has sent a new body — its SoC ladder reads the panel\'s figure again (46%)');
  const readAt = r.minute();
  await r.polls(9, { panel: 'replay', cores: core(41) }); // the Cores move on; the 46 % body is replayed
  assert.equal(r.logs.filter(fallbackLine).length, 1, 'nine minutes: the 46 % is still fed');
  await r.poll();
  assert.equal(r.minute(), readAt + 10);
  assert.equal(r.logs.at(-1), 'soc-ladder: House Panel has brought no new pool reading for 10 min or more — its last figure (46%) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online (41.0%)');
  const at = await fall(r, 40, 38);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(1), [[at.get(40), R40]]);
});

test('control ★★★ no Core reporting and a frozen feed: a refreshed body is read on the poll that brings it, and its rung is spoken then, as before', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 52, cores: core('offline') });
  await r.polls(30, { panel: 'replay' });
  assert.notEqual((r.device(PANEL) as any).contentStaleSinceMs, null, 'latched for twenty minutes and more');
  await r.poll({ panel: 49 });
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[r.minute(), R50]], 'not held back for the latch\'s second body: no later than before this version');
  await r.polls(30, { panel: 'replay' });
  await r.poll({ panel: 39 });
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(1), [[r.minute(), R40]], 'and the next, half an hour on');
});

test('★★★ one refreshed body after a long freeze, then that body replayed, no Core listed online: its rung is spoken when the engine\'s ten-minute hold ends, and only then is the figure withdrawn', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, cores: core('offline') });
  await r.polls(60, { panel: 'replay' }); // an hour of one body: the pool falls unseen
  assert.deepEqual(r.said(), []);
  await r.poll({ panel: 9 });
  const body = r.minute();
  await r.polls(30, { panel: 'replay' }); // and that body is replayed in its turn
  // The store shows its last-good 80 % for ten minutes, then the 9 %; the engine refuses 80 → 9 for ten more. At ten
  // minutes the 9 % is also stale. It was withdrawn on that tick, and nothing was ever said.
  assert.ok(r.logs.some((l) => l.includes('ignoring implausible 80.0→9.0%')), 'the engine did hold the drop');
  assert.deepEqual(r.announced.map((a) => [a.atMin - body, a.message]), [[20, rung(10, 'critical')]], 'the critical rung, on the tick the hold ends: no later than before this version');
  const i = r.logs.findIndex((l) => l.includes('crossed 10% (critical)'));
  assert.deepEqual(r.logs.slice(i + 1).filter(fallbackLine).map((l) => l.replace(/^.*no new pool reading for 10 min or more — /, '')), [
    'its last figure (9%) is not fed to its SoC ladder; none of its Cores is listed online, so the ladder has no figure to read',
  ], 'withdrawn once taken, and said once');
  assert.equal(r.logs.slice(0, i).filter((l) => l.includes('last figure (9%)')).length, 0, 'not before');
});

test('★★★ the same with the Cores reporting: the panel\'s reading is taken first, then the Cores stand in (a reading is never dropped for a stand-in)', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.poll({ panel: 40, cores: core(45) }); // one body 40 points lower, then replayed; the Cores read 45 %
  const body = r.minute();
  await r.polls(25, { panel: 'replay' });
  assert.deepEqual(r.announced.map((a) => [a.atMin - body, a.message]), [[20, R40]], 'the 40 % rung the panel\'s reading crossed (the Cores\' 45 % would have said 50 %)');
  const i = r.logs.findIndex((l) => l.includes('crossed 40%'));
  const standIn = (l: string) => l.replace(/^.*— its last figure /, '').replace(/is not fed to its SoC ladder; /, '');
  assert.deepEqual(r.logs.slice(i + 1).filter(fallbackLine).map(standIn), ['(40%) the ladder reads the mean of its Cores listed online (45.0%)'], 'the Cores stand in for the reading after it is taken');
  // Before it, one tick only: the store's ten-minute hold of its last-good 80 % ends on the poll that figure goes stale,
  // and the tick of a Core's body comes before the panel's. The engine refuses the 45 % as it refuses the 40 %.
  assert.deepEqual(r.logs.slice(0, i).filter(fallbackLine).map(standIn), ['(80%) the ladder reads the mean of its Cores listed online (45.0%)']);
  assert.equal(r.logs.slice(0, i).filter((l) => l.includes('last figure (40%)')).length, 0, 'never for the 40 % before the engine took it');
});

test('★★★ a restart during a frozen feed: the body of before the restart, replayed, is not new content in the new process (the store starts from the witness it saved), and the kept figure is read ten more minutes, not for the whole replay', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(20, { panel: 'replay', cores: core(60) });
  assert.equal(r.logs.filter(fallbackLine).length, 1);
  r.restart();
  await r.polls(9, { panel: 'replay', cores: core(60) });
  assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined, 'the state under test: a body with its witness, and no new content in this process');
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 80, 'the replayed 80 % is what the store holds');
  assert.equal(r.logs.filter(fallbackLine).length, 1, 'the new process reads the replayed 80 %');
  await r.polls(2);
  assert.equal(r.logs.filter(fallbackLine).length, 2, 'ten minutes after the ladder first saw it: the Cores (it was: never, for as long as the replay lasted)');
  assert.match(r.logs.at(-1)!, /its last figure \(80%\) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online \(60\.0%\)$/);
  // And the alarm follows the Cores down from there, with the panel still replaying its 80 %.
  const before = r.said().length;
  for (let pct = 59; pct >= 49; pct -= 2) await r.poll({ panel: 'replay', cores: core(pct) });
  assert.deepEqual(r.said().slice(before), [R50], 'the 50 % rung sounds on the Cores');
});

test('★★★ dark across a restart, then the flag returns with the body of before it: the ladder stays on the Cores, nothing re-arms, and each rung is spoken when the Cores cross it', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(20, { panel: 'offline', cores: core(60) });
  r.restart();
  await fall(r, 59, 38); // the panel still dark: no projection in the new process, the pool-null fallback
  assert.deepEqual(r.said(), [R50, R40]);
  const before = r.logs.length;
  await r.poll({ panel: 'replay', cores: core(37) }); // listed online again, with its body of before the outage
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 80, 'the store holds the replayed 80 %');
  assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined, 'and it is not new content in this process');
  assert.match(r.logs.slice(before).find(fallbackLine) ?? '', /its last figure \(80%\) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online \(3[78]\.0%\)$/, 'on that very poll (the tick of the panel\'s body comes before the Cores\' bodies of the same poll; counted from the ladder\'s first sight of the figure, the replayed 80 % was fed for ten minutes)');
  const at = await fall(r, 36, 18);
  assert.deepEqual(r.said(), [R50, R40, R30, R20], 'nothing re-armed, nothing spoken twice');
  assert.equal(r.baseline().soc! <= 20, true, `the ladder's baseline is the Cores' (${r.baseline().soc}), never the replayed 80 %`);
  assert.deepEqual(r.announced.slice(2).map((a) => a.atMin), [at.get(30), at.get(20)], '30 % and 20 % at the minute the Cores read them');
  assert.match(r.blind()!.detail ?? '', /running on the Core-fleet fallback \(mean 18%/, 'and what the standing alarm says of the ladder is true');
});

test('★★ a restart during a frozen feed, no Core listed online: after the ten minutes the ladder is fed nothing, and the first new body is read at once', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, cores: core('offline') });
  for (let pct = 79; pct >= 52; pct--) await r.poll({ panel: pct });
  await r.polls(20, { panel: 'replay' });
  r.restart();
  await r.polls(12, { panel: 'replay' });
  assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined, 'no new content in this process');
  assert.match(r.logs.filter(fallbackLine).at(-1)!, /its last figure \(52%\) is not fed to its SoC ladder/, 'the frozen figure is left after ten minutes in the new process too');
  assert.deepEqual(r.said(), [], 'nothing was crossed on the panel, and nothing is spoken on a figure that is not a reading');
  await r.poll({ panel: 50 });
  assert.equal(typeof (r.device(PANEL) as any).contentNewAtMs, 'number', 'a new body: the clock is set');
  assert.deepEqual(r.said(), [R50], 'the first reading after the outage is spoken at once');
});

test('★ a limit that is the store\'s, not the ladder\'s: after a frozen feed the store holds its last-good figure ten minutes against a first live body 25 points lower, and the ladder reads what the store shows', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'replay' });
  await fall(r, 79, 46);
  assert.deepEqual(r.said(), [R50], 'spoken on the Cores, during the freeze');
  await r.poll({ panel: 46 }); // the panel is live again, and right
  const back = r.minute();
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 80, 'ecoflow/project.ts backupPoolWithGraceHold: a replayed body kept its baseline fresh');
  assert.equal(r.logs.at(-1), 'soc-ladder: House Panel has sent a new body — its SoC ladder reads the panel\'s figure again (80%)');
  await r.polls(25, { panel: 46 });
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 46);
  assert.deepEqual(r.said(), [R50, R50], '50 % a second time, once the store and then the engine have let the 46 % through');
  assert.ok(r.announced[1].atMin <= back + 21, `no later than before this version (minute ${r.announced[1].atMin}, the panel was back at ${back})`);
});

// ── neither source live ──────────────────────────────────────────────────────

test('★★★ no Core reporting either: the ladder is fed nothing, the alert says it is dark, and the first reading after the outage is spoken at once', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(300, { panel: 'offline', cores: core('offline') });
  assert.deepEqual(r.said(), []);
  assert.match(r.blind()!.detail, /No home Core is reporting either — the SoC alarm ladder is fully dark\./);
  assert.deepEqual(r.logs.filter(fallbackLine), [
    'soc-ladder: House Panel has brought no new pool reading for 10 min or more — its last figure (80%) is not fed to its SoC ladder; none of its Cores is listed online, so the ladder has no figure to read',
  ]);
  const b = r.baseline();
  assert.equal(b.soc, 80);
  assert.ok(b.agoMin! >= 290, `the kept figure stopped refreshing the baseline (last honoured ${b.agoMin} min ago)`);
  await r.poll({ panel: 45 });
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[r.minute(), R50]], 'on the poll that brought it (it was refused for ten minutes as an implausible drop from a baseline the kept figure held fresh)');
  assert.ok(!r.logs.some((l) => l.includes('ignoring implausible')));
  assert.equal(r.logs.at(-1), 'battery-soc-alarm: crossed 50% (low) — SoC 45.0%');
  assert.ok(r.logs.includes('soc-ladder: House Panel has sent a new body — its SoC ladder reads the panel\'s figure again (45%)'));
});

test('★★★ every Core drops out while the ladder is on them: the kept 80 % does not come back, no rung is re-armed, the next one is spoken at once', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'offline' });
  await fall(r, 79, 39);
  assert.deepEqual(r.said(), [R50, R40]);
  await r.polls(30, { cores: core('offline') });
  assert.deepEqual(r.baseline().armed, { 50: false, 40: false, 30: true, 20: true, 15: true, 10: true, 8: true, 4: true, 2: true }, 'the armed rungs are as the Cores left them');
  assert.ok(r.baseline().soc! <= 40, 'and so is the baseline (the file is written at a crossing: 40 %)');
  assert.match(r.blind()!.detail, /fully dark/);
  await r.poll({ cores: { [CORE1]: 39 } }); // one Core back
  await r.polls(2);
  assert.deepEqual(r.said(), [R50, R40], '50 % and 40 % are not spoken again');
  const at = await fall(r, 38, 29, [CORE1]);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(2), [[at.get(30), R30]]);
  assert.ok(!r.logs.some((l) => l.includes('ignoring implausible')));
  assert.deepEqual(r.logs.filter(fallbackLine).map((l) => l.replace(/^.*SoC ladder; /, '')), [
    'the ladder reads the mean of its Cores listed online (80.0%)',
    'none of its Cores is listed online, so the ladder has no figure to read',
    'the ladder reads the mean of its Cores listed online (39.0%)',
  ]);
});

// ── the moment the source changes ────────────────────────────────────────────

test('★★ the Cores come back far below the kept figure (80 % kept, a 40 % mean): one announcement of the lowest rung crossed, after the ten-minute plausibility hold, not a burst', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(8, { panel: 'offline' }); // the kept figure is still fed (under ten minutes)
  const before = r.minute();
  await r.polls(12, { cores: core(40) });
  assert.deepEqual(r.said(), [R40], 'once, the 40 % rung; 50 % is folded into it');
  const when = r.announced[0].atMin;
  assert.ok(when > before + 2 && when <= before + 12, `the engine's own guard holds a 40-point single step for ten minutes (spoken at minute ${when}, the step was at ${before + 1})`);
  assert.ok(r.logs.some((l) => l.includes('ignoring implausible 80.0→40.0% single-tick drop')));
  assert.ok(r.logs.some((l) => l.includes('collapsed 2 same-tick crossings: 50%(low)/40%(low) → announce 40%(low)')));
});

test('★★ the panel returns with a real reading: above the Cores by less than the re-arm margin it is silent; lower, it speaks the rung the Cores had not reached', async (t) => {
  const up = rig(t);
  await up.polls(6, LIVE);
  await up.polls(12, { panel: 'offline' });
  await fall(up, 79, 39);
  await up.poll({ panel: 41 });
  await up.polls(3, { panel: 40 });
  assert.deepEqual(up.said(), [R50, R40], '41 % then 40 % from the panel: 40 % was spoken on the Cores and is not re-armed (it re-arms at 42 %)');
  assert.ok(up.logs.includes('soc-ladder: House Panel has sent a new body — its SoC ladder reads the panel\'s figure again (41%)'));
  assert.equal(up.blind(), undefined);

  const down = rig(t);
  await down.polls(6, LIVE);
  await down.polls(12, { panel: 'offline' });
  await fall(down, 79, 41);
  assert.deepEqual(down.said(), [R50]);
  await down.poll({ panel: 36 });
  assert.deepEqual(down.announced.map((a) => [a.atMin, a.message]), [[down.announced[0].atMin, R50], [down.minute(), R40]], 'the panel reads 36 %: 40 % is spoken on that poll');
});

test('★★ a return two points or more above a rung the Cores crossed re-arms it, and it is spoken again when the pool reaches it', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'offline' });
  await fall(r, 79, 39);
  await r.poll({ panel: 43 });
  assert.equal(r.baseline().armed['40'], true);
  await r.polls(2, { panel: 40 });
  assert.deepEqual(r.said(), [R50, R40, R40], 'a repeat, not a miss: the two sources disagreed by four points');
});

test('★★★ the panel\'s online flag comes back with no body, then with the body of before the outage: the ladder stays on the Cores', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'offline' });
  await fall(r, 79, 39);
  assert.deepEqual(r.said(), [R50, R40]);
  await r.polls(2, { panel: 'flag' });
  assert.equal((r.device(PANEL) as any).online, true);
  await r.polls(3, { panel: 'replay' }); // the cloud serves the 80 % body again; not latched yet
  assert.equal((r.device(PANEL) as any).contentStaleSinceMs ?? null, null);
  assert.deepEqual(r.baseline().armed, { 50: false, 40: false, 30: true, 20: true, 15: true, 10: true, 8: true, 4: true, 2: true }, 'the kept 80 % was not fed: nothing re-armed');
  const at = await fall(r, 38, 29);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(2), [[at.get(30), R30]]);
  assert.equal(r.logs.filter((l) => l.includes('reads the panel again')).length, 0);
});

test('★★ a Core dropping out moves the mean: a rung can sound on the Cores still reporting (the fallback is their mean, not the pool\'s)', async (t) => {
  const r = rig(t);
  const spread = { [CORE1]: 56, [CORE2]: 51, [CORE3]: 49 }; // the pool of 2026-10-12 as socLadderBootHydration.test.ts has it: mean 52, the panel's figure 52
  await r.polls(6, { panel: 52, cores: spread });
  await r.polls(12, { panel: 'offline' });
  assert.deepEqual(r.said(), [], 'all three reporting: the mean is the pool\'s figure');
  await r.poll({ cores: { [CORE1]: 'offline' } }); // the fullest Core drops out: the mean of the other two is 50
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[r.minute(), R50]], '50 % is spoken with the pool at 52 %: two points early');
  await r.poll({ cores: { [CORE1]: 56 } }); // back: 52 again, which re-arms the rung (the margin is two points)
  await r.poll({ cores: { [CORE1]: 'offline' } });
  assert.deepEqual(r.said(), [R50, R50], 'and a Core that comes and goes can repeat it: a repeat, never a miss');
});

// ── a restart during the outage ──────────────────────────────────────────────

test('★★★ a restart during the outage: no rung already spoken on the Cores is spoken again, and the next is spoken when crossed', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'offline' });
  await fall(r, 79, 38);
  assert.deepEqual(r.said(), [R50, R40]);
  r.restart();
  await r.polls(15, { panel: 'offline', cores: core(38) });
  assert.equal((r.device(PANEL) as any).projection, undefined, 'a panel offline since the restart has no projection: the fallback is the pool-null one, as before');
  assert.deepEqual(r.said(), [R50, R40], 'nothing is spoken again (it was: the first rung of the outage, after the restart)');
  assert.ok(!r.logs.some((l) => l.includes('ignoring implausible')));
  const at = await fall(r, 37, 29);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(2), [[at.get(30), R30]]);
});

test('★★★ a restart during the outage, then the flag returns with the body of before it: a ladder that has run without the panel\'s figure does not go back to one that carries nothing new', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, LIVE);
  await r.polls(25, { panel: 'offline', cores: core(60) });
  r.restart();
  await r.polls(3, { panel: 'offline', cores: core(60) });
  await fall(r, 59, 38);
  assert.deepEqual(r.said(), [R50, R40], 'the new process is on the Cores (the panel has no projection in it)');
  assert.equal((r.device(PANEL) as any).housePanel, true, 'the house panel, from the pin on file');
  assert.ok(r.blind(), 'and the alarm stands again');
  const armed = { 50: false, 40: false, 30: true, 20: true, 15: true, 10: true, 8: true, 4: true, 2: true };
  assert.deepEqual(r.baseline().armed, armed);
  await r.poll({ panel: 'replay', cores: core(37) }); // listed online again: the 80 % body of before the outage, byte for byte
  assert.equal((r.device(PANEL) as any).online, true);
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 80, 'the store holds the replayed 80 %');
  assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined, 'the state under test: no new content in this process');
  assert.equal(r.logs.filter(fallbackLine).at(-1), 'soc-ladder: House Panel has brought no new pool reading since the restart — its last figure (80%) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online (38.0%)', 'left on the poll that brings it (it was: read for ten minutes)');
  const at = await fall(r, 36, 18);
  assert.deepEqual(r.baseline().armed, { ...armed, 30: false, 20: false }, 'the replayed 80 % re-armed nothing');
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(2), [[at.get(30), R30], [at.get(20), R20]], 'each rung on the poll the Cores reached it (it was: the 30 % rung never, the 20 % rung three minutes late)');
  assert.match(r.blind()!.detail, /The SoC alarm ladder is running on the Core-fleet fallback \(mean 18% across reporting Cores\)\./, 'and what the alert says of the ladder is what the ladder does');
  assert.ok(!r.logs.some((l) => l.includes('ignoring implausible')), 'the baseline never went back to 80 %');
  assert.equal(r.logs.filter((l) => l.includes('figure again')).length, 0);
  // A body with new content is a reading, and is read on the poll that brings it.
  await r.poll({ panel: 79 });
  assert.equal(typeof (r.device(PANEL) as any).contentNewAtMs, 'number');
  assert.equal(r.logs.at(-1), 'soc-ladder: House Panel has sent a new body — its SoC ladder reads the panel\'s figure again (79%)');
});

test('★★★ and when the flag returns in the first minutes of the new process (a restart three polls before it): the same, the ladder had already run without the figure', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'offline', cores: core(60) });
  await fall(r, 59, 38);
  assert.deepEqual(r.said(), [R50, R40]);
  r.restart();
  await fall(r, 37, 35); // three polls of the new process, the panel still listed offline
  await r.poll({ panel: 'replay', cores: core(34) });
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 80);
  assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined);
  const at = await fall(r, 33, 18);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(2), [[at.get(30), R30], [at.get(20), R20]], 'it was: the 30 % rung never, and the 20 % rung minutes late, after the engine\'s hold of a drop from a re-fed 80 %');
  assert.deepEqual(r.baseline().armed, { 50: false, 40: false, 30: false, 20: false, 15: true, 10: true, 8: true, 4: true, 2: true });
  assert.ok(!r.logs.some((l) => l.includes('ignoring implausible')));
});

test('★★★ a second restart in one outage (the dark panel\'s onset is on file, so its alarm stands from the second poll) and the flag back three polls later with the body of before the outage: what the alarm says of the ladder is true at every poll', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-outage-carry-'));
  process.env.POOL_UNKNOWN_PATH = join(dir, 'pool-unknown.json'); // read by each store of this test at its start
  t.after(() => { delete process.env.POOL_UNKNOWN_PATH; rmSync(dir, { recursive: true, force: true }); });
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'offline', cores: core(60) });
  r.restart();
  await r.polls(3);
  await fall(r, 59, 38); // the second process: the alarm stands from the panel's first listing, and its onset is saved
  assert.deepEqual(r.said(), [R50, R40]);
  assert.ok(r.blind());
  r.restart();
  await fall(r, 37, 36);
  assert.match(r.blind()?.detail ?? '', /running on the Core-fleet fallback \(mean 36%/, 'the third process: the alarm stands at its second poll, on the onset carried');
  const at = new Map<number, number>();
  for (let soc = 35; soc >= 18; soc--) {
    await r.poll({ panel: 'replay', cores: core(soc) });
    at.set(soc, r.minute());
    assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined);
    assert.match(r.blind()?.detail ?? '', new RegExp(`running on the Core-fleet fallback \\(mean ${soc}%`), `Cores at ${soc} %: the alarm stands (a replayed body is not a reading)`);
    assert.notEqual(r.baseline().soc, 80, `Cores at ${soc} %: and the ladder is on the Cores, as it says (it was: fed the replayed 80 % until minute ten)`);
  }
  assert.deepEqual(r.announced.slice(2).map((a) => [a.atMin, a.message]), [[at.get(30), R30], [at.get(20), R20]], '30 % and 20 % on the poll the Cores read them');
  assert.deepEqual([r.baseline().armed['50'], r.baseline().armed['40']], [false, false], 'nothing re-armed');
});

test('★★★ the same with no Core listed online: the replayed figure is not fed (the baseline keeps its age), and the first new body is spoken at once', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, cores: core('offline') });
  for (let pct = 79; pct >= 52; pct--) await r.poll({ panel: pct });
  await r.polls(12, { panel: 'offline' });
  r.restart();
  await r.polls(25, { panel: 'offline' });
  assert.match(r.blind()!.detail, /No home Core is reporting either — the SoC alarm ladder is fully dark\./);
  const ago = r.baseline().agoMin!;
  await r.polls(8, { panel: 'replay' });
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, 52);
  assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined);
  assert.deepEqual([r.baseline().soc, r.baseline().agoMin], [52, ago + 8], 'not fed: the baseline is as old as the last reading (it was: refreshed for ten minutes)');
  assert.deepEqual(r.logs.filter(fallbackLine).slice(-1), ['soc-ladder: House Panel has brought no new pool reading since the restart — its last figure (52%) is not fed to its SoC ladder; none of its Cores is listed online, so the ladder has no figure to read']);
  assert.match(r.blind()!.detail, /No home Core is reporting either — the SoC alarm ladder is fully dark\./, 'and the alert says what the ladder does');
  await r.poll({ panel: 49 });
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[r.minute(), R50]], 'the first reading after the outage is spoken on the poll that brings it');
});

test('★★★ the same for another panel\'s pool: dark since the restart, the body of before it does not take its ladder back', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 80, garage: 80, cores: { ...core(80), [CORE9]: 80 } });
  await r.polls(12, { garage: 'offline' });
  await fall(r, 79, 38, [CORE9]);
  assert.deepEqual(r.said(), [rung(50, 'low', 'Garage Panel'), rung(40, 'low', 'Garage Panel')]);
  r.restart();
  await r.polls(3, { garage: 'offline' }); // no projection in the new process: its ladder runs without the panel's figure
  assert.equal((r.device(GARAGE) as any).projection, undefined);
  await r.poll({ garage: 'replay', cores: { [CORE9]: 37 } });
  assert.equal((r.device(GARAGE) as any).projection.backupBatPercent, 80);
  assert.equal((r.device(GARAGE) as any).contentNewAtMs, undefined);
  assert.match(r.logs.filter(fallbackLine).at(-1)!, /^soc-ladder: Garage Panel has brought no new pool reading since the restart — its last figure \(80%\) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online \(3[78]\.0%\)$/);
  const at = await fall(r, 36, 29, [CORE9]);
  assert.deepEqual(r.baseline(GARAGE).armed, { 50: false, 40: false, 30: false, 20: true, 15: true, 10: true, 8: true, 4: true, 2: true }, 'the replayed 80 % re-armed nothing');
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]).slice(2), [[at.get(30), rung(30, 'low', 'Garage Panel')]]);
});

test('control ★★ another panel\'s first figure in a process keeps its ten minutes too', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 80, garage: 80, cores: { ...core(80), [CORE9]: 80 } });
  await r.polls(3, { garage: 'replay', cores: { [CORE9]: 79 } });
  r.restart();
  await r.polls(9, { garage: 'replay' });
  assert.equal((r.device(GARAGE) as any).contentNewAtMs, undefined);
  assert.equal(r.logs.filter(fallbackLine).length, 0, 'read');
  await r.polls(2);
  assert.match(r.logs.filter(fallbackLine).at(-1)!, /^soc-ladder: Garage Panel has brought no new pool reading since the restart — its last figure \(80%\) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online \(79\.0%\)$/);
});

test('control ★★ the first figure a process\'s ladder is fed keeps its ten minutes: a body that may be a minute old is not left at once', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(3, { panel: 'replay', cores: core(79) });
  r.restart();
  await r.polls(9, { panel: 'replay', cores: core(79) });
  assert.equal((r.device(PANEL) as any).contentNewAtMs, undefined);
  assert.equal(r.logs.filter(fallbackLine).length, 0, 'read: a body that may be a minute old is not left at once');
  await r.polls(2);
  assert.equal(r.logs.filter(fallbackLine).at(-1), 'soc-ladder: House Panel has brought no new pool reading since the restart — its last figure (80%) is not fed to its SoC ladder; the ladder reads the mean of its Cores listed online (79.0%)');
});

// ── a grid drop with no live figure ──────────────────────────────────────────

test('★★★ a grid drop while neither source is live is judged on the last figure the ladder READ, not skipped and not on the kept one', async (t) => {
  let backstopping = true;
  const r = rig(t, { grid: () => ({ backstopping }) });
  await r.polls(6, { panel: 30, cores: core(30) });
  await r.polls(12, { panel: 'offline' });
  await fall(r, 29, 9);
  assert.deepEqual(r.said().slice(-1), [socAlarmAdvisory(10, undefined, undefined)], 'on the grid, 10 % is a calm advisory');
  await r.polls(20, { cores: core('offline') }); // the Cores go dark at 9 %; the panel still holds 30 %
  const before = r.said().length;
  backstopping = false;
  await r.poll();
  assert.deepEqual(r.said().slice(before), [rung(10, 'critical')], 'the true priority, once: the last reading was 9 %');
  await r.polls(3);
  assert.equal(r.said().length, before + 1);
});

test('★★★ a change of source is not a climb: the 10 % advisory spoken on the panel is still owed its critical when the grid drops with the Cores\' mean a fraction above the rung', async (t) => {
  let backstopping = true;
  const r = rig(t, { grid: () => ({ backstopping }) });
  const cores = { [CORE1]: 10, [CORE2]: 10, [CORE3]: 12 }; // mean 10.7: above the rung, below its re-arm at 12
  await r.polls(6, { panel: 12, cores: { [CORE1]: 12, [CORE2]: 12, [CORE3]: 14 } });
  await r.polls(3, { panel: 10, cores });
  assert.deepEqual(r.said(), [socAlarmAdvisory(10, undefined, undefined)], 'on the grid, 10 % is a calm advisory');
  await r.polls(14, { panel: 'offline', cores }); // ten minutes in, the ladder reads the mean of the Cores: 10.7 %
  assert.match(r.logs.filter(fallbackLine).at(-1)!, /the ladder reads the mean of its Cores listed online \(10\.7%\)$/);
  backstopping = false;
  await r.poll();
  assert.deepEqual(r.said().slice(1), [rung(10, 'critical')], 'the true priority at the grid drop, as the version before spoke it');
  await r.polls(3);
  assert.equal(r.said().length, 2, 'once');
});

test('★★★ and the other way: an advisory spoken on the Cores\' mean during a freeze is still owed its critical when the panel is read again a point above the rung', async (t) => {
  let backstopping = true;
  const r = rig(t, { grid: () => ({ backstopping }) });
  await r.polls(6, { panel: 12, cores: core(12) });
  await r.polls(2, { panel: 11, cores: core(11) });
  await r.polls(12, { panel: 'replay' });
  await r.polls(2, { cores: core(10) }); // the pool crosses 10 % on the Cores, the grid available
  assert.deepEqual(r.said(), [socAlarmAdvisory(10, undefined, undefined)]);
  await r.polls(3, { panel: 11 }); // a new body: the panel is read again, at 11 %; the rung re-arms at 12
  backstopping = false;
  await r.poll();
  assert.deepEqual(r.said().slice(1), [rung(10, 'critical')], 'not lost to the step from 10 % to 11 %');
});

test('★★ a band the pool has climbed out of is forgotten whichever figure is read: the rung re-armed on the figure fed', async (t) => {
  let backstopping = true;
  const r = rig(t, { grid: () => ({ backstopping }) });
  await r.polls(6, { panel: 12, cores: core(12) });
  await r.polls(3, { panel: 10, cores: core(10) });
  assert.deepEqual(r.said(), [socAlarmAdvisory(10, undefined, undefined)]);
  await r.polls(12, { panel: 'offline' }); // the panel keeps its 10 %
  for (let v = 11; v <= 30; v++) await r.poll({ cores: core(v) }); // the pool recharges on the grid, read on the Cores
  backstopping = false;
  await r.polls(3);
  assert.equal(r.said().length, 1, 'the kept 10 % of a dark panel is not a reading: nothing is spoken at the grid drop');
});

test('★★★ a change of source is not a climb for another panel\'s pool either: its 10 % advisory is still owed its critical when its own grid drops', async (t) => {
  let backstopping = true;
  const r = rig(t, { garage: true, grid: (sn) => ({ backstopping: sn === GARAGE ? backstopping : false }) });
  await r.polls(6, { panel: 80, garage: 12, cores: { ...core(80), [CORE9]: 12 } });
  await r.polls(3, { garage: 10, cores: { [CORE9]: 11 } }); // its panel reads 10 %, its Core 11 %: above the rung, below its re-arm at 12
  assert.deepEqual(r.said(), [socAlarmAdvisory(10, 'Garage Panel', undefined)], 'on its grid, 10 % is a calm advisory');
  await r.polls(14, { garage: 'offline' }); // ten minutes in, its ladder reads its own Core
  assert.match(r.logs.filter(fallbackLine).at(-1)!, /^soc-ladder: Garage Panel .* the ladder reads the mean of its Cores listed online \(11\.0%\)$/);
  backstopping = false;
  await r.poll();
  assert.deepEqual(r.said().slice(1), [rung(10, 'critical', 'Garage Panel')], 'the true priority at the grid drop');
  await r.polls(3);
  assert.equal(r.said().length, 2, 'once');
});

test('gridPassFigure: one figure, or the other not lower, is the figure fed; a lower other is judged, after the bands whose rung re-armed are dropped', () => {
  const armed = (off: number[]) => Object.fromEntries([50, 40, 30, 20, 15, 10, 8, 4, 2].map((p) => [p, !off.includes(p)])) as Record<number, boolean>;
  const rec = (...pcts: number[]) => new Map(pcts.map((p) => [p, 'critical' as const]));
  let d = rec(10);
  assert.equal(gridPassFigure(d, 10.7, null, armed([10])), 10.7, 'no other figure');
  assert.equal(gridPassFigure(d, 10.7, 10.7, armed([10])), 10.7, 'equal');
  assert.equal(gridPassFigure(d, 10, 10.7, armed([10])), 10, 'the other higher: the figure fed');
  assert.equal(gridPassFigure(d, null, 10, armed([10])), null, 'nothing fed');
  assert.deepEqual([...d.keys()], [10], 'and nothing dropped by any of them');
  assert.equal(gridPassFigure(d, 10.7, 10, armed([10])), 10, 'the other lower: judged on it');
  assert.deepEqual([...d.keys()], [10], 'the rung still disarmed: kept');
  assert.equal(gridPassFigure(d, 12, 10, armed([])), 10);
  assert.deepEqual([...d.keys()], [], 're-armed on the figure fed: climbed out');
  d = rec(10, 8);
  assert.equal(gridPassFigure(d, 11, 7, armed([8])), 7);
  assert.deepEqual([...d.keys()], [8], 'only the band the fed figure is above, and only once its rung is armed');
  assert.equal(gridPassFigure(new Map(), 30, 9, armed([])), 30, 'no band on record: the figure fed');
});

test('★★★ the same for another panel\'s pool', async (t) => {
  let backstopping = true;
  const r = rig(t, { garage: true, grid: (sn) => ({ backstopping: sn === GARAGE ? backstopping : false }) });
  await r.polls(6, { panel: 80, garage: 30, cores: { ...core(80), [CORE9]: 30 } });
  await r.polls(12, { garage: 'offline' });
  await fall(r, 29, 9, [CORE9]);
  assert.deepEqual(r.said().slice(-1), [socAlarmAdvisory(10, 'Garage Panel', undefined)]);
  await r.polls(20, { cores: { [CORE9]: 'offline' } });
  const before = r.said().length;
  backstopping = false;
  await r.poll();
  assert.deepEqual(r.said().slice(before), [rung(10, 'critical', 'Garage Panel')]);
});

test('control: a pool that reads NULL with no Core listed online: a grid drop says nothing, as before (the rule is for a stale figure only)', async (t) => {
  let backstopping = true;
  const r = rig(t, { grid: () => ({ backstopping }) });
  await r.polls(6, { panel: 30, cores: core(30) });
  for (let pct = 29; pct >= 9; pct--) await r.poll({ panel: pct, cores: core(pct) });
  assert.deepEqual(r.said().slice(-1), [socAlarmAdvisory(10, undefined, undefined)]);
  await r.polls(20, { panel: { pool: null }, cores: core('offline') });
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, null);
  const before = r.said().length;
  backstopping = false;
  await r.polls(3);
  assert.equal(r.said().length, before);
  await r.poll({ panel: 9 }); // the pool is read again, still inside the band: now it is spoken at its true priority
  assert.deepEqual(r.said().slice(before), [rung(10, 'critical')]);
});

test('control: with nothing downgraded, a grid drop with no live figure says nothing', async (t) => {
  let backstopping = true;
  const r = rig(t, { grid: () => ({ backstopping }) });
  await r.polls(6, { panel: 45, cores: core(45) });
  await r.polls(40, { panel: 'offline', cores: core('offline') });
  backstopping = false;
  await r.polls(3);
  assert.deepEqual(r.said(), []);
});

// ── controls: what was right before is unchanged ─────────────────────────────

test('control: a panel that reports is read, whatever its Cores say', async (t) => {
  const r = rig(t);
  await r.polls(30, { panel: 52, cores: core(38) });
  assert.deepEqual(r.said(), [], 'thirty minutes of live bodies at 52 %: the Cores\' 38 % is never read');
  await r.poll({ panel: 51 });
  await r.poll({ panel: 49 });
  assert.deepEqual(r.said(), [R50], 'and the panel\'s own crossing is spoken');
  assert.equal(r.logs.filter(fallbackLine).length, 0);
});

test('control: eight minutes without a new body change nothing (an offline blip, a short replay, a failing quota)', async (t) => {
  for (const how of ['offline', 'replay', 'fails'] as const) {
    const r = rig(t);
    await r.polls(6, { panel: 52, cores: core(48) });
    await r.polls(7, { panel: how }); // the next body lands eight minutes after the last new one; a replay's latch is released a poll later
    await r.polls(6, { panel: 52 });
    assert.deepEqual(r.said(), [], `${how}: the Core mean (48 %) was never fed, so 50 % is not spoken with the pool at 52 %`);
    assert.equal(r.logs.filter(fallbackLine).length, 0, how);
  }
});

test('control: a pool that reads NULL takes the fallback as before, without the ten minutes', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 52, cores: core(52) });
  await r.polls(4, { panel: { pool: null }, cores: core(51) }); // past the store's three-minute grace hold
  assert.equal((r.device(PANEL) as any).projection.backupBatPercent, null);
  await r.poll({ cores: core(49) });
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[r.minute(), R50]]);
  assert.equal(r.logs.filter(fallbackLine).length, 0, 'no kept figure was withheld');
});

test('★★ a quota that fails for longer than ten minutes while the panel stays listed online: the same rule (the kept figure is as old)', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(12, { panel: 'fails' });
  const at = await fall(r, 79, 49);
  assert.deepEqual(r.announced.map((a) => [a.atMin, a.message]), [[at.get(50), R50]]);
  assert.equal(r.blind(), undefined, 'reserve-alarm-blind does not stand for a panel listed online with a pool figure; the stale and telemetry-blind alerts do');
});

// ── the rule itself ──────────────────────────────────────────────────────────

test('panelPoolFigureStale: ten minutes from the last new body; a body with no witness from its arrival; the latch is not the clock; an unknown clock is not stale', () => {
  const now = 10_000_000_000;
  const withWitness = { kind: 'shp2', backupBatPercent: 80, circuits: [{ ch: 1, watts: 100 }] };
  const noWitness = { kind: 'shp2', backupBatPercent: 80 };
  const p = (o: object) => o as never;
  assert.equal(LADDER_PANEL_STALE_MS, 10 * MIN);
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, contentNewAtMs: now - 10 * MIN + 1, lastQuotaAtMs: now }), now), false);
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, contentNewAtMs: now - 10 * MIN, lastQuotaAtMs: now }), now), true, 'a replayed body just arrived (lastQuotaAtMs) does not make it a reading');
  assert.equal(panelPoolFigureStale(p({ projection: noWitness, contentNewAtMs: now - 60 * MIN, lastQuotaAtMs: now - 9 * MIN }), now), false, 'no witness: the body is believed');
  assert.equal(panelPoolFigureStale(p({ projection: noWitness, lastQuotaAtMs: now - 10 * MIN }), now), true);
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, contentNewAtMs: now - MIN, contentStaleSinceMs: now - 60 * MIN }), now), false, 'latched an hour, a new body a minute ago: that body is a reading');
  assert.equal(panelPoolFigureStale(p({ projection: withWitness }), now), false, 'no clock (a device object built by hand): read as before');
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, contentNewAtMs: 0, lastQuotaAtMs: 0 }), now), false);
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, contentNewAtMs: now - 3 * MIN }), now, 2 * MIN), true, 'the bound is a parameter');
  // A body with its witness and no new-content clock (nothing new in this process): counted from when the ladder first saw it so.
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, lastQuotaAtMs: now }), now, LADDER_PANEL_STALE_MS, now - 10 * MIN), true, 'ten minutes with nothing new since the start: not a reading');
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, lastQuotaAtMs: now }), now, LADDER_PANEL_STALE_MS, now - 10 * MIN + 1), false);
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, contentNewAtMs: now - MIN }), now, LADDER_PANEL_STALE_MS, now - 60 * MIN), false, 'a new body since: its clock is the one read');
  assert.equal(panelPoolFigureStale(p({ projection: noWitness, lastQuotaAtMs: now - MIN }), now, LADDER_PANEL_STALE_MS, now - 60 * MIN), false, 'no witness: the body is believed, whatever the start');
  assert.equal(panelPoolFigureStale(p({ projection: withWitness, lastQuotaAtMs: now }), now, LADDER_PANEL_STALE_MS, 0), false, 'a start clock of zero is no clock');
});

test('★★★ Cores listed online whose quotas fail (their kept 80 % is the stand-in), and ONE body from the panel, 50 points lower: its rung is spoken once the engine takes it', async (t) => {
  const r = rig(t);
  await r.polls(6, LIVE);
  await r.polls(30, { panel: 'offline', cores: core('fails') }); // the ladder reads the Cores' kept figures: 80 %
  await r.poll({ panel: 30 }); // one body; the device list's tick of this poll read the Cores' 80 % first
  const body = r.minute();
  await r.polls(14, { panel: 'offline' });
  assert.deepEqual(r.said(), [R30], 'spoken, on the panel\'s own figure (the 50 % and 40 % rungs fold into it)');
  assert.equal(r.announced[0].atMin - body <= 11, true, `no later than the version before (${r.announced[0].atMin - body} min after the body)`);
  assert.match(r.logs.filter(fallbackLine).at(-1)!, /its last figure \(30%\) is not fed to its SoC ladder/, 'and withdrawn once taken');
});

test('★★★ the grid refresh a tick awaits answers AFTER the panel\'s body of the same poll: the reading of the device list\'s tick is still the earlier one, and one refreshed body is spoken', async (t) => {
  const r = rig(t, { bodiesAfterMs: 300 });
  await r.polls(6, { panel: 80, cores: core('offline') });
  await r.polls(30, { panel: 'replay' });
  await r.poll({ panel: 9 }); // one refreshed body; the store shows its last-good 80 % for ten minutes, then the 9 %
  const body = r.minute();
  await r.polls(25, { panel: 'replay' });
  assert.deepEqual(r.said(), [rung(10, 'critical')], 'spoken (the engine was fed the kept 80 % of that poll\'s device list AFTER the 9 % had landed)');
  assert.equal(r.announced[0].atMin - body <= 21, true, `no later than the version before (${r.announced[0].atMin - body} min after the body)`);
});

test('★★★ the same order of feeds for another panel\'s pool: its one refreshed body is spoken, on its own ladder', async (t) => {
  const r = rig(t, { garage: true, bodiesAfterMs: 300 });
  await r.polls(6, { panel: 80, garage: 80, cores: { ...core(80), [CORE9]: 'offline' } });
  await r.polls(30, { garage: 'replay' });
  await r.poll({ garage: 9 });
  const body = r.minute();
  await r.polls(25, { garage: 'replay' });
  assert.deepEqual(r.said(), [rung(10, 'critical', 'Garage Panel')]);
  assert.equal(r.announced[0].atMin - body <= 21, true, `no later than the version before (${r.announced[0].atMin - body} min after the body)`);
});

test('panelFigureOwed: owed while the engine has accepted nothing since the body that brought the figure; judged on the clocks; a figure this process never saw arrive is not owed', () => {
  const now = 10_000_000_000;
  const withWitness = { kind: 'shp2', backupBatPercent: 80, circuits: [{ ch: 1, watts: 100 }] };
  const noWitness = { kind: 'shp2', backupBatPercent: 80 };
  const p = (o: object) => o as never;
  assert.equal(panelPoolFigureAtMs(p({ projection: withWitness, contentNewAtMs: now - MIN, lastQuotaAtMs: now })), now - MIN, 'a body with its witness: its last new content');
  assert.equal(panelPoolFigureAtMs(p({ projection: noWitness, contentNewAtMs: now - 60 * MIN, lastQuotaAtMs: now - MIN })), now - MIN, 'no witness: its last answered quota');
  assert.equal(panelPoolFigureAtMs(p({ projection: withWitness, lastQuotaAtMs: now })), undefined, 'a witness and nothing new in this process: older than the process, whatever the quota clock says');
  assert.equal(panelPoolFigureAtMs(p({ projection: withWitness, contentNewAtMs: 0 })), undefined);
  assert.equal(panelFigureOwed(now, now - 1), true, 'the engine last accepted a reading before this body: not taken yet');
  assert.equal(panelFigureOwed(now, null), true, 'an engine that has accepted nothing');
  assert.equal(panelFigureOwed(now, now), true, 'equal clocks: the reading accepted in that millisecond may be the one read just before the body');
  assert.equal(panelFigureOwed(now, now + 1), false, 'the engine has moved on (the Cores): the kept figure is not fed again');
  assert.equal(panelFigureOwed(undefined, null), false, 'no arrival in this process: nothing owed');
  assert.equal(panelFigureOwed(undefined, now), false);
});
