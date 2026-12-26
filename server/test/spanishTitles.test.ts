/**
 * v1.223.0 — THE SPANISH PASS NAMES EVERY ALARM IN SPANISH. The second pass reads an alert's detail in English by design
 * (docs/reference/10 §8.3), so its title is the one thing it says of WHAT is wrong. It is looked up by the alert's family (the
 * id's prefix), and a family that was not in the table was read with its English title: the blind alarm system, the alarm host,
 * a pack's temperatures, the weather, the learned alerts. One title was wrong: a battery that switched itself off (codes 500 to
 * 599) was called an inverter error.
 *
 *  (1) the walk: every family of alerts in src/ is in the table, or on the list below of those the voice never names;
 *  (2) the families whose English title varies under one id, from their real producers;
 *  (3) the whole announcement of each: no English title in it, the critical's repetition included;
 *  (4) the alarm host's temperature is one of its processor: "at the SoC" was read "at the state of charge".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import type { Alert } from '../src/alerts.js';
import type { DeviceSnapshot } from '../src/snapshot.js';
import { buildAlertMessage, buildAlertMessageEs, verbalizeForTts } from '../src/ttsService.js';
import { conditionFromAlerts } from '../src/broadcast.js';
import { blindAlertContext, telemetryBlindAlerts, type PollFailureCause } from '../src/telemetryBlind.js';
import { computeAlerts } from '../src/alerts.js';
import { stormTitleEs } from '../src/stormHandoff.js';
import { HOST_TEMP_MAX_AGE_MS, _resetHostTempForTest, sampleHostTemp } from '../src/hostThermal.js';

const SRC = new URL('../src/', import.meta.url);

/** Families the voice never names, each with the reason it is off the speakers. */
const NEVER_SPOKEN: Record<string, string> = {
  'backup-soc': 'its audible is the SoC ladder (conditionFromAlerts drops it)',
  'forecast-runtime': 'its audible is the runway alarm (dropped)',
  'system-outage': 'a report of something over (dropped)',
  'system-audible-unreachable': 'about the speakers themselves (dropped)',
  'system-audible-degraded': 'about the speakers themselves (dropped)',
  'msg-rate-floor': 'pushed only (dropped)',
  'soiling-pv': 'audible: false', 'peak-idle-pool': 'audible: false', 'ems-volt': 'info, audible: false',
  'balancing': 'info', 'forecast-soh': 'info', 'forecast-low-solar': 'info', 'pv-curtailment-active': 'info', 'grid-offgrid': 'info',
  'offline-spare': 'info', 'stale-spare': 'info',
};
const spoken = (id: string, title: string, more: Partial<Alert> = {}): Alert =>
  ({ id, title, severity: 'critical', category: 'Battery', device: 'x', detail: '', ...more });
/** The Spanish title the pass reads for an alert of this id, or null where it reads the English one. */
const spanishTitle = (id: string, more: Partial<Alert> = {}): string | null => {
  const said = /Sistema de baterías[^.]*\. ([^.]+)\./.exec(buildAlertMessageEs('red', [spoken(id, 'Zebra crossing', more)]))?.[1] ?? '';
  return said === 'Zebra crossing' ? null : said;
};

/** Every family an alert in src/ is made with: the literal its id begins with, comments left out. */
function families(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of readdirSync(SRC).filter((f) => f.endsWith('.ts') && !['audioAssets.ts', 'chimeConfig.ts', 'alertPriority.ts', 'siteTimeHa.ts', 'tariff.ts'].includes(f))) {
    const code = readFileSync(new URL(file, SRC), 'utf8').replace(/\/\*[^]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
    const literals = [
      ...code.matchAll(/\bid(?:Base)?:\s*(?:[^\n,`']*?)?[`']([a-z][a-z0-9-]+)/g), // id: 'soh-crit-…', id: crit ? 'host-temp-crit' : …
      ...code.matchAll(/\bid(?:Base)?:\s*[^\n,`']*\?\s*[`'][^`']+[`']\s*:\s*[`']([a-z][a-z0-9-]+)/g), // … : 'host-temp-warn'
      ...code.matchAll(/_ALERT_ID(?:_PREFIX)? = '([a-z][a-z0-9-]+)'/g), ...code.matchAll(/\bSTORM_ID_PREFIX = '([a-z-]+)'|PANEL_SLOT_TEMP_ID_PREFIX = '([a-z-]+)'/g),
    ];
    for (const m of literals) { const id = (m[1] ?? m[2])!.replace(/-$/, ''); if (!found.has(id)) found.set(id, file); }
  }
  // Not alerts: a day's load kinds (analytics.ts), the groups of the incident list (alertMonitor.ts).
  for (const id of ['ac', 'dehumidifier', 'ev', 'pool', 'water', 'info', 'inc', 'inc-core', 'inc-system']) found.delete(id);
  // `mppt-<hv|lv>-temp`: the two channels are values of a table.
  assert.ok(found.delete('mppt'), 'premise: the walk finds the MPPT temperatures'); for (const ch of ['hv', 'lv']) found.set(`mppt-${ch}-temp`, 'alerts.ts');
  // `peer-<metric>`: the metrics are values of a table; the cell spread's outlier is a warning that is pushed only.
  found.delete('peer'); for (const metric of ['temp', 'soh', 'soc']) found.set(`peer-${metric}`, 'analytics.ts');
  return found;
}

test('★★★ every family of alerts the voice can name has a Spanish title', () => {
  const all = families();
  for (const known of ['telemetry-blind', 'shp2-pool-out', 'temp-slot', 'storm', 'peak-grid-draw', 'host-temp-warn', 'dpu-err', 'cell-ovp', 'reserve-alarm-blind', 'baseline', 'temp-cell'])
    assert.ok(all.has(known), `premise: the walk finds ${known}`);
  assert.ok(all.size >= 45, `premise: ${all.size} families found`);
  const without = [...all].filter(([id]) => !(id in NEVER_SPOKEN) && id !== 'shp2-below-reserve' && spanishTitle(`${id}-X`) == null && spanishTitle(id) == null)
    .map(([id, file]) => `${id} (${file})`);
  // Those always made with their own Spanish title: one for each of two texts, blindAlarmVoice.ts, stormHandoff.ts stormTitleEs.
  assert.deepEqual(without, ['shp2-multi-panel (alerts.ts)', 'reserve-alarm-blind (alerts.ts)', 'storm (stormHandoff.ts)']);
});

test('★★ the list of families the voice never names is true of the count that decides it', () => {
  for (const id of ['backup-soc', 'forecast-runtime', 'system-outage', 'system-audible-unreachable', 'system-audible-degraded', 'msg-rate-floor', 'soiling-pv', 'peak-idle-pool', 'shp2-below-reserve'])
    assert.equal(conditionFromAlerts([spoken(`${id}-X`, 'x')]).crit, 0, id);
  assert.equal(conditionFromAlerts([spoken('telemetry-blind', 'x')]).crit, 1, 'control');
});

test('★★★ a whole announcement: no English title in it, the repetition of a critical included', () => {
  const rows: Array<[Alert, string]> = [
    [spoken('telemetry-blind', 'Alarm system is blind — no telemetry', { category: 'Connectivity' }), 'Sistema de alarma a ciegas, sin telemetría'],
    [spoken('host-temp-crit', 'Alarm host overheating', { category: 'Connectivity' }), 'Equipo de la alarma sobrecalentado'],
    [spoken('host-pressure-crit', 'Alarm host under critical pressure', { category: 'Connectivity' }), 'Equipo de la alarma sobrecargado al límite'],
    [spoken('temp-slot-X-critical', 'Battery overheating (panel slot reading)', { category: 'Thermal', coreNum: 1 }), 'Temperatura alta de batería, según el panel'],
    [spoken('temp-cell-X-2-critical', 'Core 1 · Pack 2 cells overheating', { category: 'Thermal', coreNum: 1, packNum: 2 }), 'Temperatura alta en las celdas de la batería'],
    [spoken('temp-mos-X-2-critical', 'Core 1 · Pack 2 MOSFETs overheating', { category: 'Thermal', coreNum: 1, packNum: 2 }), 'Temperatura alta en los transistores de la batería'],
    [spoken('storm-Tornado_Warning', 'Tornado Warning — pre-charge recommended', { category: 'Grid', spokenTitleEs: stormTitleEs('Tornado Warning') }), 'Aviso de Tornado, se recomienda cargar el respaldo'],
    [spoken('mppt-hv-temp-X-critical', 'Core 1 HV MPPT overheating', { category: 'Thermal' }), 'Temperatura alta en el MPPT de alto voltaje'],
    [spoken('mppt-lv-temp-X-critical', 'Core 1 LV MPPT overheating', { category: 'Thermal' }), 'Temperatura alta en el MPPT de bajo voltaje'],
  ];
  for (const [a, es] of rows) {
    const said = buildAlertMessageEs('red', [a]);
    assert.equal(said.split(`${es}.`).length - 1, 2, `the title, and once more in the repetition: ${said}`);
    assert.ok(!said.includes(verbalizeForTts(a.title)), said);
    assert.ok(buildAlertMessage('red', [a]).includes(verbalizeForTts(a.title)), 'the English pass as it was');
  }
  // …and the warnings: the title once.
  for (const [id, es] of [['host-temp-warn', 'Equipo de la alarma caliente'], ['host-pressure-warn', 'Equipo de la alarma sobrecargado'], ['host-power-undervoltage', 'Bajo voltaje en el equipo de la alarma'],
    ['tts-render-degraded', 'Fallas en la voz de la alarma'], ['pack-defective-X-2', 'Batería defectuosa, requiere servicio'], ['temp-board-X-2-warning', 'Temperatura alta en la tarjeta de la batería'],
    ['temp-shunt-X-2-warning', 'Temperatura alta en el sensor de corriente de la batería'], ['temp-cold-X-2', 'Batería fría'], ['forecast-soc-dip', 'Se prevé el respaldo por debajo de la reserva'],
    ['forecast-imbalance-X-2', 'Desequilibrio de celdas en aumento'], ['peer-temp-X-2', 'Temperatura distinta de la de las demás baterías'], ['peer-soh-X-2', 'Salud distinta de la de las demás baterías'],
    ['peer-soc-X-2', 'Carga distinta de la de las demás baterías'], ['baseline-ch3_w-X', 'Lectura fuera de lo habitual para esta hora'], ['peak-grid-draw', 'Carga de las baterías desde la red en horas pico']] as const) {
    const said = buildAlertMessageEs('yellow', [spoken(id, 'Zebra crossing', { severity: 'warning' })]);
    assert.ok(said.includes(` ${es}.`) && !said.includes('Zebra'), said);
  }
});

const NOW = 1_797_000_000_000;
const fleet = (): Record<string, DeviceSnapshot> => ({
  PANEL: { sn: 'PANEL', deviceName: 'House Panel', online: true, lastUpdated: NOW, lastQuotaAtMs: NOW, projection: { kind: 'shp2' } } as unknown as DeviceSnapshot,
  CORE1: { sn: 'CORE1', deviceName: 'Core 1', online: true, lastUpdated: NOW, lastQuotaAtMs: NOW, projection: { kind: 'dpu' } } as unknown as DeviceSnapshot,
});
const blind = (cause: PollFailureCause | null): Alert => {
  const failure = cause == null ? null : { cause, sns: ['PANEL'] };
  return telemetryBlindAlerts({ blind: true, blindForMs: 9 * 60_000, reason: 'stale', failure, errorKind: null } as unknown as Parameters<typeof telemetryBlindAlerts>[0], NOW,
    blindAlertContext(fleet(), failure as Parameters<typeof blindAlertContext>[1], NOW, { staleMs: 5 * 60_000 }))[0]!;
};

test('★★★ the blind alarm of the panel alone is not said to be one of the whole alarm system: each cause in its own words', () => {
  const said = (cause: PollFailureCause | null) => { const a = blind(cause); return { en: verbalizeForTts(a.title), es: buildAlertMessageEs('red', [a]).split(' Conectividad. ')[1]!.split('.')[0]! }; };
  assert.deepEqual(said(null), { en: 'Alarm system is blind, no telemetry', es: 'Sistema de alarma a ciegas, sin telemetría' });
  assert.deepEqual(said('shp2-content-frozen'), { en: 'Panel data is stale, grid presence unknown', es: 'Datos del panel sin actualizar, no se sabe si hay red eléctrica' });
  assert.deepEqual(said('shp2-fetch-failed'), { en: 'Panel is not answering, grid presence unconfirmed', es: 'El panel no responde, red eléctrica sin confirmar' });
  assert.deepEqual(said('shp2-not-polled'), { en: 'Panel is offline to the cloud, grid presence unconfirmed', es: 'Panel desconectado de la nube, red eléctrica sin confirmar' });
});

const core = (sysErrCode: number): Record<string, DeviceSnapshot> => ({
  CORE1: { sn: 'CORE1', deviceName: 'Core 1', productName: 'DELTA Pro Ultra', online: true, lastUpdated: Date.now(), lastQuotaAtMs: Date.now(), lastTelemetryAtMs: Date.now(), projection: { kind: 'dpu', sysErrCode, soc: 60, packs: [] } } as unknown as DeviceSnapshot,
});

test('★★★ a battery that switched itself off is not an inverter error in Spanish: codes 500 to 599, by the producer that picks the English title', () => {
  const said = (code: number) => {
    const a = computeAlerts(core(code)).find((x) => x.id === 'dpu-err-CORE1')!;
    return [a.title, /\. ([^.]+)\. (?:Core 1 reports)/.exec(buildAlertMessageEs('red', [a]))?.[1]];
  };
  assert.deepEqual(said(533), ['Battery protection fault', 'Falla de protección de la batería']);
  assert.deepEqual(said(500), ['Battery protection fault', 'Falla de protección de la batería']);
  assert.deepEqual(said(599), ['Battery protection fault', 'Falla de protección de la batería']);
  assert.deepEqual(said(499), ['Inverter error code', 'Código de error del inversor']);
  assert.deepEqual(said(17), ['Inverter error code', 'Código de error del inversor']);
});

const panel = (sn: string, more: object = {}): DeviceSnapshot =>
  ({ sn, deviceName: `Panel ${sn}`, productName: 'Smart Home Panel 2', online: true, lastUpdated: Date.now(), ...more }) as unknown as DeviceSnapshot;

test('★★★ two panels with none pinned, and a pinned one that is gone from the account: the critical of each in its own words', () => {
  const said = (devices: Record<string, DeviceSnapshot>) => {
    const a = computeAlerts(devices).find((x) => x.id === 'shp2-multi-panel')!;
    return [a.title, /Panel inteligente\. ([^.]+)\./.exec(buildAlertMessageEs('red', [a]))?.[1]];
  };
  assert.deepEqual(said({ A: panel('A'), B: panel('B') }), ['Two smart panels, house panel not identified', 'Dos paneles inteligentes, sin identificar cuál es el de la casa']);
  assert.deepEqual(said({ B: panel('B', { housePanelMissing: 'A' }) }), ['House panel not on the account', 'El panel de la casa no está en la cuenta']);
});

test('★★★ a second panel close to its reserve is named in the Spanish pass, as in the English one', () => {
  const at = (sn: string, name: string, pct: number, more: object = {}): DeviceSnapshot => panel(sn, { deviceName: name, lastQuotaAtMs: Date.now(),
    projection: { kind: 'shp2', backupBatPercent: pct, backupReserveSoc: 20, backupFullCapWh: 20_000, backupRemainWh: pct * 200, sources: [], circuits: [], pairedCircuits: [] }, ...more });
  const near = (house: number, garage: number) => computeAlerts({ A: at('A', 'House Panel', house, { housePanel: true }), B: at('B', 'Garage Panel', garage) }, undefined, { present: false, backstopping: false })
    .filter((x) => x.id.startsWith('shp2-near-reserve')).map((a) => [a.id, a.title, /Panel inteligente\. ([^.]+)\./.exec(buildAlertMessageEs('yellow', [a]))?.[1]]);
  assert.deepEqual(near(80, 25), [['shp2-near-reserve-B', 'Garage Panel: backup approaching reserve', 'Garage Panel: respaldo acercándose a la reserva']]);
  assert.deepEqual(near(25, 80), [['shp2-near-reserve', 'Backup approaching reserve', 'Respaldo acercándose a la reserva']]);
});

test('★★ the alarm host\'s temperature is of its processor, as read now and as last read: it was spoken "at the state of charge"', (t) => {
  _resetHostTempForTest();
  t.after(() => _resetHostTempForTest());
  const at = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: at });
  sampleHostTemp(at, () => [86]);
  const heard = () => { const a = computeAlerts({}).find((x) => x.id === 'host-temp-crit')!; return buildAlertMessage('red', [a]); };
  assert.match(heard(), /reads 86 degrees Celsius at its processor, at the pre-throttle line/);
  t.mock.timers.setTime(at + HOST_TEMP_MAX_AGE_MS + 60_000); // the sensor has gone unread
  assert.match(heard(), /was 86 degrees Celsius at its processor/);
  assert.ok(!heard().includes('state of charge'));
});
