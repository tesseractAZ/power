/**
 * v1.221.0 — ONE PANEL OUTAGE AS THE HOUSE LIVES THROUGH IT: what the voice says, what the cards say and what is pushed,
 * at the same minutes. The REAL ladders and the REAL alert monitor (its own evaluation loop and push path) on ONE real
 * store, wired as index.ts wires them, with the poll loop's own verdict on every poll (snapshot.ts startPollLoop).
 *
 * The add-on keeps showing a panel's last percent in three outages: the cloud lists the panel offline, its quota fails,
 * the cloud serves one body again. In each the ladder goes down with the pool's Cores (src/ladderFeed.ts) while the
 * dashboard shows the kept 80 %. So a card must say, at the very minute a level is spoken, what the ladder reads: it is
 * "Reserve alarm blind" where the panel is listed offline, and the alarm about the panel itself where it is listed
 * online. Its percent and the ladder's are read here from two modules that share nothing but the store and the binding.
 * What each part says in each of its states: test/ladderStandInOutage.test.ts, ladderOutageCards.test.ts and
 * ladderFeedSourceMonitor.test.ts.
 *
 * ONE clock, set by the polls (helpers/ladderOutageRig.ts); real time only waits for the monitor's passes. Serials are
 * made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'ladder-monitor-'));
Object.assign(process.env, {
  ALERT_EVAL_MS: '20', ALERT_FEED_BUDGET_MS: '400', SITE_TIMEZONE: 'America/Phoenix', NOTIFY_QUIET_HOURS: '', NOTIFY_DIGEST_HOUR: '6',
  ALERT_ONSET_PATH: join(ROOT, 'alert-onset.json'), NOTIFY_STATE_PATH: join(ROOT, 'n.json'), DIGEST_STATE_PATH: join(ROOT, 'd.json'),
  CLEARED_LOG_PATH: join(ROOT, 'c.json'), IDLE_POOL_STATE_PATH: join(ROOT, 'idle.json'), VDIFF_KNEE_STATE_PATH: join(ROOT, 'knee.json'),
  DEFECTIVE_PACK_LATCH_PATH: join(ROOT, 'latch.json'), POOL_UNKNOWN_PATH: join(ROOT, 'pool-unknown.json'),
});
for (const name of ['NOTIFY_CHANNEL', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'CRITICAL_BREAKS_QUIET_HOURS']) delete process.env[name];
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));

// The rig first: it puts its own clock in Date.now's place before the product is loaded.
const { rig, live, core, stream, PANEL } = await import('./helpers/ladderOutageRig.js');
type PollStep = import('./helpers/ladderOutageRig.js').PollStep;
const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const { startAlertMonitor } = await import('../src/alertMonitor.js');
const { pollHealthVerdict, alarmPathShp2Sns } = await import('../src/snapshot.js');
const { notePollOk, notePollFailed, notePollHealth } = await import('../src/telemetryBlind.js');
const { socAlarmMessage } = await import('../src/batterySocAlarm.js');
const { speakableAlerts, conditionFromAlerts } = await import('../src/broadcast.js');
const { pickPrimaryAlert } = await import('../src/ttsService.js');

type Outage = 'offline' | 'fails' | 'replay';
interface Push { minute: number; severity: string; title: string; body: string }

/** The rig with the monitor on its store. `poll`: one poll, the poll loop's verdict on it, and two passes of the monitor. */
function monitored(t: TestContext, r: ReturnType<typeof rig>) {
  const pushes: Push[] = [];
  const logs: string[] = [];
  const mon = startAlertMonitor(r.store, makeRecorderStub({ telemetryGaps: () => [] }), (m) => { logs.push(m); }, (m) => { logs.push(m); }, {
    analytics: { report: async (name: string) => (name === 'alarmForecast' ? null : []) } as never,
    stormPrep: async () => [],
    captureLrFeatures: (async () => null) as never,
    send: (async (_channel: unknown, m: { title: string; body: string; severity: string }) => { pushes.push({ minute: r.minute(), severity: m.severity, title: m.title, body: String(m.body) }); }) as never,
  });
  mon.setLadderFeedSource((sn) => r.feed(sn)); // as index.ts binds it (pinned by ladderFeedSourceMonitor.test.ts)
  t.after(() => mon.stop());
  const passes = async (n: number): Promise<void> => {
    const from = mon.stats().evalPasses;
    const t0 = performance.now();
    while (mon.stats().evalPasses < from + n) {
      if (performance.now() - t0 > 20_000) throw new Error(`no ${n} passes in 20 s\n${logs.slice(-12).join('\n')}`);
      await new Promise((done) => setTimeout(done, 3));
    }
  };
  const poll = async (step: PollStep): Promise<void> => {
    await r.poll(step);
    const devices = r.store.get().devices;
    const health = pollHealthVerdict({
      knownShp2Sns: alarmPathShp2Sns(devices),
      attemptedSns: Object.values(devices).filter((d) => d.online).map((d) => d.sn),
      failedSns: step.panel === 'fails' ? [PANEL] : [],
      contentFrozenSns: Object.keys(devices).filter((sn) => devices[sn].contentStaleSinceMs != null),
    });
    notePollHealth(health.ok, health.ok ? null : health.reason);
    if (health.ok) notePollOk(Date.now());
    else notePollFailed(`${health.reason} (${health.sns.join(', ')})`, { cause: health.reason, sns: health.sns }, r.store.panelContentSinceMs(health.sns));
    await passes(2);
  };
  return { poll, pushes, logs, board: () => r.store.get().alerts ?? [] };
}

/** The pool's percent at minute `k` of the outage: down through every rung from 50 to 8 %, four minutes at each stop. */
const falling = (k: number): number => (k <= 8 ? 80 : k <= 12 ? 49 : k <= 16 ? 39 : k <= 20 ? 29 : k <= 24 ? 19 : k <= 28 ? 14 : k <= 32 ? 9 : 7);
const CARD: Record<Outage, RegExp> = {
  offline: /^Reserve alarm blind/, fails: /^Panel is not answering/, replay: /^Panel data is stale/,
};

for (const outage of ['offline', 'fails', 'replay'] as const) {
  test(`★★★ the panel ${outage === 'offline' ? 'listed offline' : outage === 'fails' ? 'listed online, its quota failing' : 'listed online, one body served again'}: every level the Cores fall through is spoken, a card says at that minute what the ladder reads, and nothing is pushed for a level`, async (t) => {
    const r = rig(t, { realGrid: true });
    const m = monitored(t, r);
    for (let i = 0; i < 6; i++) await m.poll({ panel: 80, ...live(80) });
    assert.deepEqual(m.board().filter((a) => /ladder/.test(a.detail)), [], 'the panel reports: no card speaks of the ladder');
    const from = m.pushes.length;
    let heard = 0;
    const silentCards: string[] = [];
    for (let k = 1; k <= 36; k++) {
      await m.poll({ panel: outage, ...live(falling(k)) });
      const said = r.announced.slice(heard);
      heard = r.announced.length;
      if (said.length === 0) continue;
      const reads = r.feed()!;
      assert.equal(reads.reads, 'cores-below', `minute ${k}`);
      // "Reserve alarm blind" stands from the fifteenth minute (RESERVE_BLIND_AFTER_MS), the alarm about the panel from the fifth.
      const card = m.board().find((a) => CARD[outage].test(a.title));
      if (card == null) { silentCards.push(`minute ${k}`); continue; }
      const sentence = `The SoC alarm ladder is reading the mean of the pool's Cores (${reads.soc}%), which is below the panel's last pool figure (80%, not live).`;
      assert.ok(card.detail.includes(sentence), `minute ${k}: ${card.detail}`);
      assert.equal(card.facts?.find((f) => f.label === 'Alarm ladder reads')?.value, `${reads.soc}% (the mean of the pool's Cores; the panel's last figure is 80%, not live)`);
    }
    assert.deepEqual(r.said(), ([[50, 'low'], [40, 'low'], [30, 'low'], [20, 'medium'], [15, 'medium'], [10, 'critical'], [8, 'critical']] as const).map(([pct, priority]) => socAlarmMessage({ pct, priority })));
    // The first level is spoken at the eleventh minute, on the Cores: before "Reserve alarm blind" is raised, at the fifteenth.
    assert.deepEqual(silentCards, outage === 'offline' ? ['minute 11'] : []);
    // The band and its push are the panel's figure's (80 %): no level read on the Cores has a card or a push of its own.
    assert.deepEqual(m.board().filter((a) => a.id.startsWith('backup-soc-') || a.id === 'shp2-below-reserve'), []);
    assert.ok(m.pushes.length > from, 'the outage itself is pushed');
    assert.deepEqual(m.pushes.slice(from).filter((p) => /backup pool|reserve floor|approaching/i.test(p.title)).map((p) => p.title), []);
  });
}

test('★★★ a grid that is only declared, the pool drained under its reserve while the panel is dark: the card does not call the grid a backup at the minute the voice says "critical", and is critical and pushed after its hour; the voice goes on naming the alarm it named', async (t) => {
  process.env.GRID_AVAILABLE = 'true';
  t.after(() => { delete process.env.GRID_AVAILABLE; });
  const r = rig(t, { realGrid: true, reserve: 10 });
  const m = monitored(t, r);
  const at = (soc: number): PollStep => ({ cores: core({ soc, outW: 700 }), streams: stream(soc) });
  for (let i = 0; i < 6; i++) await m.poll({ panel: 60, ...at(60) });
  const card = () => m.board().find((a) => a.id === 'reserve-alarm-blind');
  const from = m.pushes.length;
  for (let k = 1; k <= 20; k++) await m.poll({ panel: 'offline', ...at(k <= 8 ? 60 : 30) });
  assert.match(card()!.detail, /The grid is available as backup, so a low pool would transfer to mains\./, 'far from the reserve a declared grid is trusted, by the ladder and by the card');
  for (let k = 21; k <= 40; k++) await m.poll({ panel: 'offline', ...at(k <= 30 ? 14 : 9) });
  assert.equal(r.said().at(-1), socAlarmMessage({ pct: 10, priority: 'critical' }));
  assert.doesNotMatch(card()!.detail, /The grid is available/);
  assert.equal(card()!.severity, 'warning');
  // The voice's red is the alarm about the panel, and stays that: this card comes before it in the list, and one red names one alarm.
  const voice = () => {
    const c = conditionFromAlerts(speakableAlerts(m.board(), Date.now(), () => undefined));
    return { names: pickPrimaryAlert(c.counted, 'red')?.id, criticals: c.criticalFingerprints, warnings: c.warningFingerprints };
  };
  const before = voice();
  assert.equal(before.names, 'telemetry-blind');
  for (let k = 41; k <= 62; k++) await m.poll({ panel: 'offline', ...at(9) });
  assert.equal(card()!.severity, 'critical');
  assert.equal(card()!.title, 'Reserve alarm blind');
  assert.deepEqual(voice(), before);
  assert.deepEqual(m.pushes.slice(from).filter((p) => p.severity === 'critical' && /Reserve alarm blind/.test(p.title)).length, 1);
});
