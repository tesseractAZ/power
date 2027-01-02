/**
 * v1.220.1 — the telemetry-blind clock of a panel whose cloud copy stopped moving runs from its last NEW reading.
 *
 * A replayed body is recognised as a replay only after five identical polls and four minutes (shp2Shadow.ts). Until then
 * each of those polls was counted OK, and the blind clock started at the last of them: the condition was called blind nine
 * minutes after the last new reading, the MQTT rebuild that ends most freezes ran only then, and the alarm was due at
 * fourteen minutes instead of the ten the policy states. Driven here through the REAL poll loop (startPollLoop), with a
 * cloud that answers what the test says and a clock that moves one minute per poll.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'ef-blind-frozen-'));
process.env.DB_PATH = join(ROOT, 'ecoflow.db');
process.env.SHADOW_WITNESS_PATH = join(ROOT, 'shadow-witness.json');
delete process.env.TELEMETRY_BLIND_STALE_MS;
delete process.env.TELEMETRY_BLIND_BOOT_GRACE_MS;
after(() => rmSync(ROOT, { recursive: true, force: true }));

const MIN = 60_000;
const realNow = Date.now.bind(Date);
let clock = Date.UTC(2026, 11, 18, 11, 0, 0);
Date.now = () => clock;

const { ecoflow } = await import('../src/ecoflow/rest.js');
const { SnapshotStore, startPollLoop } = await import('../src/snapshot.js');
const B = await import('../src/telemetryBlind.js');
const R = await import('../src/blindRemediation.js');

const PANEL = 'PANEXXX00XXX0001';
const body = (k: number): Record<string, unknown> => ({
  'loadInfo.hall1Watt': [k, 134 + k, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
  'wattInfo.gridWatt': 7618 + k,
});

type Answer = 'moving' | 'frozen' | 'fails' | 'offline' | 'down';
/** Polls the cloud once a minute through the real loop, one answer per poll, and returns what stood after each. */
async function polls(answers: Answer[], store = new SnapshotStore()) {
  const out: Array<{ min: number; okAgoMin: number | null; blind: boolean; blindForMin: number; cause: string | null }> = [];
  let i = -1;
  let k = 1;
  let settled: () => void = () => {};
  const done = new Promise<void>((r) => { settled = r; });
  const start = clock + MIN;
  const boot = clock - 60 * MIN;
  const read = () => {
    const s = B.pollState();
    const v = B.assessBlind({ nowMs: clock, bootMs: boot, projectedDeviceCount: 1, ...s, lastHealAtMs: null });
    out.push({
      min: (clock - start) / MIN, okAgoMin: s.lastPollOkMs == null ? null : (clock - s.lastPollOkMs) / MIN,
      blind: v.blind, blindForMin: v.blindForMs / MIN, cause: v.failure?.cause ?? null,
    });
  };
  (ecoflow as any).listDevices = async () => {
    if (i >= 0) read(); // what the poll before this one left
    i += 1;
    if (i >= answers.length) { settled(); return new Promise(() => {}); }
    clock += MIN;
    if (answers[i] === 'down') throw new Error('Connect Timeout Error (attempted address: api-a.ecoflow.com)');
    return [{ sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: answers[i] === 'offline' ? 0 : 1 }];
  };
  (ecoflow as any).getQuotaAll = async () => {
    if (answers[i] === 'fails') throw new Error('EcoFlow API error 1020: Request frequency too fast (trace n/a)');
    if (answers[i] === 'moving') k += 1;
    return body(k);
  };
  const stop = startPollLoop(store, 1, () => {}, () => {}, () => {});
  const guard = setTimeout(() => settled(), 20_000);
  await done;
  clearTimeout(guard);
  stop();
  assert.equal(out.length, answers.length, 'every poll was read');
  return out;
}
const n = (count: number, a: Answer) => Array.from({ length: count }, () => a);

test('★★★ a frozen feed is blind five minutes after its last new reading, not nine', async () => {
  // Minute 0 is the last new body; the same body answers every poll after it.
  const r = await polls([...n(3, 'moving'), ...n(12, 'frozen')]);
  const since = r.slice(2).map((x) => ({ ...x, min: x.min - 2 }));
  assert.deepEqual(since.map((x) => x.okAgoMin), [0, 0, 0, 0, 4, 5, 6, 7, 8, 9, 10, 11, 12], '★ at the verdict (minute 4) the clock goes back to the last new reading');
  assert.equal(since.find((x) => x.blind)?.min, 5, '★ blind at 5 min (it was 9)');
  assert.deepEqual(since.filter((x) => x.blind).map((x) => x.blindForMin), [5, 6, 7, 8, 9, 10, 11, 12], 'and the minutes the alarm states are the minutes without a new reading');
  assert.ok(since.filter((x) => x.blind).every((x) => x.cause === 'shp2-content-frozen'));

  // The alarm: rebuild at once, held five minutes, released at ten.
  let state = R.freshBlindRemediationState();
  const said: Array<[number, string]> = [];
  for (const x of since) {
    const d = R.decideBlindRemediation(state, x.min * MIN, { blindActive: x.blind, healAvailable: true });
    state = d.next;
    if (d.triggerHeal) said.push([x.min, 'rebuild']);
    if (x.blind && !d.hold) { said.push([x.min, 'alarm']); break; }
  }
  assert.deepEqual(said, [[5, 'rebuild'], [10, 'alarm']]);
});

test('★★★ the alert states the same start', async () => {
  const from = clock;
  const r = await polls([...n(2, 'moving'), ...n(6, 'frozen')]);
  assert.equal(r.at(-1)!.blind, true);
  const v = B.assessBlind({ nowMs: clock, bootMs: from - 60 * MIN, projectedDeviceCount: 1, ...B.pollState(), lastHealAtMs: null });
  const [a] = B.telemetryBlindAlerts(v, clock, { affectedNames: ['Smart Home Panel 2'], otherReportingCount: 1 });
  assert.match(a.detail, /has had no current data from Smart Home Panel 2 for 6 minutes/);
  assert.equal(a.facts?.find((f) => f.label === 'Since')?.value, new Date(from + 2 * MIN).toISOString(), 'the poll that brought the last new body');
});

test('★★★ a feed that moves again clears it, and the next freeze starts its own clock', async () => {
  const r = await polls([...n(2, 'moving'), ...n(6, 'frozen'), ...n(4, 'moving'), ...n(4, 'frozen')]);
  assert.equal(r[7].blind, true, 'control: blind');
  assert.deepEqual(r.slice(8).map((x) => x.blind), [true, false, false, false, false, false, false, false], 'one more poll (the release needs two new readings), then sight');
  assert.equal(r[11].okAgoMin, 0);
  assert.equal(r[15].okAgoMin, 4, 'the second freeze counts from its own last new reading, not from the first\'s');
});

test('★★ a panel that stops answering, or drops off the cloud, is timed from its last new reading as well', async () => {
  for (const how of ['fails', 'offline'] as const) {
    const r = await polls([...n(3, 'moving'), ...n(6, how)]);
    assert.deepEqual(r.slice(2).map((x) => x.okAgoMin), [0, 1, 2, 3, 4, 5, 6], how);
    assert.equal(r.findIndex((x) => x.blind) - 2, 5, `${how}: unchanged, blind at 5 min`);
    // Two repeats before it stops answering: those two polls brought nothing new.
    const q = await polls([...n(3, 'moving'), ...n(2, 'frozen'), ...n(6, how)]);
    assert.equal(q.findIndex((x) => x.blind) - 2, 5, `${how}: five minutes after the last new reading`);
  }
});

test('★★ the clock is never moved forward, nor by a poll that threw, nor before the first good poll', async () => {
  const r = await polls([...n(3, 'moving'), ...n(7, 'down')]);
  assert.deepEqual(r.slice(2).map((x) => x.okAgoMin), [0, 1, 2, 3, 4, 5, 6, 7], 'an outage: from the last good poll, as before');
  assert.equal(r.at(-1)!.cause, null);

  const okAt = B.pollState().lastPollOkMs!;
  B.notePollFailed('x', { cause: 'shp2-fetch-failed', sns: [PANEL] }, okAt + 3 * MIN);
  assert.equal(B.pollState().lastPollOkMs, okAt, 'a later first sighting does not make it look fresher');
  B.notePollFailed('x', { cause: 'shp2-fetch-failed', sns: [PANEL] }, null);
  assert.equal(B.pollState().lastPollOkMs, okAt);
});

test('★★ the store\'s answer: the latch\'s start while latched, else the first sighting of the standing body, null with none', () => {
  const s = new SnapshotStore();
  let t = clock;
  s.setClock(() => t);
  const list = [PANEL, 'PANEXXX00XXX0002'].map((sn) => ({ sn, deviceName: sn.slice(-1), productName: 'Smart Home Panel 2', online: 1 })) as never[];
  s.setDeviceList(list);
  assert.equal(s.panelContentSinceMs([PANEL]), null, 'no body yet');
  assert.equal(s.panelContentSinceMs([]), null);
  const t0 = t;
  s.setDeviceQuota(PANEL, body(1)); // one new body, then its replay
  for (let i = 0; i < 6; i++) { t += MIN; s.setDeviceQuota(PANEL, body(1)); }
  assert.equal(s.panelContentSinceMs([PANEL]), t0);
  t += MIN; s.setDeviceQuota(PANEL, body(2)); // one new body: the latch holds (it needs two), and so does its start
  assert.equal(s.panelContentSinceMs([PANEL]), t0, '★ not the first sighting of a body the latch does not trust yet');
  s.setDeviceQuota('PANEXXX00XXX0002', body(9));
  assert.equal(s.panelContentSinceMs(['PANEXXX00XXX0002']), t);
  assert.equal(s.panelContentSinceMs([PANEL, 'PANEXXX00XXX0002']), t0, 'the earliest of the panels named');
  void realNow;
});

test('★★ v1.231.0 a poll that fails as a whole is told as one that failed: "ok" stood through the outage, on the sensor and in /api/health', async () => {
  const store = new SnapshotStore();
  await polls(n(2, 'moving'), store);
  assert.deepEqual(B.pollHealth(), { ok: true, reason: null });
  await polls(n(2, 'down'), store);
  assert.deepEqual(B.pollHealth(), { ok: false, reason: 'poll-failed' });
  await polls(n(1, 'offline'), store);
  assert.deepEqual(B.pollHealth(), { ok: false, reason: 'shp2-not-polled' }, 'the next poll says what it finds');
  await polls(n(2, 'moving'), store);
  assert.deepEqual(B.pollHealth(), { ok: true, reason: null });
});
