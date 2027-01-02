import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

/**
 * v1.213.1 — A CANCEL PRESSED WHILE THE ADD-ON WAITS FOR THE PANEL (index.ts runNightActuationTickInner, runForceChargeTick).
 *
 * A device write takes about a second, and up to minutes when the cloud hangs. A cancel pressed during it lands on the live record at
 * once, but the code after the wait could go on with what it had read before it. index.ts cannot be imported by a test, so these run its
 * own text, the panel's answer handed in.
 *
 *  W1 — the reserve's restore, refused or accepted: the cancel survives what is written back.
 *  W2 — Charge Now, one slot after another: none is switched on after a cancel.
 */

const { restoreTaken } = await import('../src/nightChargeActuator.js');
const INDEX = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const cut = (from: string, to: string): string => {
  const a = INDEX.indexOf(from);
  assert.ok(a >= 0 && INDEX.indexOf(from, a + 1) < 0, `one: ${from}`);
  const b = INDEX.indexOf(to, a);
  assert.ok(b > a, to);
  return INDEX.slice(a, b + to.length);
};
const runIn = (body: string, env: object): Promise<unknown> => {
  const js = ts.transpileModule(`async function __run() {\n${body}\n}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  // eslint-disable-next-line no-new-func
  return (new Function('env', `with (env) {\n${js}\nreturn __run(); }`) as (e: object) => Promise<unknown>)(env);
};

const RESTORE = cut("  const r = await setBackupReserveSoc({\n    sn: shp2.sn, targetPct: action.restorePct, source: { ua: 'night-charge-supervised-revert' },",
  "    persistNightActuation({ ...nightActuationMem, revertAttempts: attempts, revertTriedAtMs: nightActuationMem.revertTriedAtMs ?? nowMs, revertEscalated: escalated, lastError: r.message ?? r.code ?? 'revert failed' });\n  }\n");

/** One restore tick: the record as the tick read it, the owner's cancel landing while the panel is asked. */
function restore(answer: object, cancelled: boolean) {
  const record = { day: '2026-12-13', cancelled: false, targetPct: 50, appliedAtMs: 1, revertedAtMs: null, revertAttempts: 0, revertEscalated: false, lastError: null };
  const env: Record<string, any> = {
    state: record, nightActuationMem: { ...record }, shp2: { sn: 'X' }, action: { kind: 'revert', restorePct: 16, gridLossAbort: false }, nowMs: 5, opts: {},
    REVERT_ESCALATE_AFTER: 3, app: { log: { info: () => {}, warn: () => {}, error: () => {} } }, stampLegOutcome: () => {},
    broadcast: { announce: async () => ({ ok: true }) }, noteReserveOrder: () => {}, sendNotification: async () => {}, loadNotifyConfig: () => ({}),
    setBackupReserveSoc: async () => { if (cancelled) env.nightActuationMem = { ...env.nightActuationMem, cancelled: true }; return answer; },
    persistNightActuation: (s: object) => { env.nightActuationMem = { ...s }; },
  };
  return { env, run: () => runIn(RESTORE, env) };
}

test('★★★ W1 a restore the panel refused: a cancel pressed while it was asked is kept, so the next tick still restores', async () => {
  const t = restore({ outcome: 'error', code: 'X', message: 'no' }, true);
  await t.run();
  assert.equal(t.env.nightActuationMem.cancelled, true, 'put back to not cancelled, the record read before the wait lost it');
  assert.deepEqual([t.env.nightActuationMem.revertAttempts, t.env.nightActuationMem.lastError], [1, 'no']);
  assert.equal(t.env.nightActuationMem.revertTriedAtMs, 5, 'v1.227.0 — and from when the panel\'s own reading may confirm it');
  const plain = restore({ outcome: 'error', code: 'X', message: 'no' }, false);
  await plain.run();
  assert.equal(plain.env.nightActuationMem.cancelled, false);
  const held = restore({ outcome: 'error', rateLimited: true }, true);
  await held.run();
  assert.deepEqual([held.env.nightActuationMem.cancelled, held.env.nightActuationMem.revertAttempts], [true, 0]);
});

test('★★ v1.227.0 — a second order for the same restore keeps the time of the first: what the panel sent between the two confirms it', async () => {
  const t = restore({ outcome: 'error', code: 'X', message: 'no' }, false);
  await t.run();
  Object.assign(t.env, { nowMs: 9, state: t.env.nightActuationMem });
  await t.run();
  const s = t.env.nightActuationMem;
  assert.deepEqual([s.revertAttempts, s.revertTriedAtMs], [2, 5]);
  assert.deepEqual([4, 7, 11].map((sentAt) => restoreTaken({ ...s, priorReservePct: 16 }, 16, sentAt)), [false, true, true]);
});

test('★★★ W1 a restore the panel took: the cancel is kept on the record it closes', async () => {
  const t = restore({ outcome: 'success' }, true);
  await t.run();
  assert.deepEqual([t.env.nightActuationMem.cancelled, t.env.nightActuationMem.revertedAtMs], [true, 5]);
});

/** Each loop that switches Charge Now on, slot by slot. */
const LOOPS = ['night-force-charge', 'night-force-charge-retry', 'night-force-charge-retry-early', 'night-force-charge-line-reon'].map((ua) => {
  const call = `on: true, source: { ua: '${ua}' } });`;
  const at = INDEX.indexOf(call);
  assert.ok(at > 0 && INDEX.indexOf(call, at + 1) < 0, ua);
  const from = INDEX.lastIndexOf('    for (const slot of action.slots) {\n', at);
  return { ua, body: INDEX.slice(from, INDEX.indexOf('\n    }\n', at) + 7) };
});

for (const { ua, body } of LOOPS) {
  test(`★★★ W2 Charge Now (${ua}): a cancel between two slots switches no further slot on`, async () => {
    const sent: number[] = [];
    const run = async (cancelAfter: number | null): Promise<string[]> => {
      sent.length = 0;
      const env: Record<string, any> = {
        action: { slots: [1, 2, 3] }, results: [] as string[], rejected: 0, limited: 0, shp2: { sn: 'X' }, nightActuationMem: { cancelled: false },
        setChannelForceCharge: async (o: { slot: number; on: boolean }) => {
          assert.equal(o.on, true);
          sent.push(o.slot);
          if (o.slot === cancelAfter) env.nightActuationMem = { cancelled: true };
          return { outcome: 'success' };
        },
      };
      await runIn(body, env);
      return env.results;
    };
    assert.deepEqual(await run(null), ['ch1 ok', 'ch2 ok', 'ch3 ok']);
    assert.deepEqual(sent, [1, 2, 3]);
    assert.deepEqual(await run(1), ['ch1 ok', 'ch2 not sent (cancelled)', 'ch3 not sent (cancelled)']);
    assert.deepEqual(sent, [1]);
    await run(2);
    assert.deepEqual(sent, [1, 2]);
  });
}
