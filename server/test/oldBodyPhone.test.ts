/**
 * v1.225.0 — WHAT THE PHONE IS TOLD WHILE THE CLOUD SERVES A PANEL'S OLDER BODIES.
 *
 * "Resolved" takes evidence: a device that is read and no longer shows the condition (alertMonitor.ts deviceEvidencePositive). An older body is
 * read, and it shows how things stood before. The pool was at 9 % off the grid, critical, pushed; the add-on restarted, the cloud answered with the
 * 30 % body of the evening, and ten minutes later the phone said "Resolved: Backup at or below reserve". In a running process it was the same
 * after five answers without the pool's figures: the store had given up the 9 by then, and took the old 30 for the pool.
 *
 * The real monitor on the real store (helpers/monitorStoreRig.ts), one poll a minute, the grid lost, no Core reporting. Serials are made up.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { night, type NightStep } from './helpers/wholeHouse.js';
import { startRig, closeRig, at, setClock, PANEL, CORE, MIN, panelQuota, listed, peak, type Rig } from './helpers/monitorStoreRig.js';

const T = { timeout: 60_000 };
let rig: Rig | null = null;
const stop = () => { rig?.stop(); rig = null; };
after(() => { stop(); closeRig(); });

type Answer = { pool: number | null; reserve?: number; as?: string; with?: Record<string, unknown> } | { again: string };
/** The house from 14:00 on. `poll`: one answer of the panel a minute; `told`: what has been pushed since it was last asked. */
function house() {
  for (const k of ['NOTIFY_STATE_PATH', 'DIGEST_STATE_PATH', 'CLEARED_LOG_PATH', 'ALERT_ONSET_PATH', 'SHADOW_WITNESS_PATH', 'POOL_UNKNOWN_PATH', 'HOUSE_PANEL_PATH']) {
    const f = process.env[k]!; if (existsSync(f)) unlinkSync(f);
  }
  const pending = process.env.NOTIFY_STATE_PATH!.replace(/(\.json)?$/, '-pending.json');
  if (existsSync(pending)) unlinkSync(pending);
  const bodies = new Map<string, Record<string, unknown>>();
  let minute = 0, n = 0, first = true, seen = 0;
  const start = () => { stop(); rig = startRig({ analytics: async (name: string) => (name === 'alarmForecast' ? null : []) }); first = true; seen = 0; };
  start();
  const poll = async (a: Answer): Promise<void> => {
    setClock(at(14) + minute * MIN);
    rig!.store.setDeviceList(listed([[CORE, 0]]));
    let body = 'again' in a ? bodies.get(a.again)! : undefined;
    if (!('again' in a)) {
      body = { ...panelQuota({ pool: a.pool == null ? null : [a.pool, 92_160], reserve: a.reserve ?? 15, gridSta: 0, cores: [CORE] }), 'loadInfo.hall1Watt': Array.from({ length: 12 }, (_, i) => 100 + 7 * i + (i === 0 ? n += 1 : 0)), ...a.with };
      if (a.as) bodies.set(a.as, body);
    }
    rig!.store.setDeviceQuota(PANEL, { ...body! }, 'rest');
    if (first) { rig!.store.markFirstPollSettled(); first = false; }
    await rig!.passes(3);
    minute += 1;
  };
  return {
    poll, restart: start,
    polls: async (n: number, a: Answer) => { for (let i = 0; i < n; i++) await poll(a); },
    told: (): string[] => { const now = rig!.pushes.slice(seen); seen = rig!.pushes.length; return now.map((p) => p.title.replace(/^Power · /, '')); },
    pool: (): number | null => rig!.store.get().devices[PANEL].projection.backupBatPercent,
  };
}
const NEAR = '[High] Backup approaching reserve — Smart Home Panel 2', BELOW = '[Critical] Backup at or below reserve — Smart Home Panel 2';
/** 30 % at 14:00, `evening`; an answer without the pool's figures, `bare`; and down to 9 %, critical and pushed. */
async function atNine() {
  const h = house();
  await h.poll({ pool: 30, reserve: 20, as: 'evening' });
  await h.poll({ pool: null, as: 'bare' });
  for (let pct = 29; pct > 10; pct--) await h.poll({ pool: pct });
  await h.poll({ pool: 10, as: 'ten' });
  await h.poll({ pool: 9 });
  await h.poll({ pool: 9, as: 'nine' });
  assert.deepEqual(h.told(), [NEAR, BELOW], 'premise: both pushed');
  return h;
}

test('★★★ the add-on restarts at 9 %, and for half an hour the cloud answers with the 30 % body of the evening: the pool is unknown, and "Reserve alarm blind" says so; no "Resolved", nothing is raised twice, and the log says why', T, async () => {
  const h = await atNine();
  h.restart();
  await h.polls(30, { again: 'evening' });
  assert.deepEqual([h.pool(), h.told()], [null, ['[High] Reserve alarm blind — Smart Home Panel 2']], '★ "Resolved" twice, ten minutes after the restart, and 30 % on show');
  const held = rig!.logs.filter((l) => /orphan resolve HELD — "Backup at or below reserve/.test(l));
  assert.equal(held.length, 1);
  assert.match(held[0]!, /has answered since the restart only with readings that were old when they came/);
  await h.polls(3, { pool: 8 });
  assert.deepEqual([h.pool(), h.told()], [8, ['Resolved: Reserve alarm blind — Smart Home Panel 2']], 'its own body: the same critical, pushed before');
  await h.polls(8, { pool: 33 });
  assert.deepEqual(h.told().filter((t) => /below reserve/.test(t)).length, 1, 'control: a new body above the reserve is evidence, and ends it');
});

test('★★★ a battery slot of the panel reports an error, pushed; the add-on restarts, and for half an hour the cloud answers with the body of before the error: no "Resolved", for that body shows how the slot stood then', T, async () => {
  const code = (n: number) => ({ 'pd303_mc.backupIncreInfo.Energy1Info.errorCodeNum': n });
  const ofTheSlot = (told: string[]): string[] => told.filter((t) => /Energy source/.test(t));
  const h = house();
  await h.poll({ pool: 60, as: 'evening', with: code(0) });
  await h.polls(6, { pool: 60, with: code(63) });
  assert.deepEqual(ofTheSlot(h.told()), ['[Critical] Energy source error — Smart Home Panel 2'], 'premise: raised after its three minutes, and pushed');
  h.restart();
  await h.polls(30, { again: 'evening' });
  assert.deepEqual(ofTheSlot(h.told()), [], '★ "Resolved: Energy source error" ten minutes after the restart, and the fault stands');
  await h.polls(6, { pool: 59, with: code(63) });
  assert.deepEqual(ofTheSlot(h.told()), [], 'the panel itself: the same fault, pushed before the restart');
  await h.polls(6, { pool: 59, with: code(0) });
  assert.deepEqual(ofTheSlot(h.told()), ['Resolved: Energy source error — Smart Home Panel 2'], 'control: its own word that the code is gone ends it');
});

test('★★★ no restart: five answers without the pool\'s figures, its own or old ones, then the 30 % body for twenty minutes: the pool is unknown and "Reserve alarm blind" says so; no "Resolved" of the critical, and it is not pushed again when the panel answers', T, async () => {
  for (const bare of [{ pool: null }, { again: 'bare' }] as Answer[]) {
    const h = await atNine();
    await h.polls(5, bare);
    await h.polls(8, { again: 'evening' });
    assert.deepEqual([h.pool(), h.told()], [null, []], `${JSON.stringify(bare)}: ★ "Resolved", and the critical once more`);
    await h.polls(12, { again: 'evening' });
    assert.deepEqual([h.pool(), h.told()], [null, ['[High] Reserve alarm blind — Smart Home Panel 2']], `${JSON.stringify(bare)}: unread for a quarter of an hour`);
    await h.polls(5, { pool: 8 });
    assert.deepEqual([h.pool(), h.told()], [8, ['Resolved: Reserve alarm blind — Smart Home Panel 2']], JSON.stringify(bare));
  }
});

test('★★★ at 9 % the panel once says 57, which is false: said again by the cloud, or by the panel ten minutes later with nothing but old bodies between, it is no truer: no "Resolved", and the critical is not pushed twice', T, async () => {
  for (const [what, then] of [
    ['the cloud serves the 57 and the 9 of before it in turn', async (h: Awaited<ReturnType<typeof atNine>>) => { await h.poll({ pool: 57, as: 'false' }); for (let i = 0; i < 20; i++) { await h.poll({ again: 'nine' }); await h.poll({ again: 'false' }); } }],
    ['a 57, nine old bodies, and a 58', async (h: Awaited<ReturnType<typeof atNine>>) => { await h.polls(12, { again: 'ten' }); await h.poll({ pool: 57 }); await h.polls(9, { again: 'ten' }); await h.poll({ pool: 58 }); }],
  ] as const) {
    const h = await atNine();
    await then(h);
    assert.deepEqual([h.pool(), h.told()], [9, []], `${what}: ★ "Resolved: Backup at or below reserve", with 9 % in the pool`);
    await h.polls(4, { pool: 8 });
    assert.deepEqual([h.pool(), h.told()], [8, []], `${what}: its own figure at once, and the same critical`);
  }
});

test('★★★ the Charge Now check is told when the answer that says how the slots are set FIRST came: a switch-off is confirmed by one from after it, and by nothing older', T, async () => {
  const h = house();
  const readMinAgo = (): number | null => { const at = peak.getLastPeakDrawObservation()?.slotsReadAtMs; return at == null ? null : Math.round((Date.now() - at) / MIN); };
  await h.poll({ pool: 60, as: 'evening' });
  assert.equal(readMinAgo(), 0);
  await h.polls(2, { again: 'evening' });
  assert.equal(readMinAgo(), 2, '★ served again: read when it first came');
  await h.poll({ pool: 59, as: 'last' });
  assert.equal(readMinAgo(), 0);
  await h.polls(3, { again: 'evening' });
  assert.equal(readMinAgo(), 3, '★ an older one says nothing of the slots: the last one is what is known, three minutes old');
  h.restart();
  await h.poll({ again: 'evening' });
  assert.equal(readMinAgo(), null, '★ after a restart nothing but an older one is known');
  await h.poll({ pool: 58 });
  assert.equal(readMinAgo(), 0);
});

test('★★★ two older bodies in turn for fifty minutes: "Panel data is stale" from the fifth minute on; the add-on restarts, and nothing new comes: no "Resolved" until the panel says something new', { timeout: 120_000 }, () => {
  const stale = (pushed: Array<{ min: number; title: string }>): Array<[number, string]> => pushed.filter((p) => /Panel data is stale/.test(p.title)).map((p) => [Math.floor(p.min), p.title.replace('Power · ', '').split(' — ')[0]!]);
  for (const [what, steps, ends, held] of [
    ['they go on: the alarm stands again before the sweep of the tenth minute', [{ min: 20, panel: 'in-turn' }, { min: 10, panel: 'ok' }], 86, 0],
    ['an outage that lets go for some minutes, with old bodies, and none of its parts is long enough for the alarm: ★ "Resolved" at minute 75, and the alarm again a minute later', [{ min: 2, panel: 'offline' }, { min: 4, panel: 'in-turn' }, { min: 4, panel: 'offline' }, { min: 2, panel: 'in-turn' }, { min: 10, panel: 'ok' }], 78, 1],
    ['control: the panel itself answers from the restart on, the alarm never stands in this process, and the sweep resolves it', [{ min: 20, panel: 'ok' }], 75, 0],
  ] as Array<[string, NightStep[], number, number]>) {
    const dir = mkdtempSync(join(tmpdir(), 'old-bodies-house-'));
    try {
      const before = night({ dir, reserve: 15, steps: [{ min: 15, panel: 'ok', cores: 'ok', gridSta: 1, pool: 60 }, { min: 50, panel: 'in-turn' }] });
      assert.deepEqual(stale(before.pushed), [[20, '[Critical] Panel data is stale']], '★ raised five minutes after the first of them, as over one body that comes again and again');
      const since = night({ dir, reserve: 15, steps });
      assert.deepEqual(stale(since.pushed), [[ends, 'Resolved: Panel data is stale']], `${what}: at its first new body`);
      assert.equal(since.log.filter((l) => /orphan resolve HELD — "Panel data is stale.*only with readings it had sent before it; not a recovery/.test(l)).length, held, what);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
