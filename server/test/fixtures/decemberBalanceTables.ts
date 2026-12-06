/**
 * v1.212.0 — THE DECEMBER BALANCE TABLES (decemberBalanceTables.json): the upper check's table (panelPvBasis.UcTable) of the
 * reference plant as of 2026-12-03, 2026-12-04 and 2026-12-05, as the add-on's own code assembled it from the recorder
 * (analytics/panelBasisInputs.ts → assembleUcTable), kept at DAY level: the table as its type requires. The first two are of a
 * record that ends at 21:16 on 12-03: as of 12-04 its newest whole day is still 12-02 (the week of 12-03 again, on the later
 * evening's night terms). The third (DECEMBER_REFUSED_EVENING) is of a later record, its newest whole day 12-04: the evening on
 * which v1.211.0 refused the readings at 1.0515. It holds what windowBalance, upperCheck and admittedSlotDays read:
 *
 *  - per evening, the site days E−44..E−1 with, per slot-day, the sums the balance reads (the resolved solar and its daylight part,
 *    the daylight and night estimates, the daylight battery energy of the %-scale guard, the night estimate on the Core fit's own
 *    night terms), the hours that make a day a field day, the night maximum of G4 and the overlap of G10; per day, the vendor's
 *    daily solar, the field's sum and the G6 verdict;
 *  - the slot→Core map of record as of each evening the table can be asked about, the constants of each slot (the Core fit with
 *    the evening's night terms overlaid), each slot's night refit and its κ.
 *
 * It also holds three kinds of value the type carries and those functions do not read: each slot's fitted constants (cd, cn, g,
 * ed, en, gn, the days, the first and last day, the charge hours and the capacity: the functions test only that a slot has
 * constants), cn, gn, en and the charge hours of each night refit (the disclosure reads its basis, nights, first and last night,
 * fitted g, cause, scale and κ), and the start time of an incomplete slot-day (its cause is read). None is an identifier.
 *
 * It holds no hour, no raw row and NO IDENTIFIER: Cores are the aliases C1..C3 (the panel is not named), and there is no serial,
 * address, coordinate, network address or network name in it. The loader rebuilds a UcTable from it; the fields of a slot-day the
 * three functions never read (hours, g3, the AC-charge hour counts, the slot's own field sum) are filled with neutral values.
 *
 * The record's hourly fixture (panelPvRecord.json) ends on 2026-11-06 and is not extended: these three tables are the December
 * evidence, exported from the same recorder by a script kept outside the repository, which checked that upperCheck and
 * admittedSlotDays return on the reloaded tables exactly what they returned on the tables they were exported from.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConstantsFit, IncompleteCause, NightFit, SlotDay, UcDay, UcTable } from '../../src/panelPvBasis.js';

type SlotMap = Record<number, string>;
/** [slot, core, daylightHours, fieldDaylightHours, coreDaylightHours, complete (1/0), truthWh, truthDaylightWh, estDayWh,
 *   estNightWh, dEDayWh, estNightCoreWh, frozenHours, nightMax [w, startMs, acInWh] | null, overlap [hours, fieldWh, coreWh],
 *   incomplete [startMs, cause] | null] */
type SlotDayRow = [
  number, string | null, number, number, number, 0 | 1, number, number, number | null, number | null, number | null, number | null,
  number, [number, number, number] | null, [number, number, number], [number, string] | null,
];
/** [day, map | null, vendorWh, fieldAllWh, vendorDiffWh, vendorOk, slot-day rows] */
type DayRow = [string, SlotMap | null, number | null, number | null, number | null, boolean | null, SlotDayRow[]];
interface EveningFile {
  /** [first evening, last evening, map]: the map of record as of each evening in the range (none outside every range). */
  maps: Array<[string, string, SlotMap]>;
  capacityKnown: number[];
  /** slot → the Core the constants are of, and the fit (its day list left out: nothing here reads it). */
  constants: Record<string, { core: string; fit: Omit<ConstantsFit, 'dayList'> }>;
  nightFits: Record<string, NightFit>;
  days: DayRow[];
}
interface DecemberFile { _about: string; evenings: Record<string, EveningFile> }

const FILE = resolve(dirname(fileURLToPath(import.meta.url)), 'decemberBalanceTables.json');
export const DECEMBER_TEXT = readFileSync(FILE, 'utf8');
const DATA = JSON.parse(DECEMBER_TEXT) as DecemberFile;

export const DECEMBER_EVENINGS = ['2026-12-03', '2026-12-04'] as const;
/** The evening v1.211.0 refused (the week to 2026-12-04 read 1.0515): a table of its own, from a later record than the two above. */
export const DECEMBER_REFUSED_EVENING = '2026-12-05' as const;
export type DecemberEvening = typeof DECEMBER_EVENINGS[number] | typeof DECEMBER_REFUSED_EVENING;

/** The table of one evening, rebuilt (fresh maps on every call: a test may edit its copy). */
export function decemberTable(E: DecemberEvening): UcTable {
  const f = DATA.evenings[E];
  const days = new Map<string, UcDay>();
  for (const [day, map, vendorWh, fieldAllWh, vendorDiffWh, vendorOk, rows] of f.days) {
    const slots = new Map<number, SlotDay>();
    for (const r of rows) {
      slots.set(r[0], {
        slot: r[0], day, core: r[1], daylightHours: r[2], fieldDaylightHours: r[3], coreDaylightHours: r[4], complete: r[5] === 1,
        truthWh: r[6], truthDaylightWh: r[7], estDayWh: r[8], estNightWh: r[9], dEDayWh: r[10], estNightCoreWh: r[11], frozenHours: r[12],
        nightMax: r[13] == null ? null : { w: r[13][0], startMs: r[13][1], acInWh: r[13][2] },
        overlap: { hours: r[14][0], fieldWh: r[14][1], coreWh: r[14][2] },
        incomplete: r[15] == null ? null : { startMs: r[15][0], cause: r[15][1] as IncompleteCause },
        // Not read by windowBalance, upperCheck or admittedSlotDays: neutral values.
        hours: 24, g3: true, acChargeHours: 0, unprovedAcChargeHours: 0, fieldAllWh: null,
      });
    }
    days.set(day, { day, map, slots, vendorWh, fieldAllWh, vendorDiffWh, vendorOk });
  }
  const nightFits = new Map<number, NightFit>(Object.entries(f.nightFits).map(([s, nf]) => [Number(s), nf]));
  return {
    days,
    mapAsOf: (asOfDay) => f.maps.find(([from, to]) => asOfDay >= from && asOfDay <= to)?.[2] ?? null,
    constantsOf: (slot, core) => {
      const c = f.constants[String(slot)];
      return c != null && c.core === core ? { ...c.fit, dayList: [] } : null;
    },
    capacityKnown: (slot) => f.capacityKnown.includes(slot),
    nightFits,
    scaleKappa: (slot) => nightFits.get(slot)?.kappa ?? 0,
  };
}
