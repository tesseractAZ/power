/**
 * v1.220.1 — a weather alert replaced by a more dangerous one for the same hazard is not "resolved" (stormHandoff.ts),
 * and the boot sweep asks the same question as the falling edge (alertMonitor.ts orphanedNotifiedIds).
 *
 * 2026-12-22 05:00: "Resolved: Freeze Watch" with a Freeze Warning in force. The whole flow through the real monitor is
 * in nightAlertsHonest.test.ts; these are the pure rules.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stormAlertId, stormSuccessor } from '../src/stormHandoff.js';
import { readFileSync } from 'node:fs';
import { fallingEdgeFrozenByEvidence, orphanedNotifiedIds, resolveHandoffOwner, type NotifyRecord } from '../src/alertMonitor.js';

/** Every product name of api.weather.gov/alerts/types that ends in Watch, Warning or Advisory (read 2026-12-23). */
const PRODUCTS = ('Air Stagnation Advisory|Ashfall Advisory|Ashfall Warning|Avalanche Advisory|Avalanche Warning|Avalanche Watch|Blizzard Warning|Blowing Dust Advisory|'
  + 'Blowing Dust Warning|Brisk Wind Advisory|Civil Danger Warning|Coastal Flood Advisory|Coastal Flood Warning|Coastal Flood Watch|Cold Weather Advisory|Dense Fog Advisory|'
  + 'Dense Smoke Advisory|Dust Advisory|Dust Storm Warning|Earthquake Warning|Extreme Heat Warning|Extreme Heat Watch|Extreme Cold Warning|Extreme Cold Watch|Extreme Wind Warning|'
  + 'Fire Warning|Fire Weather Watch|Flash Flood Warning|Flash Flood Watch|Flood Advisory|Flood Warning|Flood Watch|Freeze Warning|Freeze Watch|Freezing Fog Advisory|'
  + 'Freezing Spray Advisory|Frost Advisory|Gale Warning|Gale Watch|Hazardous Seas Warning|Hazardous Seas Watch|Heat Advisory|Heavy Freezing Spray Warning|Heavy Freezing Spray Watch|'
  + 'High Surf Advisory|High Surf Warning|High Wind Warning|High Wind Watch|Hurricane Force Wind Warning|Hurricane Force Wind Watch|Hurricane Warning|Hurricane Watch|Ice Storm Warning|'
  + 'Lake Effect Snow Warning|Lake Wind Advisory|Lakeshore Flood Advisory|Lakeshore Flood Warning|Lakeshore Flood Watch|Red Flag Warning|Severe Thunderstorm Warning|Severe Thunderstorm Watch|'
  + 'Small Craft Advisory|Snow Squall Warning|Special Marine Warning|Storm Surge Warning|Storm Surge Watch|Storm Warning|Storm Watch|Tornado Warning|Tornado Watch|Tropical Storm Warning|'
  + 'Tropical Storm Watch|Tsunami Advisory|Tsunami Warning|Tsunami Watch|Typhoon Warning|Typhoon Watch|Wind Advisory|Winter Storm Warning|Winter Storm Watch|Winter Weather Advisory').split('|');

const active = (...events: string[]) => new Set(events.map(stormAlertId));
const next = (from: string, ...events: string[]) => stormSuccessor(stormAlertId(from), active(...events));

test('the id is unchanged by the move: one per product name, the name in it', () => {
  assert.equal(stormAlertId('Freeze Watch'), 'storm-Freeze_Watch');
  assert.equal(stormAlertId('Severe Thunderstorm Warning'), 'storm-Severe_Thunderstorm_Warning');
  assert.equal(stormAlertId('x'.repeat(200)).length, 96);
});

test('★★★ a watch raised to the warning of its own hazard is handed off, for every product that has both', () => {
  const watches = PRODUCTS.filter((p) => p.endsWith(' Watch'));
  const both = watches.filter((w) => PRODUCTS.includes(w.replace(/Watch$/, 'Warning')));
  assert.ok(both.length >= 18, `${both.length} pairs`);
  for (const w of both) {
    const warning = w.replace(/Watch$/, 'Warning');
    assert.equal(next(w, warning), stormAlertId(warning), w);
    assert.equal(next(warning, w), null, `${warning} lowered to ${w}: resolved as before`);
  }
  // The one watch whose warning goes by another name.
  assert.deepEqual(watches.filter((w) => !both.includes(w)), ['Fire Weather Watch']);
  assert.equal(next('Fire Weather Watch', 'Red Flag Warning'), 'storm-Red_Flag_Warning');
});

test('★★★ the upgrades whose name changes, and the most dangerous product named first', () => {
  for (const [from, to] of [
    ['Winter Storm Watch', 'Blizzard Warning'], ['Winter Storm Watch', 'Ice Storm Warning'], ['Winter Storm Watch', 'Lake Effect Snow Warning'],
    ['Winter Storm Warning', 'Blizzard Warning'], ['Winter Storm Warning', 'Ice Storm Warning'],
    ['Severe Thunderstorm Watch', 'Tornado Watch'], ['Severe Thunderstorm Watch', 'Tornado Warning'], ['Severe Thunderstorm Warning', 'Tornado Warning'],
    ['Flood Watch', 'Flash Flood Warning'], ['Flash Flood Watch', 'Flood Warning'], ['Flood Warning', 'Flash Flood Warning'],
    ['Tropical Storm Watch', 'Hurricane Watch'], ['Tropical Storm Watch', 'Hurricane Warning'], ['Tropical Storm Warning', 'Hurricane Warning'],
  ] as const) {
    assert.equal(next(from, to), stormAlertId(to), `${from} → ${to}`);
    assert.equal(next(to, from), null, `${to} → ${from} is a lowering`);
    assert.ok(PRODUCTS.includes(from) && PRODUCTS.includes(to), `${from}, ${to}: products of the service`);
  }
  assert.equal(next('Severe Thunderstorm Watch', 'Severe Thunderstorm Warning', 'Tornado Warning'), 'storm-Tornado_Warning');
});

test('★★★ an end, a lowering and an unrelated hazard still resolve', () => {
  assert.equal(next('Freeze Watch'), null, 'nothing else in force');
  assert.equal(next('Freeze Watch', 'High Wind Warning', 'Extreme Heat Warning'), null, 'another hazard\'s warning is no reason to withhold');
  assert.equal(next('Tornado Watch', 'Severe Thunderstorm Warning'), null, 'the lesser hazard');
  assert.equal(next('Hurricane Watch', 'Tropical Storm Warning'), null, 'the lesser hazard');
  assert.equal(next('Winter Storm Warning', 'Winter Weather Advisory'), null);
  assert.equal(next('Freeze Watch', 'Freeze Watch'), null, 'never its own successor');
  // No product is its own successor or part of a loop: a pair that hands off both ways would leave neither resolved.
  for (const a of PRODUCTS) for (const b of PRODUCTS) assert.ok(!(next(a, b) != null && next(b, a) != null), `${a} / ${b}`);
  assert.equal(stormSuccessor('backup-soc-20', new Set(['shp2-below-reserve'])), null, 'not a storm id');
});

test('★★★ the monitor\'s hand-off rule asks it', () => {
  assert.equal(resolveHandoffOwner('storm-Freeze_Watch', active('Freeze Warning')), 'storm-Freeze_Warning');
  assert.equal(resolveHandoffOwner('storm-Freeze_Watch', active('High Wind Warning')), null);
  assert.equal(resolveHandoffOwner('storm-Freeze_Watch', new Set(['shp2-below-reserve'])), null, 'never the battery\'s pair');
});

const SN = 'COREXXX00XXX0001';
const PANEL = 'PANEXXX00XXX0001';
test('★★★ every other id that leaves the set by getting worse is handed to the worse one, and only to its own', () => {
  for (const [id, owner, other] of [
    ['shp2-near-reserve', 'shp2-below-reserve', `shp2-below-reserve-${PANEL}`],
    [`shp2-near-reserve-${PANEL}`, `shp2-below-reserve-${PANEL}`, 'shp2-below-reserve'],
    ['host-temp-warn', 'host-temp-crit', 'host-pressure-crit'],
    ['host-pressure-warn', 'host-pressure-crit', 'host-temp-crit'],
    [`temp-cell-${SN}-4-warning`, `temp-cell-${SN}-4-critical`, `temp-cell-${SN}-3-critical`],
    [`temp-mos-${SN}-4-warning`, `temp-mos-${SN}-4-critical`, `temp-cell-${SN}-4-critical`],
    [`temp-board-${SN}-4-warning`, `temp-board-${SN}-4-critical`, `temp-mos-${SN}-4-critical`],
    [`mppt-hv-temp-${SN}-warning`, `mppt-hv-temp-${SN}-critical`, `mppt-lv-temp-${SN}-critical`],
    [`vdiff-warn-${SN}-1`, `vdiff-crit-${SN}-1`, `vdiff-crit-${SN}-2`],
    [`soh-warn-${SN}-1`, `soh-crit-${SN}-1`, `vdiff-crit-${SN}-1`],
    [`forecast-imbalance-${SN}-1`, `vdiff-crit-${SN}-1`, `vdiff-crit-${SN}-2`],
    [`forecast-imbalance-${SN}-1`, `vdiff-warn-${SN}-1`, `soh-crit-${SN}-1`],
    [`msg-rate-floor-${PANEL}`, `offline-${PANEL}`, `offline-${SN}`],
    [`msg-rate-floor-${SN}`, `offline-spare-${SN}`, `offline-${PANEL}`],
  ]) {
    assert.equal(resolveHandoffOwner(id, new Set([other, owner])), owner, `${id} → ${owner}`);
    assert.equal(resolveHandoffOwner(id, new Set([other])), null, `${id}: not to ${other}`);
    assert.equal(resolveHandoffOwner(id, new Set()), null, `${id}: a real end resolves`);
    assert.equal(resolveHandoffOwner(owner, new Set([id])), null, `${owner} → ${id} is a step down: it resolves`);
  }
});

test('★★★ the ids of the table are the ids of their producers', () => {
  const src = readFileSync(new URL('../src/alerts.ts', import.meta.url), 'utf8') + readFileSync(new URL('../src/analytics.ts', import.meta.url), 'utf8')
    + readFileSync(new URL('../src/messageRateFloorAlert.ts', import.meta.url), 'utf8');
  for (const s of ["'shp2-near-reserve'", '`shp2-near-reserve${sfx}`', "'shp2-below-reserve'", '`shp2-below-reserve${sfx}`', "crit ? 'host-temp-crit' : 'host-temp-warn'",
    "crit ? 'host-pressure-crit' : 'host-pressure-warn'", '`${opts.idBase}-${sev}`', 'idBase: `temp-cell-${', 'idBase: `temp-mos-${', 'idBase: `temp-board-${', 'idBase: `mppt-${slug}-temp-${',
    '`vdiff-warn-${', '`vdiff-crit-${', '`soh-warn-${', '`soh-crit-${', '`forecast-imbalance-${', '`offline-${d.sn}`', '`offline-spare-${d.sn}`', 'msg-rate-floor-']) assert.ok(src.includes(s), s);
});

test('★★★ a pool percent nobody can read ends no battery alert, however fresh the panel\'s answer', () => {
  const NOW = 1_800_000_000_000;
  const frozen = (id: string, pct: number | null | undefined, sourceSn: string | undefined = PANEL, kind = 'shp2') => fallingEdgeFrozenByEvidence({
    id, sourceSn, deviceSns: [PANEL], nowMs: NOW,
    devices: { [PANEL]: { online: true, lastUpdated: NOW - 1_000, projection: { kind, ...(pct === undefined ? {} : { backupBatPercent: pct }) } } },
  });
  for (const id of ['shp2-below-reserve', 'shp2-near-reserve', 'backup-soc-20', `backup-soc-20-${PANEL}`, `shp2-below-reserve-${PANEL}`]) {
    assert.equal(frozen(id, null), true, `${id}: unreadable`);
    assert.equal(frozen(id, undefined), true, `${id}: absent`);
    assert.equal(frozen(id, 45), false, `${id}: read, and not low: it ended`);
    assert.equal(frozen(id, 0), false, `${id}: zero is a reading`);
  }
  assert.equal(frozen(`forecast-runtime-${PANEL}`, null, undefined), true, 'its panel is in its id');
  for (const id of ['shp2-src-err-3', 'circuit-overload-4', 'shp2-pool-out', 'reserve-alarm-blind']) assert.equal(frozen(id, null), false, `${id} is not read off the percent`);
  assert.equal(frozen('shp2-below-reserve', null, PANEL, 'dpu'), false);
});

test('★★ an overloaded circuit names its panel, so a panel that goes dark does not end it', () => {
  const src = readFileSync(new URL('../src/alerts.ts', import.meta.url), 'utf8');
  assert.match(src, /id: `circuit-overload-\$\{pc\.primaryCh\}`,[^\n]*sourceSn: shp2\.sn,/);
  assert.match(src, /id: `circuit-overload-\$\{pc\.primaryCh\}\$\{sfx\}`,[^\n]*sourceSn: panel\.sn,/);
});

test('★★ one low-battery level falling to the next is handed to it; a rise, and another panel, are not', () => {
  const owner = (id: string, ...now: string[]) => resolveHandoffOwner(id, new Set(now));
  assert.equal(owner('backup-soc-60', 'backup-soc-40'), 'backup-soc-40');
  assert.equal(owner('backup-soc-60-PANEXXX00XXX0002', 'backup-soc-40-PANEXXX00XXX0002'), 'backup-soc-40-PANEXXX00XXX0002');
  assert.equal(owner('backup-soc-60', 'backup-soc-50', 'backup-soc-8'), 'backup-soc-8', 'the lowest, by number');
  assert.equal(owner('backup-soc-40', 'backup-soc-60'), null, 'a recovery');
  assert.equal(owner('backup-soc-60', 'backup-soc-40-PANEXXX00XXX0002'), null, 'the other panel');
  assert.equal(owner('backup-soc-60-PANEXXX00XXX0002', 'backup-soc-40'), null);
  assert.equal(owner('backup-soc-60', 'backup-soc-40', 'shp2-near-reserve'), 'shp2-near-reserve', 'the reserve pair first');
  assert.equal(owner('forecast-runtime-PANEXXX00XXX0001', 'backup-soc-40'), null, 'a level is no projection of the runtime');
});

const sweep = (ids: string[], currentIds: string[], over: Partial<Parameters<typeof orphanedNotifiedIds>[0]> = {}) => orphanedNotifiedIds({
  persisted: new Map<string, NotifyRecord>(ids.map((id) => [id, { ts: 1, sent: true, sev: 'warning' }])),
  currentIds: new Set(currentIds), trackedIds: new Set(currentIds), notifyResolved: true, minSeverity: 'warning',
  nowMs: 0, holdUntilMs: 1, unevaluable: () => false, ...over,
});

test('★★★ the boot sweep: a battery alert that got worse across a restart is handed off, not "Resolved" and not forgotten', () => {
  for (const [id, owner] of [
    ['backup-soc-20', 'shp2-below-reserve'], ['backup-soc-30', 'shp2-near-reserve'], ['forecast-runtime-COREXXX00XXX0001', 'shp2-below-reserve'],
    ['system-audible-degraded', 'system-audible-unreachable'], ['storm-Freeze_Watch', 'storm-Freeze_Warning'],
  ]) {
    assert.deepEqual(sweep([id], [owner]), { resolve: [], drop: [], hold: [], handedOff: new Map([[id, owner]]) }, id);
    assert.deepEqual(sweep([id], []), { resolve: [id], drop: [], hold: [], handedOff: new Map() }, `${id}: a real recovery still resolves`);
  }
});

test('★★ the sweep names a hand-off only where a "Resolved:" was owed and could be judged', () => {
  const owner = ['shp2-below-reserve'];
  assert.deepEqual(sweep(['backup-soc-20'], owner, { unevaluable: () => true }), { resolve: [], drop: [], hold: ['backup-soc-20'], handedOff: new Map() }, 'held while its source cannot be judged');
  assert.deepEqual(sweep(['backup-soc-20'], owner, { notifyResolved: false }).handedOff, new Map(), 'nothing owed, nothing withheld');
});
