/**
 * ★★★ v1.213.0 — THE EVENING NOTICE ON THE REAL BROADCAST MONITOR (broadcast.ts startBroadcastMonitor().announce).
 *
 * The evening job arms a write on a spoken notice only when the speakers CONFIRMED it (eveningNotice.spokenNoticeConfirmed:
 * ok && verified). Two properties of the monitor carry that rule, and the job's own tests stub the monitor away:
 *
 *   1. `verified`: a play that ran is true; a dispatch that timed out (delivery UNKNOWN, playAnnounce's `{ ok: true, verified:
 *      false }`) is ok but false. Were it true, a notice nobody may have heard would arm the night.
 *   2. `selfRetried`: where the speakers are the arming channel the job retries the notice itself and counts each attempt. A
 *      deferred retry of the monitor's own replays the words with nothing reported back, so the house could hear "Charging the
 *      backup pool …" on a night that never arms. With `selfRetried` the monitor replays nothing, by any of its four paths (a play
 *      that failed, no usable target, a play answered too fast, a spoken render that failed); without it (a night the push already
 *      armed) it replays as it always has.
 *   3. (review) the too-fast check times the PLAY, not the attempt: a play Home Assistant answered at once after a slow render
 *      (an uncached Piper render of a new text is ~7 s) is not one anybody heard.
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

/** What each play_announcement call does, in order: a status, or a transport error; `fast`: answered at once, without playing;
 *  `holdMs`: how long it plays, in real time; `onEnd`: run as it ends. */
type Step = { status?: number; error?: string; fast?: boolean; holdMs?: number; onEnd?: () => void };
/** The speakers' state as Home Assistant reads it, and how the spoken render goes (its time, and whether it fails once). */
let speakerState = 'idle';
let renderMs = 0;
/** Spoken passes to fail: the renderer retries a failed pass once itself (audioRenderer), so two fail the render. */
let renderFails = 0;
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
  .reply(() => ({ statusCode: 200, data: JSON.stringify({ state: speakerState, attributes: {} }) })).persist();
ha.intercept({ path: PLAY, method: 'POST' }).reply((opts) => {
  const step = steps.shift() ?? {};
  const status = step.status ?? 200;
  plays.push({ url: String(JSON.parse(String(opts.body)).url), status });
  // A dispatch that times out does so after its full budget (~80 s live): only then is it read as delivery UNKNOWN.
  if (step.error != null) { offset += 80_000; throw new Error(step.error); }
  // A real announcement blocks until playback ends (17–34 s live): a play under 2 s reads as unplayed.
  return { statusCode: status, data: () => sleep(step.holdMs ?? 40).then(() => { step.onEnd?.(); if (status === 200 && step.fast !== true) offset += 30_000; return status === 200 ? '[]' : '{"message":"x"}'; }) };
}).persist();

const KLAXON = mkdtempSync(resolve(tmpdir(), 'ef-consent-klaxon-'));
await generateAudioAssets(KLAXON, () => {});
const renderTts = async () => {
  offset += renderMs;
  if (renderFails > 0) { renderFails--; return { ok: false, error: 'tts down' }; }
  return { ok: true, wav: pcmToWav(Buffer.alloc(2 * 1100), 22050, 2, 1), durationMs: 1 };
};
const store = { get: () => ({ alerts: [] }) } as any;
after(async () => {
  setGlobalDispatcher(prev);
  await agent.close();
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(KLAXON, { recursive: true, force: true });
});

/** One monitor, one announce of the evening notice; then the plays the monitor made of it, its own replays included. */
async function evening(text: string, first: Step, opts: { consentNotice: true; selfRetried?: boolean; replayStale?: () => string | null }, after?: (mon?: ReturnType<typeof B.startBroadcastMonitor>) => Promise<void>, more: Step[] = [],
  onAnnounced?: (mon: ReturnType<typeof B.startBroadcastMonitor>) => void) {
  const logs: string[] = [];
  const cacheDir = mkdtempSync(resolve(tmpdir(), 'ef-consent-cache-'));
  const mon = B.startBroadcastMonitor(store, (m: string) => logs.push(m), {
    klaxonDir: KLAXON, cacheDir, cacheUrlPath: '/audio-render', renderTts, tickMs: 10, retryDelaysMs: [300, 300, 300],
  });
  try {
    await sleep(80);
    offset += 20 * 60_000; // past every storm and identical-message gap of the monitor's boot
    plays.length = 0;
    steps = [first, ...more];
    const a = await mon.announce('medium', text, null, opts);
    onAnnounced?.(mon);
    await sleep(1500); // five times the deferred retry's delay
    if (after) await after(mon);
    return { a, plays: plays.length, logs, lastAt: mon.status().lastBroadcastAt };
  } finally {
    mon.stop();
    rmSync(cacheDir, { recursive: true, force: true });
    speakerState = 'idle'; renderMs = 0; renderFails = 0;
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
  assert.ok(self.logs.some((l) => /not retried here \(play_announcement failed after in-call retries\) — its caller asked for no replay \(selfRetried\)/.test(l)), self.logs.join('\n'));

  // Not vacuous: the same failure on a night the push already armed is replayed, as before v1.213.0.
  const own = await evening('Night charge notice four. Charging the backup pool to about 80 percent.', { status: 500 }, { consentNotice: true });
  assert.equal(own.a.ok, false);
  assert.ok(own.plays >= 2, `the monitor's own deferred retry replays it (${own.plays} play(s))\n${own.logs.join('\n')}`);
});

test('★★★ (review) a play Home Assistant answered at once after a slow render is NOT confirmed: the check times the play, not the render', async () => {
  renderMs = 7_000;
  const fast = await evening('Night charge notice five. Charging the backup pool to about 80 percent.', { fast: true }, { consentNotice: true, selfRetried: true });
  assert.equal(fast.a.ok, false, fast.logs.join('\n'));
  assert.match(String((fast.a as { error?: string }).error), /too fast for real playback/);
  assert.equal(spokenNoticeConfirmed(fast.a), false, 'a play nobody heard never arms the night');
  assert.equal(fast.plays, 1);
  assert.ok(fast.logs.some((l) => /not retried here \(suspiciously fast completion \(\d+ms\)\) — its caller asked for no replay \(selfRetried\)/.test(l)), fast.logs.join('\n'));
  // And a slow render with a real play is confirmed as before.
  renderMs = 7_000;
  const real = await evening('Night charge notice six. Charging the backup pool to about 80 percent.', {}, { consentNotice: true, selfRetried: true });
  assert.deepEqual(real.a, { ok: true, verified: true });
  // Not vacuous: the same fast answer, no selfRetried, is replayed by the monitor.
  renderMs = 7_000;
  const own = await evening('Night charge notice seven. Charging the backup pool to about 80 percent.', { fast: true }, { consentNotice: true });
  assert.ok(own.plays >= 2, `${own.plays} play(s)\n${own.logs.join('\n')}`);
});

test('★★★ selfRetried: no usable speaker — nothing played and nothing scheduled; without it, a deferred retry is', async () => {
  speakerState = 'unavailable';
  const self = await evening('Night charge notice eight. Charging the backup pool to about 80 percent.', {}, { consentNotice: true, selfRetried: true });
  assert.equal(self.a.ok, false);
  assert.equal(self.plays, 0);
  assert.ok(self.logs.some((l) => /not retried here \(all broadcast targets unavailable\) — its caller asked for no replay \(selfRetried\)/.test(l)), self.logs.join('\n'));
  assert.ok(!self.logs.some((l) => /deferred retry \d\/\d in/.test(l)), self.logs.join('\n'));
  speakerState = 'unavailable';
  const own = await evening('Night charge notice nine. Charging the backup pool to about 80 percent.', {}, { consentNotice: true });
  assert.ok(own.logs.some((l) => /all broadcast targets unavailable — deferred retry 1\/\d in/.test(l)), own.logs.join('\n'));
});

test('★★★ selfRetried: a spoken render that failed is not spoken again 90 s later by the monitor\'s tick; without it, it is', async () => {
  const past90 = async () => { offset += 91_000; await sleep(400); };
  renderFails = 2;
  const self = await evening('Night charge notice ten. Charging the backup pool to about 80 percent.', {}, { consentNotice: true, selfRetried: true }, past90);
  assert.equal(self.a.ok, false, 'the words did not render: not a delivered notice');
  assert.equal(self.plays, 1, `the tone alone, once\n${self.logs.join('\n')}`);
  assert.ok(!self.logs.some((l) => /spoken render failed — one retry scheduled/.test(l)), self.logs.join('\n'));
  renderFails = 2;
  const own = await evening('Night charge notice eleven. Charging the backup pool to about 80 percent.', {}, { consentNotice: true }, past90);
  assert.ok(own.logs.some((l) => /spoken render failed — one retry scheduled/.test(l)), own.logs.join('\n'));
  assert.ok(own.plays >= 2, `${own.plays} play(s)\n${own.logs.join('\n')}`);
});

/* ══ v1.213.1 — `replayStale`: a replay whose caller no longer stands by it ════════════════════ */

const GONE = 'the charge it announced has been cancelled';

test('★★★ replayStale: THE DEFECT — a notice waiting for its deferred retry is dropped once its charge is cancelled; one that stands is replayed', async () => {
  const gone = await evening('Night charge notice twenty. Charging the backup pool to about 80 percent.', { status: 500 },
    { consentNotice: true, replayStale: () => GONE });
  assert.equal(gone.a.ok, false);
  assert.equal(gone.plays, 1, `the first attempt alone: ${gone.logs.join('\n')}`);
  assert.ok(gone.logs.some((l) => l.includes(`deferred yellow retry dropped — ${GONE}`)), gone.logs.join('\n'));
  const stands = await evening('Night charge notice twenty-one. Charging the backup pool to about 80 percent.', { status: 500 },
    { consentNotice: true, replayStale: () => null });
  assert.ok(stands.plays >= 2, `${stands.plays} play(s)\n${stands.logs.join('\n')}`);
});

test('★★★ replayStale is read when the replay runs, never on the first attempt or when the replay is scheduled', async () => {
  // The evening job's own first attempt: nothing is on record until it ends.
  let asked = 0;
  const played = await evening('Night charge notice twenty-two. Charging the backup pool to about 80 percent.', {},
    { consentNotice: true, replayStale: () => { asked++; return GONE; } });
  assert.deepEqual(played.a, { ok: true, verified: true });
  assert.equal(played.plays, 1);
  assert.equal(asked, 0);
  // The evening job's own order: stale (not on record) while it plays, fails and schedules its replay; on record once announce returns.
  let onRecord = false;
  const own = await evening('Night charge notice twenty-three. Charging the backup pool to about 80 percent.', { status: 500 },
    { consentNotice: true, replayStale: () => (onRecord ? null : GONE) }, undefined, [], () => { onRecord = true; });
  assert.equal(own.a.ok, false);
  assert.ok(own.plays >= 2, `${own.plays} play(s)\n${own.logs.join('\n')}`);
  assert.ok(!own.logs.some((l) => l.includes(GONE)), own.logs.join('\n'));
});

test('★★★ replayStale is asked as the replay reaches the head of the chain, not as its timer fires', async () => {
  // The timer (300 ms) fires while another announcement plays for 900; the charge is cancelled before that one ends.
  let playing = true;
  const r = await evening('Night charge notice twenty-four. Charging the backup pool to about 80 percent.', { status: 500 },
    { consentNotice: true, replayStale: () => (playing ? null : GONE) }, async () => { await sleep(600); }, [],
    (mon) => {
      offset += 20 * 60_000;
      steps = [{ holdMs: 900, onEnd: () => { playing = false; } }];
      void mon.announce('high', 'Something else is wrong.', null);
    });
  assert.equal(playing, false, 'the other announcement played');
  assert.ok(r.logs.some((l) => l.includes(`deferred yellow retry dropped — ${GONE}`)), r.logs.join('\n'));
});

test('★★★ replayStale goes with each re-arm: a replay that fails again is dropped when the charge is cancelled before the next', async () => {
  let asked = 0;
  const r = await evening('Night charge notice twenty-five. Charging the backup pool to about 80 percent.', { status: 500 },
    { consentNotice: true, replayStale: () => (++asked >= 2 ? GONE : null) }, undefined, [{ status: 500 }, { status: 500 }, { status: 500 }]);
  assert.equal(asked, 2, r.logs.join('\n'));
  assert.ok(r.logs.some((l) => /deferred retry 2\/3 in/.test(l)), 'the first replay ran and failed');
  assert.ok(r.logs.some((l) => l.includes(`deferred yellow retry dropped — ${GONE}`)), r.logs.join('\n'));
  assert.ok(!r.logs.some((l) => /deferred retry 3\/3 in/.test(l)), r.logs.join('\n'));
});

test('★★★ replayStale: the words that did not render are not spoken 90 s later for a cancelled charge, nor by the retry that replay arms', async () => {
  const past90 = async () => { offset += 91_000; await sleep(400); };
  renderFails = 2;
  const gone = await evening('Night charge notice twenty-six. Charging the backup pool to about 80 percent.', {}, { consentNotice: true, replayStale: () => GONE }, past90);
  assert.equal(gone.plays, 1, `the tone alone, once\n${gone.logs.join('\n')}`);
  assert.ok(gone.logs.some((l) => l.includes(`spoken retry dropped — ${GONE}`)), gone.logs.join('\n'));
  renderFails = 2;
  const stands = await evening('Night charge notice twenty-seven. Charging the backup pool to about 80 percent.', {}, { consentNotice: true, replayStale: () => null }, past90);
  assert.ok(stands.plays >= 2, `${stands.plays} play(s)\n${stands.logs.join('\n')}`);
  // It is asked at the 90 s tick and at the head of the chain; its play fails, and the deferred retry that arms asks again.
  let asked = 0;
  renderFails = 2;
  const again = await evening('Night charge notice twenty-eight. Charging the backup pool to about 80 percent.', {},
    { consentNotice: true, replayStale: () => (++asked >= 3 ? GONE : null) }, async () => { await past90(); await sleep(800); }, [{ status: 500 }, { status: 500 }, { status: 500 }]);
  assert.equal(asked, 3, again.logs.join('\n'));
  assert.ok(again.logs.some((l) => l.includes(`deferred yellow retry dropped — ${GONE}`)), again.logs.join('\n'));
});

test('★★★ replayStale: cancelled while the spoken retry waits in the chain — dropped there, and the last broadcast is not marked', async () => {
  let asked = 0;
  renderFails = 2;
  const r = await evening('Night charge notice twenty-nine. Charging the backup pool to about 80 percent.', {},
    { consentNotice: true, replayStale: () => (++asked >= 2 ? GONE : null) }, async () => { offset += 91_000; await sleep(400); });
  assert.equal(asked, 2, r.logs.join('\n'));
  assert.equal(r.plays, 1);
  assert.ok(r.logs.some((l) => l.includes(`deferred yellow retry dropped — ${GONE}`)), r.logs.join('\n'));
  assert.ok(Date.now() - r.lastAt! > 91_000, 'nothing played, so the last broadcast is the tone');
});

test('★★ replayStale: a test that throws drops nothing, and one announcement\'s test never reaches another\'s replay', async () => {
  const thrown = await evening('Night charge notice thirty. Charging the backup pool to about 80 percent.', { status: 500 },
    { consentNotice: true, replayStale: () => { throw new Error('boom'); } });
  assert.ok(thrown.plays >= 2, thrown.logs.join('\n'));
  assert.ok(thrown.logs.some((l) => l.includes('the test of a replay failed (boom); the replay goes')), thrown.logs.join('\n'));
  // The notice's own attempt, then another announcement whose play fails: it is replayed.
  const two = await evening('Night charge notice thirty-one. Charging the backup pool to about 80 percent.', {}, { consentNotice: true, replayStale: () => GONE },
    async (mon) => {
      offset += 20 * 60_000;
      steps = [{ status: 500 }, { status: 500 }];
      await mon!.announce('high', 'Something else entirely is wrong.', null);
      await sleep(1200);
    });
  assert.ok(two.plays >= 3, `${two.plays} play(s)\n${two.logs.join('\n')}`);
  assert.ok(!two.logs.some((l) => l.includes(GONE)), two.logs.join('\n'));
});
