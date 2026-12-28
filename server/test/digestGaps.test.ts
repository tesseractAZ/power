/**
 * v1.220.2 — the morning digest, through the REAL alert monitor (quiet hours 23:00–05:00, digest 06:00, site time UTC−7):
 *   (a) "self-resolved HH:MM" is the time the alert left the set, not the time its "Resolved" could be sent;
 *   (b) a held line prints the alert as it stands at 06:00, with a "last read" note when its source cannot be read;
 *   (c) the quiet-hours exception for a runtime or pack end is for the three-minute wait's overrun only.
 * Harness as in nightAlertsHonest.test.ts.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-digest-gaps-'));
process.env.DB_PATH = join(ROOT, 'ecoflow.db');
Object.assign(process.env, { ALERT_EVAL_MS: '40', ALERT_FEED_BUDGET_MS: '300', ALERT_DEBOUNCE_MS: '0', SITE_TIMEZONE: 'America/Phoenix', NOTIFY_QUIET_HOURS: '23-05', NOTIFY_DIGEST_HOUR: '6', ALERT_ONSET_PATH: join(ROOT, 'alert-onset.json') });
for (const k of ['NOTIFY_CHANNEL', 'SUPERVISOR_TOKEN', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'CRITICAL_BREAKS_QUIET_HOURS', 'GRID_PRESENCE_ENTITY']) delete process.env[k];

const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const monitorModule = await import('../src/alertMonitor.js');
const { startAlertMonitor } = monitorModule;
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');

type Alert = { id: string; title: string; severity: 'info' | 'warning' | 'critical'; [k: string]: unknown };
const at = (h: number, m = 0, day = 0, s = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, s);
const setClock = (ms: number) => { offset = ms - realNow(); notePollOk(Date.now()); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stops: Array<() => void> = [];
beforeEach(() => {
  for (const s of stops.splice(0)) s();
  resetAlertOnsetCacheForTests();
  if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
});
after(() => { for (const s of stops.splice(0)) s(); clearInterval(keepAlive); rmSync(ROOT, { recursive: true, force: true }); });

const alert = (id: string, title: string, severity: Alert['severity'] = 'warning', extra: Record<string, unknown> = {}): Alert =>
  ({ id, title, severity, category: 'Battery', device: 'System', detail: `${title} detail`, source: 'threshold', ...extra });

function house(name: string) {
  const files = { notify: join(ROOT, `${name}-notify.json`), digest: join(ROOT, `${name}-digest.json`), cleared: join(ROOT, `${name}-cleared.json`) };
  const h = {
    standing: [] as Alert[],
    pushes: [] as Array<{ t: number; title: string; body: string }>,
    logs: [] as string[],
    failing: false as boolean | string,
    /** Called with each new store before the monitor starts, and again by a test to feed it. */
    prep: null as null | ((store: any) => void),
    store: null as any,
    passes: async (_n: number) => {},
    go: async (ms: number, ...standing: Alert[]) => { h.standing = standing; setClock(ms); await h.passes(4); },
    start: async (ms: number, ...standing: Alert[]) => {
      for (const s of stops.splice(0)) s();
      h.standing = standing;
      setClock(ms);
      process.env.NOTIFY_STATE_PATH = files.notify; process.env.DIGEST_STATE_PATH = files.digest; process.env.CLEARED_LOG_PATH = files.cleared;
      const store = new SnapshotStore();
      h.store = store;
      h.prep?.(store);
      store.markFirstPollSettled();
      const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => h.logs.push(m), (m: string) => h.logs.push(m), {
        analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : n === 'curtailmentAlerts' ? h.standing : []) } as any,
        stormPrep: async () => [],
        captureLrFeatures: (async () => null) as any,
        send: (async (_cfg: unknown, m: { title: string; body: string }) => {
          if (h.failing === true || (h.failing && m.title.includes(h.failing))) throw new Error('the channel is down');
          h.pushes.push({ t: Date.now(), title: m.title, body: m.body });
        }) as any,
      });
      stops.push(() => mon.stop());
      h.passes = async (n: number) => {
        const from = mon.stats().evalPasses;
        const t0 = realNow();
        while (mon.stats().evalPasses < from + n) {
          if (realNow() - t0 > 15_000) throw new Error(`no ${n} evaluations in 15 s\n${h.logs.slice(-20).join('\n')}`);
          await sleep(5);
        }
      };
      await h.passes(4);
    },
    titles: () => h.pushes.map((p) => p.title.replace(/^Power · /, '')),
    resolved: () => h.titles().filter((t) => t.startsWith('Resolved:')),
    digest: () => h.pushes.find((p) => p.title.startsWith('Power · Morning digest')),
    record: (id: string) => (existsSync(files.notify) ? JSON.parse(readFileSync(files.notify, 'utf8')) as Record<string, { sent: boolean; owed?: boolean } | undefined> : {})[id],
  };
  return h;
}

/* ══ a. the end the digest reports is when the alert left the set ═══════════════════════════════════ */

test('★★★ a: pushed by day, held again at night as a critical, ended at 01:00: the digest says 01:00, not the 05:00 of its "Resolved"', { timeout: 60_000 }, async () => {
  const h = house('a-plain');
  const FAN = (s: Alert['severity'] = 'warning') => alert('fan-odd-thing', 'Unrelated', s);
  await h.start(at(13));
  await h.go(at(14), FAN());
  assert.deepEqual(h.titles(), ['[High] Unrelated'], 'control: pushed by day');
  await h.go(at(23, 30), FAN('critical'));
  await h.go(at(1, 0, 1));
  await h.go(at(3, 0, 1));
  assert.deepEqual(h.resolved(), [], 'control: its "Resolved" waits for the quiet hours to end');
  await h.go(at(5, 0, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Unrelated']);
  await h.go(at(6, 0, 1));
  assert.ok(h.digest()!.body.includes('• [Critical] Unrelated — fired 14:00, self-resolved 01:00 (11h00m)'), h.digest()!.body);
});

test('★★ a: an end that waited out its three-minute dwell is dated at the end, and one that came back is dated at its last end', { timeout: 60_000 }, async () => {
  const h = house('a-dwell');
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime');
  const FAN = alert('fan-odd-thing', 'Unrelated', 'critical');
  await h.start(at(13));
  await h.go(at(14), alert('fan-odd-thing', 'Unrelated'));
  await h.go(at(23, 30), RUN, FAN);
  await h.go(at(0, 30, 1), FAN);           // the runtime alert is missing for two minutes, inside its three-minute wait …
  await h.go(at(0, 32, 1), RUN, FAN);      // … and back: that was no end, and it is not the end the digest reports
  await h.go(at(1, 0, 1), RUN);            // the critical is gone …
  await h.go(at(1, 40, 1), RUN, FAN);      // … and back: that was no end
  await h.go(at(2, 0, 1), FAN);            // the runtime alert ends at 02:00; said to be over at 02:03
  await h.go(at(2, 2, 1), FAN);
  await h.go(at(2, 3, 1, 5), FAN);
  await h.go(at(4, 0, 1));                 // the critical ends at 04:00
  await h.go(at(5, 0, 1));
  await h.go(at(6, 0, 1));
  const body = h.digest()!.body;
  assert.ok(body.includes('• [High] Projected runtime — fired 23:30, self-resolved 02:00 (2h30m)'), body);
  // The critical left the set at 01:00 and that episode was closed there (its "Resolved" for the day's card is owed until
  // 05:00); back at 01:40 it is a new episode, and the digest's one line for the id is the newest of the most severe.
  assert.ok(body.includes('• [Critical] Unrelated — fired 01:40, self-resolved 04:00 (2h20m)'), body);
  assert.deepEqual(h.resolved(), ['Resolved: Unrelated'], 'the card of 14:00 is closed once, after the quiet hours');
});

test('★★ a: after a restart at 05:11 a learned alert that ends at 05:12 is dated 05:12, not at the end of the ten-minute warm-up wait', { timeout: 60_000 }, async () => {
  const h = house('a-learned');
  const ODD = alert('odd-pattern-thing', 'Odd pattern', 'warning', { source: 'learned' });
  await h.start(at(20));
  await h.go(at(23, 30), ODD);
  await h.start(at(5, 11, 1), ODD);        // the add-on restarts; the alert still stands
  await h.go(at(5, 12, 1));                // … and ends
  await h.go(at(5, 15, 1));
  await h.go(at(5, 22, 1));
  await h.go(at(6, 0, 1));
  const body = h.digest()!.body;
  assert.ok(body.includes('Odd pattern — fired 23:30, self-resolved 05:12 (5h42m)'), body);
});

test('★★ a: an end that the worse alert of its family followed an hour later is not "self-resolved": ended 01:00, replaced since 02:00', { timeout: 60_000 }, async () => {
  const h = house('a-handoff');
  const NEAR = (s: Alert['severity'] = 'warning') => alert('shp2-near-reserve', 'Backup approaching reserve', s);
  await h.start(at(13));
  await h.go(at(14), NEAR());
  await h.go(at(23, 30), NEAR('critical'));
  await h.go(at(1, 0, 1));
  await h.go(at(2, 0, 1), alert('shp2-below-reserve', 'Backup at reserve', 'critical'));
  await h.go(at(6, 0, 1), alert('shp2-below-reserve', 'Backup at reserve', 'critical'));
  const body = h.digest()!.body;
  assert.ok(body.includes('Backup approaching reserve — fired 14:00, ended 01:00, since 02:00 Replaced: Backup at reserve (11h00m)'), body);
  assert.doesNotMatch(body, /Backup approaching reserve[^\n]*self-resolved/, body);
  assert.deepEqual(h.resolved(), [], 'and no "Resolved" for it while the worse alert stands');
});

test('★★ a: a hand-off in one evaluation keeps the time of the hand-off', { timeout: 60_000 }, async () => {
  const h = house('a-handoff-direct');
  const NEAR = (s: Alert['severity'] = 'warning') => alert('shp2-near-reserve', 'Backup approaching reserve', s);
  const BELOW = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  await h.start(at(13));
  await h.go(at(14), NEAR());
  await h.go(at(23, 30), NEAR('critical'));
  await h.go(at(2, 0, 1), BELOW);
  await h.go(at(6, 0, 1), BELOW);
  assert.ok(h.digest()!.body.includes('Backup approaching reserve — fired 14:00, then at 02:00 Replaced: Backup at reserve'), h.digest()!.body);
});

test('★★ a: a hand-off seen only after the three-minute wait is dated when the worse alert stood and this one was gone', { timeout: 60_000 }, async () => {
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime');
  const BELOW = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  // The pool reaches its reserve at 02:00: the runtime alert leaves and the reserve alarm rises in one evaluation. The
  // monitor sees the hand-off at 02:03, once the wait is over. It happened at 02:00.
  const h = house('a-handoff-wait');
  await h.start(at(20));
  await h.go(at(23, 30), RUN);
  await h.go(at(2, 0, 1), BELOW);
  await h.go(at(2, 2, 1), BELOW);
  await h.go(at(2, 3, 1, 5), BELOW);
  await h.go(at(6, 0, 1), BELOW);
  assert.ok(h.digest()!.body.includes('Projected runtime — fired 23:30, then at 02:00 Replaced: Backup at reserve'), h.digest()!.body);
  assert.deepEqual(h.resolved(), [], 'guard: a hand-off is not an end');

  // The runtime alert is missing from 02:00 and the reserve alarm rises at 02:02, inside the wait: replaced at 02:02, not
  // at 02:00, when no worse alert stood.
  const g = house('a-handoff-late');
  await g.start(at(20));
  await g.go(at(23, 30), RUN);
  await g.go(at(2, 0, 1));
  await g.go(at(2, 2, 1), BELOW);
  await g.go(at(2, 3, 1, 5), BELOW);
  await g.go(at(6, 0, 1), BELOW);
  assert.ok(g.digest()!.body.includes('Projected runtime — fired 23:30, then at 02:02 Replaced: Backup at reserve'), g.digest()!.body);
});

/* ══ c. the quiet-hours exception for a runtime / pack end is for the dwell's overrun only ══════════════ */

test('★★★ c: an end of 22:58 whose first sends failed is not pushed at 02:00: it waits for 05:00, and its record survives a restart', { timeout: 60_000 }, async () => {
  const h = house('c-late');
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 5h to reserve');
  await h.start(at(20));
  await h.go(at(22, 40), RUN);
  await h.go(at(22, 58));
  h.failing = true;                        // Home Assistant is down from 23:00
  await h.go(at(23, 2));
  await h.go(at(23, 10));
  await h.go(at(1, 59, 1));
  h.failing = false;                       // … and back at 02:00
  await h.go(at(2, 0, 1));
  assert.deepEqual(h.resolved(), [], '★ nothing is pushed at 02:00');
  assert.equal(h.record(RUN.id)?.owed, true, '★ the failed "Resolved" is owed: its record is on file for the next start too');
  await h.go(at(4, 59, 1));
  assert.deepEqual(h.resolved(), []);
  await h.go(at(5, 0, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Projected runtime 5h to reserve'], 'said once the quiet hours end');
  assert.equal(h.record(RUN.id), undefined);

  // No send failed here: the monitor did not evaluate between 22:58 and 23:10 (a send that hung, a stalled host). The
  // wait is long over at 23:10, and the "Resolved" is not sent in the quiet hours.
  const s = house('c-stalled');
  await s.start(at(20));
  await s.go(at(22, 40), RUN);
  await s.go(at(22, 58));
  await s.go(at(23, 10));
  await s.go(at(2, 0, 1));
  assert.deepEqual(s.resolved(), [], '★ first evaluated at 23:10: not pushed in the night');
  await s.go(at(5, 0, 1));
  assert.deepEqual(s.resolved(), ['Resolved: Projected runtime 5h to reserve'], 'said once the quiet hours end');

  const g = house('c-in-time');            // control: the designed case is untouched
  await g.start(at(20));
  await g.go(at(22, 40), RUN);
  await g.go(at(22, 58));
  await g.go(at(23, 2));
  assert.deepEqual(g.resolved(), ['Resolved: Projected runtime 5h to reserve'], 'an end of 22:58 is still said at 23:02');
});

test('★★ c: the same end, with a restart at 01:00: the card is still closed after the quiet hours', { timeout: 60_000 }, async () => {
  const h = house('c-restart');
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 5h to reserve');
  await h.start(at(20));
  await h.go(at(22, 40), RUN);
  await h.go(at(22, 58));
  h.failing = true;
  await h.go(at(23, 2));
  await h.go(at(23, 10));
  h.failing = false;
  await h.start(at(1, 0, 1));
  await h.go(at(1, 30, 1));
  assert.deepEqual(h.resolved(), [], 'not in the quiet hours');
  await h.go(at(5, 0, 1));
  await h.go(at(5, 1, 1));
  assert.equal(h.resolved().length, 1, h.titles().join(' | '));
  assert.match(h.resolved()[0], /^Resolved: Projected runtime 5h to reserve/);
});

/* ══ b. the held line: as the alert stands now, and when its source was last read ═══════════════════════ */

const PANEL = 'PANEXXX00XXX0001';
const LISTED = (online: number) => [{ sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online }] as any[];
const BODY = { 'backupIncreInfo.backupBatPer': 80, 'backupIncreInfo.backupFullCap': 61_440, 'backupIncreInfo.backupDischargeRmainBatCap': 49_152 };

test('★★ a: an alert that vanished while its device was dark (01:00 to 03:00) and is absent once it is read again ended at 03:00 (control: so it is today)', { timeout: 60_000 }, async () => {
  const h = house('a-dark');
  let dark = false;
  const poll = () => { h.store.setDeviceList(LISTED(dark ? 0 : 1)); if (!dark) h.store.setDeviceQuota(PANEL, BODY); };
  h.prep = (store) => { h.store = store; poll(); };
  const ODD = alert('fan-odd-thing', 'Unrelated', 'warning', { sourceSn: PANEL });
  const to = async (ms: number, ...standing: Alert[]) => { setClock(ms); poll(); await h.go(ms, ...standing); };
  await h.start(at(20));
  await to(at(23, 30), ODD);
  dark = true;
  await to(at(1, 0, 1));                   // gone from the set, with nothing to read it by: not an end
  await to(at(2, 0, 1));
  dark = false;
  await to(at(3, 0, 1));                   // read again, and absent: the end
  await to(at(6, 0, 1));
  const body = h.digest()!.body;
  assert.ok(body.includes('Unrelated (Smart Home Panel 2) — fired 23:30, self-resolved 03:00 (3h30m)') || body.includes('Unrelated — fired 23:30, self-resolved 03:00 (3h30m)'), body);
});

test('★★★ b: a held alert is listed at 06:00 as it stands then, not with the figure of 23:30', { timeout: 60_000 }, async () => {
  const h = house('b-live');
  const RUN = (left: string) => alert('forecast-runtime-PANEXXX00XXX0001', `Projected runtime ≈ ${left} to reserve`);
  await h.start(at(20));
  await h.go(at(23, 30), RUN('6h 0m'));
  await h.go(at(3, 0, 1), RUN('3h 0m'));
  await h.go(at(5, 59, 1), RUN('0h 11m'));
  await h.go(at(6, 0, 1), RUN('0h 10m'));
  const body = h.digest()!.body;
  assert.ok(body.includes('• [High] Projected runtime ≈ 0h 10m to reserve\n'), body);
  assert.equal(body.includes('6h 0m'), false, '★ six hours of runtime are not promised with ten minutes left');
});

test('★★ b: a held critical that has eased since keeps the line of its most severe hold (control: so it is today)', { timeout: 60_000 }, async () => {
  const h = house('b-eased');
  const BELOW = (s: Alert['severity'], title: string) => alert('shp2-below-reserve', title, s);
  await h.start(at(20));
  await h.go(at(0, 40, 1), BELOW('critical', 'Backup at or below reserve'));
  await h.go(at(2, 0, 1), BELOW('warning', 'Backup at reserve, grid present'));
  await h.go(at(6, 0, 1), BELOW('warning', 'Backup at reserve, grid present'));
  const body = h.digest()!.body;
  assert.ok(body.includes('• [Critical] Backup at or below reserve\n'), body);
  assert.equal(body.includes('grid present'), false, 'not the milder form under the critical\'s place');
});

test('★★★ b: a held alert whose panel has been dark since 01:00 says "(last read 01:00)"; one that is read has no note', { timeout: 60_000 }, async () => {
  const h = house('b-dark');
  let dark = false;
  const poll = () => { h.store.setDeviceList(LISTED(dark ? 0 : 1)); if (!dark) h.store.setDeviceQuota(PANEL, BODY); };
  h.prep = (store) => { h.store = store; poll(); };
  const POOL = (pct: number) => alert('backup-soc-20', `Backup pool low — ${pct}%`, 'warning', { sourceSn: PANEL });
  const FAN = alert('fan-odd-thing', 'Unrelated');
  const to = async (ms: number, ...standing: Alert[]) => { setClock(ms); poll(); await h.go(ms, ...standing); };
  await h.start(at(20));
  await to(at(23, 30), POOL(20), FAN);
  await to(at(0, 30, 1), POOL(19), FAN);
  await to(at(1, 0, 1), POOL(18), FAN);
  dark = true;                              // the cloud lists the panel offline from here; its last reading is kept
  await to(at(1, 10, 1), POOL(18), FAN);
  await to(at(5, 0, 1), POOL(18), FAN);
  await to(at(6, 0, 1), POOL(18), FAN);
  const body = h.digest()!.body;
  assert.ok(body.includes('• [High] Backup pool low — 18% (last read 01:00)\n'), body);
  assert.ok(body.includes('• [High] Unrelated\n'), `an alert with no source device has no note\n${body}`);

  const g = house('b-read');               // control: the same night with the panel read to the end
  let gone = false;
  const pollG = () => { g.store.setDeviceList(LISTED(1)); if (!gone) g.store.setDeviceQuota(PANEL, BODY); };
  g.prep = (store) => { g.store = store; pollG(); };
  const toG = async (ms: number, ...standing: Alert[]) => { setClock(ms); pollG(); await g.go(ms, ...standing); };
  await g.start(at(20));
  await toG(at(23, 30), POOL(20));
  await toG(at(5, 58, 1), POOL(12));
  await toG(at(6, 0, 1), POOL(12));
  assert.ok(g.digest()!.body.includes('• [High] Backup pool low — 12%\n'), g.digest()!.body);
  assert.equal(g.digest()!.body.includes('last read'), false);
});

test('★★ b: the note, pure: the last reading\'s time, the replayed panel, the unreadable percent, the exempt families', () => {
  const note = (monitorModule as Record<string, any>).digestLastReadNote as undefined | ((p: any) => string);
  assert.equal(typeof note, 'function', 'digestLastReadNote is exported');
  const now = at(6, 0, 1);
  const clock = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 16);
  const shp2 = { kind: 'shp2', backupBatPercent: 20 };
  const ask = (dev: any, id = 'backup-soc-20', sourceSn: string | null = PANEL) => note!({ id, ...(sourceSn ? { sourceSn } : {}), deviceSns: [PANEL], devices: dev ? { [PANEL]: dev } : {}, nowMs: now, when: clock });
  assert.equal(ask({ online: true, lastUpdated: now - 60_000, lastTelemetryAtMs: now - 60_000, projection: shp2 }), '', 'read a minute ago');
  assert.equal(ask({ online: false, lastUpdated: at(1, 0, 1), lastTelemetryAtMs: at(1, 0, 1), projection: shp2 }), ' (last read 01:00)', 'offline');
  assert.equal(ask({ online: true, lastUpdated: at(3, 12, 1), projection: shp2 }), ' (last read 03:12)', 'online, no reading for hours');
  assert.equal(ask({ online: false, lastUpdated: at(5, 59, 1), lastTelemetryAtMs: at(1, 0, 1), projection: shp2 }), ' (last read 01:00)', '★ a /status flip renews lastUpdated, not the reading');
  assert.equal(ask({ online: true, lastUpdated: now - 30_000, lastTelemetryAtMs: now - 30_000, contentStaleSinceMs: at(2, 30, 1), projection: shp2 }), ' (last read 02:30)', 'the cloud replays an old reading');
  // v1.225.0 — after a restart an older answer can be all there is: the reading is as old as that one, also once it counts as replayed.
  const older = { online: true, lastUpdated: now - 30_000, lastTelemetryAtMs: now - 30_000, bodyOlder: true, shownBodySinceMs: at(1, 15, 1), projection: shp2 };
  assert.equal(ask(older), ' (last read 01:15)', '★ the answer came half a minute ago, and is of 01:15');
  assert.equal(ask({ ...older, contentStaleSinceMs: at(5, 20, 1) }), ' (last read 01:15)', '★ replayed since 05:20 in this process');
  assert.equal(ask({ online: true, lastUpdated: now - 30_000, lastTelemetryAtMs: now - 30_000, projection: { kind: 'shp2', backupBatPercent: null } }), ' (pool percent not readable now)');
  assert.equal(ask({ online: false, lastUpdated: 0, projection: shp2 }), ' (no reading on hand)', 'not read since the add-on started');
  assert.equal(ask(undefined), ' (no reading on hand)', 'the device is not listed');
  assert.equal(ask({ online: false, lastUpdated: at(1, 0, 1) }, `temp-slot-${PANEL}-warning`, PANEL), '', '★ a panel-slot temperature is read from the panel: its source serial is the dark battery');
  assert.equal(ask({ online: false, lastUpdated: at(1, 0, 1) }, `offline-${PANEL}`, null), '', 'its subject is the absence');
  assert.equal(ask({ online: false, lastUpdated: at(1, 0, 1) }, 'fan-odd-thing', null), '', 'no source device');
  assert.equal(ask({ online: false, lastUpdated: at(1, 0, 1), projection: shp2 }, `forecast-runtime-${PANEL}`, null), ' (last read 01:00)', 'the serial in the id names the source');
});
