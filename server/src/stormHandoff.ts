/**
 * stormHandoff.ts — v1.220.1. The id of a storm alert, and which weather product is a WORSENING of which.
 *
 * A storm alert's id carries the name of the National Weather Service product (analytics.ts stormPrepAlerts), so when
 * the service raises a watch to a warning one id leaves the alert set and another enters it. To the alert monitor that
 * leaving is indistinguishable from an end. On 2026-12-22 at 05:00 the phone read "Resolved: Freeze Watch" with a Freeze
 * Warning in force: a false all-clear, and the warning itself was still held for the morning digest.
 *
 * alertMonitor.ts resolveHandoffOwner asks `stormSuccessor` and withholds the "Resolved:" while the product that took
 * over is in force. Only a worsening of the SAME hazard counts. A product that is lowered (a warning to a watch or an
 * advisory), one that ends, and one that ends beside an unrelated hazard are resolved as before.
 *
 * Pure: product names in, ids out. The names are those of api.weather.gov/alerts/types.
 */

export const STORM_ID_PREFIX = 'storm-';

/** The alert id of a weather product. One home, so one alert per product in force, whatever the message number. */
export function stormAlertId(event: string): string {
  return `${STORM_ID_PREFIX}${event}`.replace(/[^a-zA-Z0-9-]/g, '_').slice(0, 96);
}

/** The hazards of the products, in the words the Weather Service itself uses in Spanish (weather.gov/mfl/EngSpaDict: its list of
 *  products, and for a hard freeze and blowing dust its words for the thing); Extreme Heat, Extreme Cold and Tropical Storm by the
 *  same pattern. */
const HAZARD_ES: Readonly<Record<string, string>> = {
  Tornado: 'Tornado', 'Severe Thunderstorm': 'Tormenta Severa', 'Flash Flood': 'Inundaciones Repentinas', Flood: 'Inundaciones',
  'Winter Storm': 'Tormenta Invernal', Blizzard: 'Ventisca', 'Ice Storm': 'Tormenta de Hielo', 'Lake Effect Snow': 'Nieve por Efecto Lago',
  'High Wind': 'Vientos Fuertes', 'Extreme Wind': 'Viento Extremo', Hurricane: 'Huracán', 'Tropical Storm': 'Tormenta Tropical',
  'Excessive Heat': 'Calor Excesivo', 'Extreme Heat': 'Calor Extremo', Heat: 'Calor', Freeze: 'Congelación', 'Dust Storm': 'Tormenta de Polvo',
  'Red Flag': 'Bandera Roja', 'Fire Weather': 'Incendios', 'Snow Squall': 'Turbonada de Nieve', 'Extreme Cold': 'Frío Extremo',
  'Wind Chill': 'Sensación Térmica', 'Hard Freeze': 'Congelación Fuerte', 'Blowing Dust': 'Ventisca de Polvo',
};
const LEVEL_ES: Readonly<Record<string, string>> = { Warning: 'Aviso', Watch: 'Vigilancia', Advisory: 'Advertencia' };

/** v1.223.0 — the Spanish title of a storm alert. It names the EVENT, as the English one does ("Aviso de Tornado"): the title is
 *  the one part of the Spanish pass that is in Spanish, and a critical's is said again at its end. A product with no name here is
 *  given in English, as the weather services and the phone print it, never as an unnamed alert. */
export function stormTitleEs(event: string): string {
  const m = /^(.+) (Warning|Watch|Advisory)$/.exec(event);
  const hazard = m && Object.hasOwn(HAZARD_ES, m[1]) ? HAZARD_ES[m[1]] : null;
  return `${m && hazard ? `${LEVEL_ES[m[2]]} de ${hazard}` : `Alerta meteorológica, ${event}`}, se recomienda cargar el respaldo`;
}

/**
 * The upgrades whose names do not say so. Every other upgrade keeps the hazard's name and changes the last word (Freeze
 * Watch to Freeze Warning, Extreme Heat Watch to Extreme Heat Warning), which `sameHazardWarning` below reads.
 * The most dangerous product is listed first: with two in force, that is the one named as the successor.
 */
const UPGRADES: ReadonlyArray<readonly [from: string, to: readonly string[]]> = [
  ['Winter Storm Watch', ['Blizzard Warning', 'Ice Storm Warning', 'Winter Storm Warning', 'Lake Effect Snow Warning']],
  ['Winter Storm Warning', ['Blizzard Warning', 'Ice Storm Warning']],
  ['Severe Thunderstorm Watch', ['Tornado Warning', 'Tornado Watch', 'Severe Thunderstorm Warning']],
  ['Severe Thunderstorm Warning', ['Tornado Warning']],
  ['Flood Watch', ['Flash Flood Warning', 'Flood Warning']],
  ['Flash Flood Watch', ['Flash Flood Warning', 'Flood Warning']],
  ['Flood Warning', ['Flash Flood Warning']],
  ['Tropical Storm Watch', ['Hurricane Warning', 'Hurricane Watch', 'Tropical Storm Warning']],
  ['Tropical Storm Warning', ['Hurricane Warning']],
  ['Fire Weather Watch', ['Red Flag Warning']],
];
const UPGRADES_BY_ID: ReadonlyMap<string, readonly string[]> =
  new Map(UPGRADES.map(([from, to]) => [stormAlertId(from), to.map(stormAlertId)]));

/** `storm-<hazard>_Watch` or `storm-<hazard>_Advisory` to `storm-<hazard>_Warning`; null for any other id. */
function sameHazardWarning(id: string): string | null {
  const m = /^(storm-.+)_(?:Watch|Advisory)$/.exec(id);
  return m ? `${m[1]}_Warning` : null;
}

/** The storm alert in `currentIds` that is a worsening of `id`'s hazard, or null: `id` is not a storm alert, or its
 *  hazard ended or was lowered. */
export function stormSuccessor(id: string, currentIds: ReadonlySet<string>): string | null {
  if (!id.startsWith(STORM_ID_PREFIX)) return null;
  const worse = [...(UPGRADES_BY_ID.get(id) ?? []), sameHazardWarning(id)];
  return worse.find((w): w is string => w != null && currentIds.has(w)) ?? null;
}
