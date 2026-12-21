/**
 * v1.219.1 — a malformed broker reply must not end the process.
 *
 * mqtt.js up to 5.17.0 threw outside its error event on a CONNACK whose Server Keep Alive was
 * repeated or cut short (GHSA-8x5f-r7g6-h43w): the add-on's process ended, with the `error`
 * listener both of its MQTT clients carry. The reply comes before any authentication.
 * The client runs in a child process here, so that a throw is an exit code and not a dead suite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const CHILD = `
import net from 'node:net';
import mqtt from 'mqtt';
const reply = Buffer.from(process.env.CONNACK_HEX, 'hex');
const s = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => c.write(reply)); });
s.listen(0, '127.0.0.1', () => {
  const cl = mqtt.connect('mqtt://127.0.0.1:' + s.address().port, { protocolVersion: 5, reconnectPeriod: 20 });
  let errors = 0;
  // The second error is the reconnect: the client went on after the first.
  cl.on('error', () => { errors += 1; if (errors === 2) { console.log('went on'); process.exit(0); } });
  cl.on('connect', () => { console.log('connected'); process.exit(0); });
});
setTimeout(() => { console.log('timed out'); process.exit(3); }, 20000);
`;

/** A CONNACK (session absent, reason 0) with these property bytes. */
function connack(props: number[]): string {
  const body = [0, 0, props.length, ...props];
  return Buffer.from([0x20, body.length, ...body]).toString('hex');
}
function run(props: number[]) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, CONNACK_HEX: connack(props) },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.split('\n').find((l) => /Error/.test(l)) ?? '' };
}

test('★★ a CONNACK whose keep-alive is repeated or cut short is refused; the process goes on and reconnects', () => {
  // Control: the same server with a well-formed keep-alive of 30 s connects.
  assert.deepEqual(run([0x13, 0x00, 0x1e]), { code: 0, out: 'connected', err: '' });
  assert.deepEqual(run([0x13, 0x00, 0x1e, 0x13, 0x00, 0x1e]), { code: 0, out: 'went on', err: '' }, 'repeated');
  assert.deepEqual(run([0x13]), { code: 0, out: 'went on', err: '' }, 'cut short');
});
