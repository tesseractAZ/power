/**
 * ★★★ v1.213.0 — THE EVENING NOTICE ON THE REAL BROADCAST MONITOR (broadcast.ts startBroadcastMonitor().announce).
 *
 * The evening job arms a write on a spoken notice only when the speakers CONFIRMED it (eveningNotice.spokenNoticeConfirmed:
 * ok && verified). Two properties of the monitor carry that rule, and the job's own tests stub the monitor away:
 *
 *   1. `verified`: a play that ran is true; a dispatch that timed out (delivery UNKNOWN, playAnnounce's `{ ok: true, verified:
 *      false }`) is ok but false. Were it true, a notice nobody may have heard would arm the night.
 *   2. `selfRetried`: where the speakers are the arming channel the job retries the notice itself, every 15 minutes, and counts
 *      each attempt. A deferred retry of the monitor's own replays the words with nothing reported back, so the house could hear
 *      "Charging the backup pool …" on a night that never arms. With `selfRetried` the monitor replays nothing; without it (a night
 *      the push already armed) it replays as it always has.
 *
 * Fake Home Assistant through undici's MockAgent; time moved forward through Date.now so a play reads as long enough to be real.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';

const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-consent-replay-'));
process.env.DB_PATH = resolve(ROOT, 'ecoflow.db');
process.env.BROADCAST_RED_REPLAY_STATE_PATH = resolve(ROOT, 'red-replay.json');
process.env.ALERT_ONSET_PATH = resolve(ROOT, 'alert-onset.json');
process.env.SUPERVISOR_TOKEN = 'test-token';
process.env.BROADCAST_ENABLED = 'true';
process.env.BROADCAST_TARGETS = 'media_player.alpha,media_player.beta';
process.env.BROADCAST_SIP_TARGETS = '';
process.env.BROADCAST_ANNOUNCE_VOLUME = 'standing';
process.env.BROADCAST_MIN_SEVERITY = 'warning';
process.env.BROADCAST_QUIET_HOURS = '';
process.env.BROADCAST_BILINGUAL = 'false';
process.env.BROADCAST_END_OF_MESSAGE = 'false';
process.env.BROADCAST_REPEAT = '1';
process.env.BROADCAST_LEAD_SILENCE_MS = '0';
process.env.BROADCAST_ANNOUNCE_RETRIES = '0';
process.env.BROADCAST_HEALTH_PROBE_MS = '3600000';

const B = await import('../src/broadcast.js');
const { generateAudioAssets } = await import('../src/audioAssets.js');
const { pcmToWav } = await import('../src/wyomingTts.js');
const { spokenNoticeConfirmed } = await import('../src/eveningNotice.js');

const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** What each play_announcement call does, in order: a status, or a transport error. */
type Step = { status?: number; error?: string };
let steps: Step[] = [];
const plays: Array<{ url: string; status: number }> = [];
const PLAY = '/core/api/services/music_assistant/play_announcement';
const agent = new MockAgent();
agent.disableNetConnect();
const prev = getGlobalDispatcher();
setGlobalDispatcher(agent);
const ha = agent.get('http://supervisor');
ha.intercept({ path: '/core/api/services', method: 'GET' })
  .reply(200, JSON.stringify([{ domain: 'music_assistant', services: { play_announcement: {} } }])).persist();
ha.intercept({ path: '/core/api/states', method: 'GET' }).reply(200, '[]').persist();
ha.intercept({ path: (p: string) => p.startsWith('/core/api/states/'), method: 'GET' })
  .reply(200, JSON.stringify({ state: 'idle', attributes: {} })).persist();
ha.intercept({ path: PLAY, method: 'POST' }).reply((opts) => {
  const step = steps.shift() ?? {};
  const status = step.status ?? 200;
  plays.push({ url: String(JSON.parse(String(opts.body)).url), status });
  // A dispatch that times out does so after its full budget (~80 s live): only then is it read as delivery UNKNOWN.
  if (step.error != null) { offset += 80_000; throw new Error(step.error); }
  // A real announcement blocks until playback ends (17–34 s live): a play under 2 s reads as unplayed.
  return { statusCode: status, data: () => sleep(40).then(() => { if (status === 200) offset += 30_000; return status === 200 ? '[]' : '{"message":"x"}'; }) };
}).persist();

const KLAXON = mkdtempSync(resolve(tmpdir(), 'ef-consent-klaxon-'));
await generateAudioAssets(KLAXON, () => {});
const renderTts = async () => ({ ok: true as const, wav: pcmToWav(Buffer.alloc(2 * 1100), 22050, 2, 1), durationMs: 1 });
const store = { get: () => ({ alerts: [] }) } as any;
after(async () => {
  setGlobalDispatcher(prev);
  await agent.close();
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(KLAXON, { recursive: true, force: true });
});

/** One monitor, one announce of the evening notice; then the plays the monitor made of it, its own replays included. */
async function evening(text: string, first: Step, opts: { consentNotice: true; selfRetried?: boolean }) {
  const logs: string[] = [];
  const cacheDir = mkdtempSync(resolve(tmpdir(), 'ef-consent-cache-'));
  const mon = B.startBroadcastMonitor(store, (m: string) => logs.push(m), {
    klaxonDir: KLAXON, cacheDir, cacheUrlPath: '/audio-render', renderTts, tickMs: 10, retryDelaysMs: [300, 300, 300],
  });
  try {
    await sleep(80);
    offset += 20 * 60_000; // past every storm and identical-message gap of the monitor's boot
    plays.length = 0;
    steps = [first];
    const a = await mon.announce('medium', text, null, opts);
    await sleep(1500); // five times the deferred retry's delay
    return { a, plays: plays.length, logs };
  } finally {
    mon.stop();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

test('★★★ a notice the speakers played is confirmed; one whose dispatch timed out is ok and NOT confirmed', async () => {
  const played = await evening('Night charge notice one. Charging the backup pool to about 80 percent.', {}, { consentNotice: true, selfRetried: true });
  assert.deepEqual(played.a, { ok: true, verified: true });
  assert.equal(spokenNoticeConfirmed(played.a), true);
  assert.equal(played.plays, 1);

  const timedOut = await evening('Night charge notice two. Charging the backup pool to about 80 percent.', { error: 'Headers Timeout Error' },
    { consentNotice: true, selfRetried: true });
  assert.deepEqual(timedOut.a, { ok: true, verified: false }, timedOut.logs.join('\n'));
  assert.equal(spokenNoticeConfirmed(timedOut.a), false, 'a notice that may not have been heard never arms the night');
  assert.equal(timedOut.plays, 1, 'a timeout is never replayed (v1.118.1)');
});

test('★★★ selfRetried: a notice whose first play failed is not replayed by the monitor; without it, it is', async () => {
  const self = await evening('Night charge notice three. Charging the backup pool to about 80 percent.', { status: 500 }, { consentNotice: true, selfRetried: true });
  assert.equal(self.a.ok, false);
  assert.equal(self.plays, 1, 'the job is the only retry');
  assert.ok(self.logs.some((l) => /not retried here \(play_announcement failed after in-call retries\) — its caller tries again itself/.test(l)), self.logs.join('\n'));

  // Not vacuous: the same failure on a night the push already armed is replayed, as before v1.213.0.
  const own = await evening('Night charge notice four. Charging the backup pool to about 80 percent.', { status: 500 }, { consentNotice: true });
  assert.equal(own.a.ok, false);
  assert.ok(own.plays >= 2, `the monitor's own deferred retry replays it (${own.plays} play(s))\n${own.logs.join('\n')}`);
});
