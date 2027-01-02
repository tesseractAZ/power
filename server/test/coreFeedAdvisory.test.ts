/**
 * v1.230.0 — a battery unit's own connection to EcoFlow's cloud is an advisory where a panel reads the unit (shp2Membership.coreFeedIsAdvisory):
 * on the card, not pushed, not spoken. A unit in a slot that reads as not connected, and a plant without a panel, keep the warning. And the
 * words of a slot's error code; and that index.ts joins the parts that index.ts alone can join.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeAlerts, outageAlerts } from '../src/alerts.js';
import { coreFeedIsAdvisory } from '../src/shp2Membership.js';
import { buildAlertMessage, buildAlertMessageEs } from '../src/ttsService.js';
import type { DeviceSnapshot } from '../src/snapshot.js';

const NOW = Date.now(), HOUR = 3_600_000;
const PANEL = 'PANEXXX00XXX0001', PANEL2 = 'PANEXXX00XXX0002', CORE = 'COREXXX00XXX0001', OTHER = 'COREXXX00XXX0002';
type Slot = { slot: number; sn?: string | null; isConnected: boolean; disconnectReported?: boolean; errorCodeNum?: number; hwConnect?: boolean };

const panel = (sources: Slot[] | null, more: Partial<DeviceSnapshot> = {}): DeviceSnapshot => ({
  sn: PANEL, deviceName: 'House Panel', productName: 'Smart Home Panel 2', online: true, lastUpdated: NOW,
  projection: sources == null ? null : { kind: 'shp2', backupBatPercent: 80, backupReserveSoc: 10, pairedCircuits: [], sources }, ...more,
} as unknown as DeviceSnapshot);
const core = (sn: string, more: Partial<DeviceSnapshot> = {}): DeviceSnapshot => ({
  sn, deviceName: `Core ${sn.slice(-1)}`, productName: 'DELTA Pro Ultra', online: false, lastUpdated: NOW, projection: null, ...more,
} as unknown as DeviceSnapshot);
const map = (...d: DeviceSnapshot[]) => Object.fromEntries(d.map((x) => [x.sn, x]));
const level = (devices: Record<string, DeviceSnapshot>, id: string) => {
  const a = computeAlerts(devices as never).find((x) => x.id === id);
  return a == null ? 'none' : `${a.severity}/${a.priority ?? '-'}`;
};

test('★★★ "Device offline" of a battery unit: an advisory where a panel reads it, or there is a panel and nothing says otherwise', () => {
  const id = `offline-${CORE}`, on: Slot = { slot: 1, sn: CORE, isConnected: true };
  assert.equal(level(map(panel([on]), core(CORE)), id), 'info/low', 'in its slot');
  assert.equal(level(map(panel([{ slot: 1, sn: OTHER, isConnected: true }]), core(CORE)), id), 'info/low', 'in no slot: in use elsewhere, or put away');
  assert.equal(level(map(panel(null), core(CORE)), id), 'info/low', 'the panel has not been read yet');
  assert.equal(level(map(panel([1, 2, 3].map((slot) => ({ slot, sn: null, isConnected: false }))), core(CORE)), id), 'info/low', 'its answer says nothing of the slots');
  assert.equal(level(map(panel([on], { online: false }), core(CORE)), id), 'info/low', 'the panel is away: that has an alarm of its own');
  assert.equal(level(map(panel([on], { online: false }), core(CORE)), `offline-${PANEL}`), 'warning/high');
});

test('★★★ … and a warning in a slot that reads as not connected, whatever another panel has not said, and where there is no panel', () => {
  const id = `offline-${CORE}`, apart: Slot = { slot: 1, sn: CORE, isConnected: false, disconnectReported: true };
  assert.equal(level(map(panel([apart]), core(CORE)), id), 'warning/medium');
  const unread = panel(null, { sn: PANEL2, deviceName: 'Garage Panel' });
  assert.equal(level(map(panel([apart]), unread, core(CORE)), id), 'warning/medium');
  assert.equal(level(map(core(CORE)), id), 'warning/medium', 'its own connection is the only eye there is');
  // Listed twice, and connected in one of them: read.
  const both = map(panel([apart]), panel([{ slot: 2, sn: CORE, isConnected: true }], { sn: PANEL2, deviceName: 'Garage Panel' }), core(CORE));
  assert.equal(coreFeedIsAdvisory(both)(CORE), true);
});

test('★★ the same of a unit whose session went stale, and of a gap in its data', () => {
  const stale = (...p: DeviceSnapshot[]) => level(map(...p, core(CORE, { online: true, lastUpdated: NOW - 2 * HOUR, projection: { kind: 'dpu', packs: [] } as never })), `stale-${CORE}`);
  assert.equal(stale(panel([{ slot: 1, sn: CORE, isConnected: true }])).split('/')[0], 'info');
  assert.equal(stale().split('/')[0], 'warning');
  const gap = { startMs: NOW - 9 * HOUR, endMs: NOW - HOUR, durationMs: 8 * HOUR, detectedAt: NOW - HOUR, sn: CORE } as never;
  const of = (advisory?: (sn: string) => boolean) => outageAlerts([gap], NOW, { enabled: true, minDurationMs: 60_000, recentWindowMs: 24 * HOUR }, () => 'Core 1', () => true, advisory)
    .map((a) => `${a.severity}/${a.priority}`);
  assert.deepEqual([of((sn) => sn === CORE), of(() => false), of()], [['info/low'], ['warning/medium'], ['warning/medium']]);
});

test('★★ the words of a slot\'s error code: what reports it, in both languages; and not while the code is not read', () => {
  const a = computeAlerts(map(panel([{ slot: 3, sn: CORE, isConnected: true, hwConnect: true, errorCodeNum: 63 }])) as never).find((x) => x.id === 'shp2-src-err-3')!;
  assert.equal(a.title, 'Energy source error', 'the title is part of what the voice knows a fault by: another one would be announced again at the update');
  // v1.230.1 — the number the panel gives and the one the EcoFlow app shows, with the app's name for it and its advice
  assert.equal(a.detail, "SHP2 slot 3 reports error code 63. The battery unit in that slot reports it itself. The EcoFlow app shows it as 1063, internal software communication error. Its advice: force the unit to shut down, then switch it on again; if the fault stays, contact customer service. EcoFlow's guide: hold the unit's main power button for 2 to 3 seconds to switch it off, then for 1 second to switch it on.");
  assert.equal(a.fault, 'err63', 'a fault is known by the code of the panel: another mark would announce it again at the update');
  assert.match(buildAlertMessage('red', [a])!, /Energy source error\. The battery unit in slot 3 reports an internal software communication error, code 1063 in the EcoFlow app\./);
  assert.match(buildAlertMessageEs('red', [a])!, /La unidad de batería de la ranura 3 informa un error interno de comunicación del software, código 1063 en la aplicación de EcoFlow\./);
  const other = computeAlerts(map(panel([{ slot: 2, sn: CORE, isConnected: true, hwConnect: true, errorCodeNum: 461 }])) as never).find((x) => x.id === 'shp2-src-err-2')!;
  assert.match(other.detail, / EcoFlow's public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means\.$/);
  assert.match(buildAlertMessage('red', [other])!, /The battery unit in slot 2 reports error code 461\./);
  assert.match(buildAlertMessageEs('red', [other])!, /La unidad de batería de la ranura 2 informa el código de error 461\./);
  const known = computeAlerts(map(panel([{ slot: 1, sn: CORE, isConnected: true, hwConnect: true, errorCodeNum: 511 }])) as never).find((x) => x.id === 'shp2-src-err-1')!;
  assert.match(known.detail, / EcoFlow's code list: high temperature while charging\.$/);
});

test('★★ index.ts: the speakers, the phone, the page and the route hang on the one memory of the criticals', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  for (const line of [
    "  path: config.dataFile('critical-ack.json'),", "  path: config.dataFile('said-alarms.json'),",
    '  onCounted: (counted) => { countedByVoice = counted; },', '  counted: () => countedByVoice,', '  ack: criticalAck,',
    '  namedAloudAt: (fp) => broadcast.namedAloudAt(fp),', '  alerts: () => store.get().alerts ?? [],',
    "  pushesWarnings: () => loadNotifyConfig().minSeverity === 'warning',",
    '  canPush: () => isConfigured(loadNotifyConfig()),', '  allowed: (a) => isPriorityEnabled(priorityOf(a)),', // v1.231.0
    '    return s == null ? null : recorder.runSince?.(s.sn, s.metric, s.code, Date.now() - CODE_RUN_LOOKBACK_MS) ?? null;',
    '  push: async (msg) => { const cfg = loadNotifyConfig(); if (isConfigured(cfg)) await sendNotification(cfg, msg); },',
    '  announce: (priority, message, messageEs, breaksQuiet) => broadcast.announce(priority, message, messageEs, { selfRetried: true, quietHeld: !breaksQuiet }),',
  ]) assert.equal(src.split(`\n${line}\n`).length - 1, 1, line);
  assert.match(src, /criticals: criticalAck\.view\(s\.alerts \?\? \[\]\) \};/);
  assert.match(src, /'\/api\/criticals\/ack',\n {2}\{ preHandler: \[requireWriteAuth, criticalAckRateLimit\] \},/);
});
