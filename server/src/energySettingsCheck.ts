/**
 * energySettingsCheck.ts — the Energy-settings self-check: the pure rules, the notice planner and the
 * binary sensor's state fields.
 *
 * WHY. Home Assistant's own `energy/validate` reports a missing, unavailable or wrong-class entity, but it
 * accepts any energy counter of the right class in any energy setting, and it compares raw ids only when
 * it rejects a meter used twice. So two mistakes pass it silently: one of Power's entities in a setting
 * where another of Power's entities belongs (Grid to Battery Charge as the grid import; a circuit's power
 * sensor paired with another circuit; Backup Reserve Floor as the battery's state of charge), and the same
 * energy counted in two places (a live counter beside its own "(EcoFlow ledger)" series). This module
 * judges exactly those two, and leaves everything Home Assistant's own check reports to it.
 *
 * Two rules:
 *   R1 wrong-entity   — a Power reference in a judged setting whose unique_id is not in that setting's
 *                       accepted list (SLOTS).
 *   R2 double-counted — one meter in two or more accepted placements of the same kind (the energy sources,
 *                       or the individual devices). A live counter and its EcoFlow-ledger twin are one meter.
 * Holds (the check cannot judge; the state reads unknown and nothing is marked fixed): an entity on Power's
 * device that this version does not publish, an `ecoflow_panel:` statistic it does not know, a Power entity
 * under a key it does not know, an id the registry reply leaves out, and an entity named in an open problem
 * that is no longer in the registry.
 *
 * Fingerprints carry the place and the meter by unique_id, never a rule code, a text or an entity_id: a
 * later release that renames a code or rewords a text, or a user renaming an entity, never announces the
 * same mistake twice.
 *
 * PURE. Imports nothing from the add-on (mqttDiscovery.ts imports the state fields from here). The catalog
 * of Power's ids comes in as an argument (energySettingsHa.ts builds it from the discovery tables).
 */
import { createHash } from 'node:crypto';

/* ── Home Assistant's entity_id grammar (homeassistant/core.py VALID_ENTITY_ID) ──────────────────────── */
const OBJ = '(?!_)[\\da-z_]+(?<!_)';
export const VALID_ENTITY_ID = new RegExp(`^(?!.+__)${OBJ}\\.${OBJ}$`);
/** Entity ids asked about per `config/entity_registry/get_entries` call; a longer list is sent in parts. */
export const GET_ENTRIES_CHUNK = 300;
/** The first Home Assistant whose stored Energy settings have the one-object-per-grid-connection shape. */
export const MIN_HA = { major: 2026, minor: 3 } as const;
/** One problem's text, at most (the sensor's 25 stay well inside Home Assistant's 16 KiB attribute limit). */
export const TEXT_MAX = 400;

/** One `config/entity_registry/get_entries` reply entry (the registry's extended dict; only these fields are read). */
export interface RegEntry {
  entity_id: string;
  platform: string;
  unique_id: string | null;
  device_id?: string | null;
  device_class: string | null;
  original_device_class: string | null;
}
export interface PowerCatalog {
  /** every unique_id Power publishes (discoveryUniqueIds over channels 1..SHP2_CIRCUIT_COUNT) */
  uids: ReadonlySet<string>;
  /** display name per unique_id (the SENSORS name; "circuit N energy" / "circuit N power" for circuits) */
  names: ReadonlyMap<string, string>;
  /** the EcoFlow-ledger statistic ids (VENDOR_STAT_SERIES) and their display names */
  vendor: ReadonlyMap<string, string>;
}

/* ── the role table: the one source the docs test pins ───────────────────────────────────────────────── */
const U = {
  gridE: 'ecoflow_grid_to_home_lifetime_kwh', gridP: 'ecoflow_grid_home_watts',
  pvE: 'ecoflow_pv_lifetime_kwh', pvP: 'ecoflow_fleet_pv_watts', homeE: 'ecoflow_load_lifetime_kwh', homeP: 'ecoflow_panel_load_watts',
  batIn: 'ecoflow_battery_charge_lifetime_kwh', batOut: 'ecoflow_battery_discharge_lifetime_kwh', batNet: 'ecoflow_fleet_battery_net_watts',
  soc: 'ecoflow_backup_pool',
} as const;
export const LEDGER = {
  grid: 'ecoflow_panel:vendor_grid_energy', solar: 'ecoflow_panel:vendor_solar_energy', home: 'ecoflow_panel:vendor_home_energy',
  batIn: 'ecoflow_panel:vendor_battery_in_energy', batOut: 'ecoflow_panel:vendor_battery_out_energy',
} as const;
/** A ledger series and the live counter that meters the same flow are one meter. The home series' twin is reached
 *  through the individual devices (two upstream devices, one on each); Home Assistant allows one home source.
 *  "Battery grid-charge" has no twin: it is accepted nowhere, so every placement of it is already wrong-entity. */
export const LEDGER_TWIN: Readonly<Record<string, string>> = {
  [LEDGER.grid]: U.gridE, [LEDGER.solar]: U.pvE, [LEDGER.home]: U.homeE, [LEDGER.batOut]: U.batOut,
};
/** Power's energy counters that belong in no Energy setting. Grid to Battery Charge counts only the grid energy into the
 *  Cores' AC inputs. Battery Energy from Grid and Battery Energy from Solar split the batteries' charge by source, which
 *  only a battery measured per direction takes, and the battery is measured Only total in and out (PER_DIRECTION): in a
 *  per-direction battery they are wrong for that reason, anywhere else as another meter's energy. The role-coverage test
 *  holds every other energy counter to an accepted place. */
export const NOT_IN_ENERGY: readonly string[] = ['ecoflow_grid_import_lifetime_kwh', 'ecoflow_battery_from_grid_lifetime_kwh', 'ecoflow_battery_from_solar_lifetime_kwh'];

const NO_EXPORT = 'Power publishes no export counter, so none of its entities belongs here.';
const NO_RETURN = 'Power publishes no separate grid-return power sensor; set Grid Power (Home) as Standard.';
const SIGN = 'It already uses Home Assistant\'s sign; set it as Standard.';
const TWO_SENSOR_BAT = 'Power publishes no separate charge and discharge power sensors; set Battery Net as Standard.';
/** docs/guide/entities.md, Energy Dashboard wiring: the battery is measured Only total in and out. Power counts the charge
 *  by source (Battery Energy from Grid and from Solar), but publishes no power sensor per direction, the only power a
 *  battery measured per direction takes. */
export const PER_DIRECTION = 'Power publishes no battery power sensor per direction, the only power a battery measured per direction takes (not Battery Net), so the battery would leave the Now tab. Measure it as Only total in and out with Battery Energy In and Battery Energy Out.';
const NOT_GAS = 'None of Power\'s entities measures gas.';
const DEVICE_EXPECT = 'Individual devices take the panel circuits\' energy counters; Home Consumption belongs here only as the upstream device of the circuits.';
const ENERGY = ['energy'];
const POWER = ['power'];

export interface Slot {
  label: string;
  /** the unique_ids (and ledger ids) Power accepts here; a device entry's list is computed per entry */
  accepted: readonly string[];
  /** the sentence a finding adds when nothing of Power's belongs here */
  empty?: string;
  /** the sentence a finding adds instead of naming the accepted entities */
  expect?: string;
  /** the device classes Home Assistant's own validate accepts here; null: it checks none */
  ha: readonly string[] | null;
}
/** key = `${section}.${HA key path}`. */
export const SLOTS: Readonly<Record<string, Slot>> = {
  'grid.stat_energy_from': { label: 'energy imported from the grid', accepted: [U.gridE, LEDGER.grid], ha: ENERGY },
  'grid.stat_energy_to': { label: 'energy exported to the grid', accepted: [], empty: NO_EXPORT, ha: ENERGY },
  'grid.stat_rate': { label: 'grid power', accepted: [U.gridP], ha: POWER },
  'grid.power_config.stat_rate': { label: 'grid power (Standard)', accepted: [U.gridP], ha: POWER },
  'grid.power_config.stat_rate_inverted': { label: 'grid power (Inverted)', accepted: [], empty: SIGN, ha: null },
  'grid.power_config.stat_rate_from': { label: 'grid power drawn (two sensors)', accepted: [U.gridP], ha: null },
  'grid.power_config.stat_rate_to': { label: 'grid power returned (two sensors)', accepted: [], empty: NO_RETURN, ha: null },
  'solar.stat_energy_from': { label: 'solar production', accepted: [U.pvE, LEDGER.solar], ha: ENERGY },
  'solar.stat_rate': { label: 'solar power', accepted: [U.pvP], ha: null },
  'home.stat_energy_to': { label: 'home consumption', accepted: [U.homeE, LEDGER.home], ha: ENERGY },
  'home.stat_rate': { label: 'home power', accepted: [U.homeP], ha: POWER },
  'battery.stat_energy_to': { label: 'energy charged into the battery', accepted: [U.batIn], ha: ENERGY },
  'battery.stat_energy_from': { label: 'energy discharged from the battery', accepted: [U.batOut, LEDGER.batOut], ha: ENERGY },
  'battery.stat_energy_from_grid': { label: 'energy charged from the grid', accepted: [], empty: PER_DIRECTION, ha: ENERGY },
  'battery.stat_energy_from_solar': { label: 'energy charged from solar', accepted: [], empty: PER_DIRECTION, ha: ENERGY },
  'battery.stat_energy_to_home': { label: 'energy discharged to the home', accepted: [], empty: PER_DIRECTION, ha: ENERGY },
  'battery.stat_energy_to_grid': { label: 'energy discharged to the grid', accepted: [], empty: PER_DIRECTION, ha: ENERGY },
  'battery.stat_rate': { label: 'battery power', accepted: [U.batNet], ha: null },
  'battery.power_config.stat_rate': { label: 'battery power (Standard)', accepted: [U.batNet], ha: null },
  'battery.power_config.stat_rate_inverted': { label: 'battery power (Inverted)', accepted: [], empty: SIGN, ha: null },
  'battery.power_config.stat_rate_from': { label: 'battery discharge power (two sensors)', accepted: [], empty: TWO_SENSOR_BAT, ha: null },
  'battery.power_config.stat_rate_to': { label: 'battery charge power (two sensors)', accepted: [], empty: TWO_SENSOR_BAT, ha: null },
  'battery.power_config.stat_rate_from_grid': { label: 'battery power charged from the grid', accepted: [], empty: PER_DIRECTION, ha: POWER },
  'battery.power_config.stat_rate_from_solar': { label: 'battery power charged from solar', accepted: [], empty: PER_DIRECTION, ha: POWER },
  'battery.power_config.stat_rate_to_home': { label: 'battery power discharged to the home', accepted: [], empty: PER_DIRECTION, ha: POWER },
  'battery.power_config.stat_rate_to_grid': { label: 'battery power discharged to the grid', accepted: [], empty: PER_DIRECTION, ha: POWER },
  'battery.stat_soc': { label: 'state of charge', accepted: [U.soc], ha: null },
  'gas.stat_energy_from': { label: 'gas consumed', accepted: [], empty: NOT_GAS, ha: ['energy', 'gas'] },
  'gas.stat_rate': { label: 'gas flow rate', accepted: [], empty: NOT_GAS, ha: ['volume_flow_rate'] },
  'water.stat_energy_from': { label: 'water consumed', accepted: [], ha: ['water'] },
  'water.stat_rate': { label: 'water flow rate', accepted: [], ha: ['volume_flow_rate'] },
  // accepted = the circuit counters, and Home Consumption (or its ledger series) on an upstream device
  'device.stat_consumption': { label: 'device energy', accepted: [], expect: DEVICE_EXPECT, ha: ENERGY },
  // accepted = the entry's own circuit's power sensor (Panel Load on the upstream device)
  'device.stat_rate': { label: 'power sensor', accepted: [], ha: null },
  'device_gas.stat_consumption': { label: 'gas device', accepted: [], empty: NOT_GAS, ha: ['energy', 'gas'] },
  'device_gas.stat_rate': { label: 'gas device flow rate', accepted: [], empty: NOT_GAS, ha: null },
  'device_water.stat_consumption': { label: 'water device', accepted: [], ha: ['water'] },
  'device_water.stat_rate': { label: 'water device flow rate', accepted: [], ha: null },
};
/** Known keys that are deliberately not judged: prices, costs, compensation, capacity, the solar forecast, the upstream device. */
export const NOT_JUDGED: ReadonlySet<string> = new Set([
  'grid.stat_cost', 'grid.stat_compensation', 'grid.entity_energy_price', 'grid.entity_energy_price_export',
  'grid.number_energy_price', 'grid.number_energy_price_export', 'solar.config_entry_solar_forecast',
  'battery.entity_capacity', 'battery.capacity', 'gas.stat_cost', 'gas.entity_energy_price', 'gas.number_energy_price',
  'water.stat_cost', 'water.entity_energy_price', 'water.number_energy_price', 'device.included_in_stat',
  'device_gas.included_in_stat', 'device_water.included_in_stat',
]);
const SECTION_LABEL: Record<string, string> = {
  grid: 'Electricity grid', solar: 'Solar panels', battery: 'Home battery storage', home: 'Home consumption',
  gas: 'Gas consumption', water: 'Water consumption', device: 'Individual devices', device_gas: 'Gas devices', device_water: 'Water devices',
};
export const CIRCUIT_E = /^ecoflow_circuit_(\d+)_lifetime_kwh$/;
export const CIRCUIT_P = /^ecoflow_circuit_(\d+)_watts$/;

/* ── output ────────────────────────────────────────────────────────────────────────────────────────── */
export type Code = 'wrong-entity' | 'double-counted';
export interface Finding {
  fp: string;
  code: Code;
  text: string;
  /** the entity ids (and statistic ids) this instance names; kept on its ledger row, never in the fingerprint */
  refs: string[];
}
export type UnjudgedWhy = 'unrecognised' | 'unknown-statistic' | 'unknown-setting' | 'registry-missing' | 'gone';
export interface Unjudged { why: UnjudgedWhy; ref: string; path: string }
/** A placement of Power's entity left to Home Assistant's own check: its device class is not one Home Assistant's
 *  validate takes in that setting, which Home Assistant reports. Not judged, not a hold; the OFF reason names it. */
export interface ClassSkipped { ref: string; path: string; where: string }
export interface CheckOutput {
  status: 'ok' | 'unsupported';
  configured: boolean;
  findings: Finding[];
  unjudged: Unjudged[];
  /** placements of Power's entities judged */
  judged: number;
  /** placements of Power's entities not judged for their device class (Home Assistant's own report) */
  classSkipped: ClassSkipped[];
  usesPower: boolean;
}

export function haVersionAtLeast(v: string | null, major: number, minor: number): boolean {
  const m = /^(\d+)\.(\d+)/.exec(v ?? '');
  if (!m) return false;
  const a = Number(m[1]); const b = Number(m[2]);
  return a > major || (a === major && b >= minor);
}

/** The entity ids get_entries is asked about: only valid entity ids (the command's schema rejects the WHOLE call on
 *  one invalid id, so external statistics such as `ecoflow_panel:…` are never sent), never a `name` or a `type`;
 *  sorted, each once. */
export function collectStatIds(prefs: unknown): string[] {
  const out = new Set<string>();
  const walk = (o: unknown, key: string | null) => {
    if (typeof o === 'string') { if (key !== 'name' && key !== 'type' && VALID_ENTITY_ID.test(o)) out.add(o); return; }
    if (Array.isArray(o)) { for (const x of o) walk(x, key); return; }
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(prefs, null);
  return [...out].sort();
}
/** The ids in parts of at most GET_ENTRIES_CHUNK, one get_entries call each. */
export function chunkIds(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += GET_ENTRIES_CHUNK) out.push(ids.slice(i, i + GET_ENTRIES_CHUNK));
  return out;
}

/** Fingerprints carry the place and the meter, never the rule's code or text, nor an entity_id. */
export const fpWrong = (slotKey: string, uid: string, partnerUid?: string) => `w|${slotKey}|${uid}${partnerUid ? `|${partnerUid}` : ''}`;
export const fpDouble = (meterUid: string) => `d|${meterUid}`;

type Ref =
  | { kind: 'power'; uid: string; ref: string; cls: string | null; entity: boolean }
  | { kind: 'held'; why: UnjudgedWhy; ref: string }
  | { kind: 'outside' };
type Dim = 'source' | 'device';

export function checkEnergyPrefs(inp: {
  /** the energy/get_prefs result; null = Home Assistant's "No prefs" (not set up) */
  prefs: unknown;
  /** the get_entries replies, merged */
  registry: Readonly<Record<string, RegEntry | null>>;
  haVersion: string | null;
  catalog: PowerCatalog;
  /** entity ids named by an open problem on the ledger: one that is no longer in the registry holds the check */
  watchRefs?: ReadonlySet<string>;
}): CheckOutput {
  const findings: Finding[] = [];
  const unjudged: Unjudged[] = [];
  const classSkipped: ClassSkipped[] = [];
  if (!haVersionAtLeast(inp.haVersion, MIN_HA.major, MIN_HA.minor)) return { status: 'unsupported', configured: false, findings, unjudged, judged: 0, classSkipped, usesPower: false };
  if (inp.prefs == null) return { status: 'ok', configured: false, findings, unjudged, judged: 0, classSkipped, usesPower: false };
  const prefs = obj(inp.prefs);
  const watch = inp.watchRefs ?? new Set<string>();
  let judged = 0;
  let usesPower = false;
  const nameOf = (uid: string) => inp.catalog.names.get(uid) ?? inp.catalog.vendor.get(uid) ?? uid;
  const name = (r: { uid: string; ref: string }) => `${nameOf(r.uid)}${r.ref === r.uid ? '' : ` (${r.ref})`}`;

  // Power's own device(s), from the entities in this reply that Power publishes: an ecoflow_ entity there that this
  // version does not publish cannot be judged. One elsewhere (another EcoFlow bridge) is not Power's.
  const powerDevices = new Set<string>();
  for (const e of Object.values(inp.registry)) {
    if (e && e.platform === 'mqtt' && e.unique_id && inp.catalog.uids.has(e.unique_id) && e.device_id) powerDevices.add(e.device_id);
  }
  const resolve = (stat: unknown): Ref => {
    if (typeof stat !== 'string' || stat === '') return { kind: 'outside' };
    if (stat.startsWith('ecoflow_panel:')) return inp.catalog.vendor.has(stat) ? { kind: 'power', uid: stat, ref: stat, cls: null, entity: false } : { kind: 'held', why: 'unknown-statistic', ref: stat };
    if (!VALID_ENTITY_ID.test(stat)) return { kind: 'outside' };
    const e = inp.registry[stat];
    if (e === undefined) return { kind: 'held', why: 'registry-missing', ref: stat };
    // not in the registry: YAML, a template, or dangling (Home Assistant's validate names a dangling one) — unless it
    // carried an open problem, when its absence is not evidence of a fix
    if (e === null) return watch.has(stat) ? { kind: 'held', why: 'gone', ref: stat } : { kind: 'outside' };
    if (e.platform !== 'mqtt' || !e.unique_id) return { kind: 'outside' };
    if (inp.catalog.uids.has(e.unique_id)) return { kind: 'power', uid: e.unique_id, ref: stat, cls: e.device_class ?? e.original_device_class, entity: true };
    if (/^ecoflow_/.test(e.unique_id) && e.device_id != null && powerDevices.has(e.device_id)) return { kind: 'held', why: 'unrecognised', ref: stat };
    return { kind: 'outside' };
  };
  const held = new Set<string>();
  const push = (u: Unjudged) => { if (!held.has(u.ref)) { held.add(u.ref); unjudged.push(u); } };
  const hold = (r: Ref, path: string, why?: UnjudgedWhy) => {
    if (r.kind === 'held') push({ why: r.why, ref: r.ref, path });
    else if (r.kind === 'power' && why) { usesPower = true; push({ why, ref: r.ref, path }); }
  };
  /** Every string under a key this check does not know: a Power entity there is not judged, and says so. */
  const sweepUnknown = (o: unknown, path: string) => {
    if (typeof o === 'string') { hold(resolve(o), path, 'unknown-setting'); return; }
    if (Array.isArray(o)) { o.forEach((x, i) => sweepUnknown(x, `${path}[${i}]`)); return; }
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) if (k !== 'name' && k !== 'type') sweepUnknown(v, `${path}.${k}`);
  };
  /** A known key that is not judged: a Power entity there still counts as Power's in use; anything held still holds. */
  const sweepKnownSkip = (o: unknown, path: string) => {
    if (typeof o === 'string') { const r = resolve(o); if (r.kind === 'power') usesPower = true; else hold(r, path); return; }
    if (Array.isArray(o)) o.forEach((x, i) => sweepKnownSkip(x, `${path}[${i}]`));
  };

  const uses: Array<{ key: string; meter: string; where: string; ref: string; ledger: boolean }> = [];
  const place = (section: string, nth: string) => `${SECTION_LABEL[section] ?? section}${nth}`;

  /** Judges one reference against a slot; returns the resolved ref only when it is a judged, accepted Power entity. */
  const judge = (slotKey: string, stat: unknown, where: string, path: string, dim: Dim, accepted?: readonly string[], partner?: { uid: string; ref: string }): Ref => {
    const slot = SLOTS[slotKey]!;
    const r = resolve(stat);
    if (r.kind !== 'power') { hold(r, path); return r; }
    usesPower = true;
    // Home Assistant's own validate already reports a device-class mismatch in the settings it checks: not repeated,
    // and not counted as judged; the OFF reason names it.
    if (r.entity && slot.ha && !slot.ha.includes(r.cls ?? '')) {
      classSkipped.push({ ref: r.ref, path, where: `${where}, ${slot.label} (${name(r)})` });
      return { kind: 'outside' };
    }
    judged += 1;
    const ok = accepted ?? slot.accepted;
    if (!ok.includes(r.uid)) {
      const expect = slot.expect ?? (ok.length ? `Power's entity for it is ${ok.map(nameOf).join(' or ')}.` : (slot.empty ?? 'None of Power\'s entities belongs here.'));
      findings.push({
        fp: fpWrong(slotKey, r.uid, partner?.uid), code: 'wrong-entity',
        text: `${where}: ${slot.label} is ${name(r)}. ${expect}`.slice(0, TEXT_MAX),
        refs: partner ? [r.ref, partner.ref] : [r.ref],
      });
      return { kind: 'outside' };
    }
    const meter = LEDGER_TWIN[r.uid] ?? r.uid;
    uses.push({ key: `${dim}|${meter}`, meter, where: `${where}, ${slot.label} (${name(r)})`, ref: r.ref, ledger: !r.entity });
    return r;
  };

  const sources: unknown[] = Array.isArray(prefs.energy_sources) ? prefs.energy_sources : [];
  const count: Record<string, number> = {};
  const totals: Record<string, number> = {};
  for (const s of sources) if (s && typeof s === 'object') { const t = String((s as Record<string, unknown>).type); totals[t] = (totals[t] ?? 0) + 1; }
  sources.forEach((s0, i) => {
    if (!s0 || typeof s0 !== 'object') return;
    const s = s0 as Record<string, unknown>;
    const type = typeof s.type === 'string' ? s.type : '?';
    count[type] = (count[type] ?? 0) + 1;
    const where = place(type, totals[type]! > 1 ? ` #${count[type]}` : '');
    const base = `energy_sources[${i}]`;
    const hasPc = s.power_config != null && typeof s.power_config === 'object';
    for (const [k, v] of Object.entries(s)) {
      if (k === 'type' || k === 'name') continue;
      const key = `${type}.${k}`;
      if (k === 'power_config' && hasPc) {
        for (const [pk, pv] of Object.entries(v as object)) {
          const pkey = `${type}.power_config.${pk}`;
          if (SLOTS[pkey]) judge(pkey, pv, where, `${base}.power_config.${pk}`, 'source');
          else sweepUnknown(pv, `${base}.power_config.${pk}`);
        }
      } else if (k === 'stat_rate' && hasPc && (type === 'grid' || type === 'battery')) {
        sweepKnownSkip(v, `${base}.${k}`); // Home Assistant's mirror of power_config, or its generated sensor
      } else if (SLOTS[key]) judge(key, v, where, `${base}.${k}`, 'source');
      else if (NOT_JUDGED.has(key)) sweepKnownSkip(v, `${base}.${k}`);
      else sweepUnknown(v, `${base}.${k}`);
    }
  });

  const circuitCounters = [...inp.catalog.uids].filter((u) => CIRCUIT_E.test(u));
  /** Each Individual devices entry: its statistic, the statistic it names as its upstream device, and its accepted Power counter. */
  const devices: Array<{ stat: unknown; parent: unknown; cons: { uid: string; ref: string } | null }> = [];
  for (const [listKey, section] of [['device_consumption', 'device'], ['device_consumption_gas', 'device_gas'], ['device_consumption_water', 'device_water']] as const) {
    const list = prefs[listKey];
    if (!Array.isArray(list)) continue;
    list.forEach((d0: unknown, j: number) => {
      if (!d0 || typeof d0 !== 'object') return;
      const d = d0 as Record<string, unknown>;
      const base = `${listKey}[${j}]`;
      // Home Assistant's upstream device: another entry names this one's statistic as the device it is included in.
      const upstream = typeof d.stat_consumption === 'string'
        && list.some((o: unknown, k: number) => k !== j && !!o && typeof o === 'object' && (o as Record<string, unknown>).included_in_stat === d.stat_consumption);
      let cons: { uid: string; ref: string } | null = null;
      for (const [k, v] of Object.entries(d)) {
        if (k === 'name' || k === 'stat_rate') continue;
        const key = `${section}.${k}`;
        if (k === 'stat_consumption') {
          const accepted = section !== 'device' ? undefined : upstream ? [...circuitCounters, U.homeE, LEDGER.home] : circuitCounters;
          const r = judge(key, v, place(section, ''), `${base}.${k}`, 'device', accepted);
          if (r.kind === 'power') cons = { uid: r.uid, ref: r.ref };
        } else if (NOT_JUDGED.has(key)) sweepKnownSkip(v, `${base}.${k}`);
        else sweepUnknown(v, `${base}.${k}`);
      }
      if (section === 'device') devices.push({ stat: d.stat_consumption, parent: d.included_in_stat, cons });
      if (!('stat_rate' in d)) return;
      const key = `${section}.stat_rate`;
      if (section !== 'device') { judge(key, d.stat_rate, place(section, ''), `${base}.stat_rate`, 'device'); return; }
      const m = cons ? CIRCUIT_E.exec(cons.uid) : null;
      const parent = cons != null && (cons.uid === U.homeE || cons.uid === LEDGER.home);
      if (!m && !parent) { sweepKnownSkip(d.stat_rate, `${base}.stat_rate`); return; } // beside a meter not Power's: not judged
      const where = m ? `Individual devices, circuit ${m[1]} (${cons!.ref})` : `Individual devices, upstream device (${cons!.ref})`;
      judge(key, d.stat_rate, where, `${base}.stat_rate`, 'device', m ? [`ecoflow_circuit_${m[1]}_watts`] : [U.homeP], cons!);
    });
  }
  // Home Consumption accepted as an upstream device counts every circuit. Home Assistant subtracts from a device's
  // bar only the entries under it (included_in_stat, followed through other devices), so a circuit counter that does
  // not reach it is counted a second time beside it. The walk is bounded by the list: a loop of Upstream devices ends.
  const homes = devices.filter((e) => e.cons != null && (LEDGER_TWIN[e.cons.uid] ?? e.cons.uid) === U.homeE);
  if (homes.length) {
    const h = homes[0]!.cons!;
    const homeStats = new Set(homes.map((e) => e.stat));
    const byStat = new Map<unknown, (typeof devices)[number]>();
    for (const e of devices) if (!byStat.has(e.stat)) byStat.set(e.stat, e);
    for (const e of devices) {
      const m = e.cons ? CIRCUIT_E.exec(e.cons.uid) : null;
      if (!m) continue;
      let parent = e.parent;
      let reached = false;
      for (let hops = 0; hops < devices.length && typeof parent === 'string'; hops++) {
        if (homeStats.has(parent)) { reached = true; break; }
        parent = byStat.get(parent)?.parent;
      }
      if (reached) continue;
      findings.push({
        fp: fpWrong('device.stat_consumption', e.cons!.uid, U.homeE), code: 'wrong-entity',
        text: `Individual devices, circuit ${m[1]} (${e.cons!.ref}): beside ${name(h)}, which already counts it. Set its Upstream device to ${nameOf(h.uid)}.`.slice(0, TEXT_MAX),
        refs: [e.cons!.ref, h.ref],
      });
    }
  }
  for (const [k, v] of Object.entries(prefs)) {
    if (!['energy_sources', 'device_consumption', 'device_consumption_gas', 'device_consumption_water'].includes(k)) sweepUnknown(v, k);
  }

  const byKey = new Map<string, typeof uses>();
  for (const u of uses) byKey.set(u.key, [...(byKey.get(u.key) ?? []), u]);
  for (const us of byKey.values()) {
    if (us.length > 1) {
      const meter = us[0]!.meter;
      findings.push({
        fp: fpDouble(meter), code: 'double-counted',
        text: `${nameOf(meter)} is counted ${us.length} times: ${us.map((u) => u.where).join('; ')}.${us.some((u) => u.ledger) ? ' A counter and its (EcoFlow ledger) series measure the same energy.' : ''} Keep one.`.slice(0, TEXT_MAX),
        refs: [...new Set(us.map((u) => u.ref))],
      });
    }
  }
  return { status: 'ok', configured: true, findings, unjudged, judged, classSkipped, usesPower };
}
function obj(p: unknown): Record<string, unknown> { return p && typeof p === 'object' ? p as Record<string, unknown> : {}; }

/* ── the ledger and the notice plan ────────────────────────────────────────────────────────────────── */
export interface FpRow {
  cardId: string;
  /** display only; never part of a key */
  code: string;
  raisedAtMs: number;
  fixedAtMs: number | null;
  /** the ids the open problem names now (watchRefs) */
  refs: string[];
  /** its instances' texts as last found: the sensor lists them while it reads unknown */
  texts: string[];
}
/** createdAtMs: when the create was sent (Home Assistant may have taken it without the answer arriving) */
export interface CardRow { createdAtMs: number; dismissedAtMs: number | null }
export interface Ledger { v: 1; fps: Record<string, FpRow>; cards: Record<string, CardRow> }
export const emptyLedger = (): Ledger => ({ v: 1, fps: {}, cards: {} });
export const CARD_PREFIX = 'ecoflow_panel_energy_settings_';
export const cardIdFor = (fps: readonly string[]) => CARD_PREFIX + createHash('sha256').update([...fps].sort().join('\n')).digest('hex').slice(0, 12);
/** The ids the ledger's open problems name: checkEnergyPrefs holds the check when one has left the registry. */
export function openRefs(ledger: Ledger): Set<string> {
  const out = new Set<string>();
  for (const r of Object.values(ledger.fps)) if (r.fixedAtMs == null) for (const id of r.refs) out.add(id);
  return out;
}
/** The ledger's open problems, one per instance as last found, in the order they were raised: what the sensor lists
 *  while it reads unknown. */
export function openProblems(ledger: Ledger): Array<{ code: string; text: string }> {
  return Object.entries(ledger.fps)
    .filter(([, r]) => r.fixedAtMs == null)
    .sort(([a, x], [b, y]) => x.raisedAtMs - y.raisedAtMs || (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([, r]) => r.texts.map((text) => ({ code: r.code, text })));
}

export interface NoticePlan { newFindings: Finding[]; cardId: string | null; fixFps: string[]; dismissCards: string[] }
/** PURE. Nothing is fixed or dismissed on a check that left anything unjudged, or that did not run. A card is
 *  dismissed only once every problem on it is verified fixed, and never the card this run creates. */
export function planNotices(ledger: Ledger, out: CheckOutput): NoticePlan {
  if (out.status !== 'ok') return { newFindings: [], cardId: null, fixFps: [], dismissCards: [] };
  const present = new Set(out.findings.map((f) => f.fp));
  const open = (fp: string) => { const r = ledger.fps[fp]; return r != null && r.fixedAtMs == null; };
  const newFindings = out.findings.filter((f) => !open(f.fp));
  const newFps = [...new Set(newFindings.map((f) => f.fp))];
  const cardId = newFps.length ? cardIdFor(newFps) : null;
  const fixFps = out.unjudged.length ? [] : Object.keys(ledger.fps).filter((fp) => open(fp) && !present.has(fp));
  const fixed = new Set(fixFps);
  const stillOpen = (fp: string) => open(fp) && !fixed.has(fp);
  const dismissCards = Object.entries(ledger.cards)
    .filter(([id, c]) => id !== cardId && c.dismissedAtMs == null && !Object.entries(ledger.fps).some(([fp, r]) => r.cardId === id && stillOpen(fp)))
    .map(([id]) => id);
  return { newFindings, cardId, fixFps, dismissCards };
}
/** The card's one-time text: every new instance, one line each (several under one fingerprint included). It is in
 *  the past tense, so it stays true after a partial fix; where to see what is still open depends on whether the
 *  sensor is published. */
export function cardBody(newFindings: readonly Finding[], opts: { sensorPublished: boolean }): string {
  const lines = newFindings.map((f) => `- ${f.text}`);
  const n = newFindings.length;
  const open = opts.sensorPublished
    ? 'The Energy Settings Problem sensor lists what is still open.'
    : 'The add-on\'s /api/energy-settings-check lists what is still open.';
  return `Power checked Home Assistant's Energy settings and found ${n === 1 ? 'a problem' : `${n} problems`} with its entities:\n${lines.join('\n')}\n\nThe settings are under Settings, Dashboards, Energy. ${open}`;
}

/* ── the binary sensor's state ─────────────────────────────────────────────────────────────────────── */
/** Two missed 6-hour checks and a margin: an older verdict reads unknown. */
export const STALE_MAX_MS = 13 * 3600_000;
export const PROBLEMS_ATTR_MAX = 25;
export interface View {
  lastSuccess: { atMs: number; out: CheckOutput } | null;
  lastAttempt: { atMs: number; ok: boolean; failure: string | null } | null;
  /** why the check does not run at all here (no Supervisor access) */
  blocked?: string | null;
  /** the ledger's open problems (openProblems): listed while the state is unknown */
  open?: ReadonlyArray<{ code: string; text: string }>;
}
function unjudgedReason(u: Unjudged): string {
  switch (u.why) {
    case 'unrecognised': return `${u.ref} is on Power's device but is not an entity this version of Power publishes`;
    case 'unknown-statistic': return `${u.ref} is a statistic under Power's source that this version of Power does not know`;
    case 'unknown-setting': return `Power's ${u.ref} is in an Energy setting this check does not know (${u.path})`;
    case 'gone': return `${u.ref}, named in an open problem, is not in Home Assistant's entity registry now`;
    default: return `Home Assistant did not report ${u.ref}`;
  }
}
/** At most this many placements left to Home Assistant's class check are named in the OFF reason; the rest are counted. */
export const CLASS_SKIPPED_NAMED_MAX = 5;
/** The OFF reason's last sentence when a placement of Power's entity was left to Home Assistant's own class check: it
 *  was not judged, so the reason says which, instead of counting it among the placements found in place. */
export function classSkippedClause(skipped: readonly ClassSkipped[]): string {
  if (skipped.length === 0) return '';
  const named = skipped.slice(0, CLASS_SKIPPED_NAMED_MAX).map((c) => c.where);
  const rest = skipped.length - named.length;
  return `. Left to Home Assistant's own check, which reports a device class it does not take there: ${named.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}`;
}
/** ON while a fresh check found problems (a later failed attempt does not clear them); OFF only when a fresh check,
 *  the latest attempt, ran on a supported Home Assistant and left nothing unjudged (a placement left to Home
 *  Assistant's class check is named in the reason); otherwise null (unknown).
 *  The problems and their count: ON, what that check found; OFF, none (that check verified every open problem fixed);
 *  unknown, the ledger's open problems as last found, or null when it holds none (never a fabricated 0). */
export function energySettingsStateFields(view: View | null, nowMs: number) {
  const s = view?.lastSuccess ?? null;
  const fresh = s != null && nowMs - s.atMs <= STALE_MAX_MS;
  const latestOk = view?.lastAttempt?.ok === true;
  let state: 'ON' | 'OFF' | null = null;
  let reason = view?.blocked ?? view?.lastAttempt?.failure ?? 'Not checked since the add-on started';
  if (fresh && s!.out.findings.length > 0) {
    state = 'ON';
    reason = `${s!.out.findings.length} problem${s!.out.findings.length === 1 ? '' : 's'} with Power's entities in Home Assistant's Energy settings`;
  } else if (fresh && latestOk && s!.out.status === 'ok' && s!.out.unjudged.length === 0) {
    state = 'OFF';
    const skipped = s!.out.classSkipped;
    reason = !s!.out.configured ? 'Home Assistant\'s Energy settings are not set up'
      : !s!.out.usesPower ? 'Home Assistant\'s Energy settings use none of Power\'s entities'
        : s!.out.judged === 0 ? `Power's entities are only in settings Home Assistant checks itself or this check does not judge${classSkippedClause(skipped)}`
          : `${s!.out.judged} placement${s!.out.judged === 1 ? '' : 's'} of Power's entities checked; none ${skipped.length ? 'of those ' : ''}is in the wrong place or counted twice${classSkippedClause(skipped)}`;
  } else if (fresh && latestOk && s!.out.status === 'unsupported') {
    reason = 'This Home Assistant version is older than 2026.3, the first one this check reads';
  } else if (fresh && latestOk) {
    reason = unjudgedReason(s!.out.unjudged[0]!);
  } else if (s != null && !fresh) reason = 'The last completed check is more than 13 hours old';
  const open = view?.open ?? [];
  const list: ReadonlyArray<{ code: string; text: string }> | null = state === 'ON' ? s!.out.findings : state === 'OFF' ? [] : open.length ? open : null;
  const problems = list == null ? null : list.slice(0, PROBLEMS_ATTR_MAX).map((f) => ({ code: f.code, text: f.text }));
  return {
    energy_settings_problem: state,
    energy_settings_reason: reason,
    energy_settings_problems: problems,
    energy_settings_problem_count: list == null ? null : list.length,
    energy_settings_checked_at: s ? new Date(s.atMs).toISOString() : null,
  };
}
