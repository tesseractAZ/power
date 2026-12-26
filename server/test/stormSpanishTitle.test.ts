/**
 * v1.223.0 — THE SPANISH TITLE OF A STORM NAMES THE EVENT. The Spanish pass reads an alert's title in Spanish and its detail in
 * English, and a critical's title once more at its end. The storm's title was read in English; "Alerta meteorológica" alone would
 * not have said which: a tornado is acted on in minutes, a winter storm in hours. The names are those the Weather Service uses in
 * Spanish (weather.gov/mfl/EngSpaDict: warning, aviso; watch, vigilancia; advisory, advertencia).
 *
 * api.weather.gov is mocked at the HTTP layer; the alerts are those the production stormPrepAlerts makes of its answer.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';

/* ── environment: set BEFORE any src module is loaded ── */
const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-stormes-'));
process.env.DB_PATH = resolve(ROOT, 'ecoflow.db');
process.env.NWS_ENABLED = 'true';

/** The products the add-on raises whatever their severity (analytics.ts STORM_SEVERE_EVENTS), read from the source. */
const SEVERE = [.../const STORM_SEVERE_EVENTS = new Set\(\[([^\]]+)\]/.exec(readFileSync(new URL('../src/analytics.ts', import.meta.url), 'utf8'))![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const OTHERS = ['Extreme Heat Warning', 'Dust Storm Warning', 'Flash Flood Watch', 'Extreme Cold Warning', 'Extreme Cold Watch', 'Wind Chill Warning', 'Hard Freeze Warning', 'Blowing Dust Warning', 'Heat Advisory',
  'Civil Danger Warning', 'constructor Warning'];

const agent = new MockAgent();
agent.disableNetConnect();
const prevDispatcher = getGlobalDispatcher();
setGlobalDispatcher(agent);
const feature = (event: string) => ({
  id: `urn:oid:2.49.0.1.840.0.${event.replace(/ /g, '')}`,
  properties: { event, severity: 'Extreme', certainty: 'Observed', urgency: 'Immediate', onset: null, effective: null, ends: null, expires: null, headline: `${event} in effect`, description: null, instruction: null, areaDesc: 'Maricopa' },
});
agent.get('https://api.weather.gov')
  .intercept({ path: (p: string) => p.startsWith('/alerts/active'), method: 'GET' })
  .reply(200, JSON.stringify({ features: [...SEVERE, ...OTHERS].map(feature) })).persist();

const { stormPrepAlerts } = await import('../src/analytics.js');
const { stormTitleEs } = await import('../src/stormHandoff.js');
const { buildAlertMessage, buildAlertMessageEs } = await import('../src/ttsService.js');

after(async () => {
  setGlobalDispatcher(prevDispatcher);
  await agent.close();
  rmSync(ROOT, { recursive: true, force: true });
});

const NAMES: Record<string, string> = {
  'Tornado Warning': 'Aviso de Tornado', 'Tornado Watch': 'Vigilancia de Tornado',
  'Severe Thunderstorm Warning': 'Aviso de Tormenta Severa', 'Severe Thunderstorm Watch': 'Vigilancia de Tormenta Severa',
  'Winter Storm Warning': 'Aviso de Tormenta Invernal', 'Blizzard Warning': 'Aviso de Ventisca', 'Ice Storm Warning': 'Aviso de Tormenta de Hielo',
  'High Wind Warning': 'Aviso de Vientos Fuertes', 'Hurricane Warning': 'Aviso de Huracán', 'Hurricane Watch': 'Vigilancia de Huracán',
  'Tropical Storm Warning': 'Aviso de Tormenta Tropical', 'Tropical Storm Watch': 'Vigilancia de Tormenta Tropical',
  'Flash Flood Warning': 'Aviso de Inundaciones Repentinas', 'Excessive Heat Warning': 'Aviso de Calor Excesivo',
  'Extreme Heat Warning': 'Aviso de Calor Extremo', 'Dust Storm Warning': 'Aviso de Tormenta de Polvo', 'Flash Flood Watch': 'Vigilancia de Inundaciones Repentinas', 'Heat Advisory': 'Advertencia de Calor',
  'Extreme Cold Warning': 'Aviso de Frío Extremo', 'Extreme Cold Watch': 'Vigilancia de Frío Extremo', 'Wind Chill Warning': 'Aviso de Sensación Térmica',
  'Hard Freeze Warning': 'Aviso de Congelación Fuerte', 'Blowing Dust Warning': 'Aviso de Ventisca de Polvo',
  // no name of its own here: the event as the service prints it, never an unnamed alert
  'Civil Danger Warning': 'Alerta meteorológica, Civil Danger Warning', 'constructor Warning': 'Alerta meteorológica, constructor Warning',
};

test('★★★ every storm alert the add-on raises is named in the Spanish pass, in its title and once more at the end of a critical', async () => {
  assert.ok(SEVERE.length >= 14, `premise: ${SEVERE.length} products read from the source`);
  const raised = await stormPrepAlerts({});
  assert.equal(raised.length, SEVERE.length + OTHERS.length);
  for (const a of raised) {
    const event = a.title.replace(' — pre-charge recommended', '');
    const said = buildAlertMessageEs('red', [a]);
    assert.ok(NAMES[event], `a product without a row here: ${event}`);
    assert.equal(said.split(`${NAMES[event]}, se recomienda cargar el respaldo.`).length - 1, 2, said);
    assert.equal(a.severity, 'critical');
    assert.ok(buildAlertMessage('red', [a]).includes(`${event}, pre-charge recommended.`), 'the English pass as it was');
  }
  assert.ok(SEVERE.every((e) => !stormTitleEs(e).startsWith('Alerta')), 'each product of the list has a Spanish name');
});

test('★★ the level of a product is not lost: a watch is not said as a warning', () => {
  assert.deepEqual(['Freeze Watch', 'Freeze Warning', 'Lake Effect Snow Advisory'].map((e) => stormTitleEs(e).split(',')[0]), ['Vigilancia de Congelación', 'Aviso de Congelación', 'Advertencia de Nieve por Efecto Lago']);
});
