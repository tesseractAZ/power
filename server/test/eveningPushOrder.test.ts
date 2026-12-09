/**
 * ★★ v1.213.0 (review) — THE EVENING ANNOUNCEMENT'S ORDER (notify.sendPushThenCard).
 *
 * sendNotification posts the drawer card first and the phone push after it. On the evening announcement of a write to arm the card
 * says the write is armed, so a push that then failed left it reading "armed" (for up to the push's timeouts, every minute the job
 * retried) while nothing was. sendPushThenCard sends the push first and posts the card only once the push has gone. A card that fails
 * after the push went is the caller's to log, not a failed announcement; with no push target the card is the delivery itself.
 *
 * Fake Home Assistant through undici's MockAgent: the calls in the order they reach it.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';

process.env.SUPERVISOR_TOKEN = 'test-token';
const { sendPushThenCard } = await import('../src/notify.js');

const calls: string[] = [];
let pushStatus = 200;
let cardStatus = 200;
const agent = new MockAgent();
agent.disableNetConnect();
const prev = getGlobalDispatcher();
setGlobalDispatcher(agent);
const ha = agent.get('http://supervisor');
ha.intercept({ path: '/core/api/services/persistent_notification/create', method: 'POST' })
  .reply(() => { calls.push('card'); return { statusCode: cardStatus, data: '[]' }; }).persist();
ha.intercept({ path: (p: string) => p.startsWith('/core/api/services/notify/'), method: 'POST' })
  .reply((o) => { calls.push(`push:${String(o.path).split('/').pop()}`); return { statusCode: pushStatus, data: pushStatus === 200 ? '[]' : '{"message":"x"}' }; }).persist();
after(async () => { setGlobalDispatcher(prev); await agent.close(); });

const MSG = { title: 'Night-charge: tonight 23:00–05:00, charge to ~76%', body: 'armed', severity: 'info' as const, dedupId: 'night_charge_plan' };
const cfg = (pushTargets: string[], channel: 'ha' | 'none' = 'ha') =>
  ({ channel, pushTargets, criticalBypassDnd: false } as unknown as Parameters<typeof sendPushThenCard>[0]);
const reset = (push = 200, card = 200): void => { calls.length = 0; pushStatus = push; cardStatus = card; };

test('★★★ the push goes first; the card that says "armed" only once it has', async () => {
  reset();
  assert.deepEqual(await sendPushThenCard(cfg(['mobile_app_one']), MSG), { cardError: null });
  assert.deepEqual(calls, ['push:mobile_app_one', 'card']);
});

test('★★★ a push that fails: it throws (the job then tries the speakers), and no card says "armed"', async () => {
  reset(500);
  await assert.rejects(sendPushThenCard(cfg(['mobile_app_one']), MSG), /HA push failed on all 1 target\(s\)/);
  assert.deepEqual(calls, ['push:mobile_app_one']);
});

test('★★ the push went and the card could not be posted: delivered — the card\'s failure is returned, not thrown', async () => {
  reset(200, 500);
  const r = await sendPushThenCard(cfg(['mobile_app_one']), MSG);
  assert.match(String(r.cardError), /HTTP 500/);
  assert.deepEqual(calls, ['push:mobile_app_one', 'card']);
});

test('★★ no push target: the card is the delivery — posted, or thrown when it cannot be; NOTIFY_CHANNEL none sends nothing', async () => {
  reset();
  assert.deepEqual(await sendPushThenCard(cfg([]), MSG), { cardError: null });
  assert.deepEqual(calls, ['card']);
  reset(200, 500);
  await assert.rejects(sendPushThenCard(cfg([]), MSG), /HTTP 500/);
  reset();
  assert.deepEqual(await sendPushThenCard(cfg(['mobile_app_one'], 'none'), MSG), { cardError: null });
  assert.deepEqual(calls, []);
});
