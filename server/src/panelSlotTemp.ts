/**
 * panelSlotTemp.ts — the battery temperature alarm read from a panel's slot reading, for a battery in a connected panel
 * slot that sends no fresh telemetry of its own.
 *
 * WHY. A Core's own cell temperature alarm (alerts.ts `temp-cell-…`) skips a Core the EcoFlow cloud lists offline, and has
 * no packs to read for one that has sent nothing since the add-on started: neither can raise a battery temperature alarm of
 * its own. A Core listed online on telemetry that has stopped keeps its alarm on the last cell temperatures it sent. The
 * panel still reports ONE temperature per connected slot (`emsBatTemp`, whole °C). This module alarms on that reading, on
 * lines of its own: while the Cores reported their own cells, a Core's hottest cell read above its slot's panel reading, so
 * each line here is the cell line of the same level less PANEL_SLOT_TEMP_OFFSET_C.
 *
 * WHO IS COVERED. A battery a panel lists in a connected slot with a serial (connectedSourceListings: one listing per
 * battery, a panel whose reading is current first), on any panel, whose own cell temperatures are not current: its device
 * is not on the account, is not a DELTA Pro Ultra, is listed offline, has no projection, has sent no telemetry of its own
 * within OWN_TELEMETRY_STALE_MS (alerts.ts STALE_MS, pinned equal by test), has sent no NEW report of its cells (below)
 * within OWN_CELLS_NEW_MS, or carries no cell temperature. A Core listed online on a projection kept from before an outage,
 * answered with one cached body or with several in turn, or sending its inverter's messages alone, is covered. The first
 * report of its cells this process reads from a Core keeps an alarm from being raised for as long, and never ends one: after
 * a start, a panel's second report can be read before a Core's second.
 *
 * A NEW REPORT. A body is told by its CONTENT, never by its time: the host clock can be set back, and the cloud can serve an
 * older cached body again with no replay latch set. Of a panel the circuit and grid watts and the slot data are compared
 * (panelReport), the slot temperature with them: on a panel with few loads the watts alone recur from minute to minute. Of a
 * Core, every cell temperature and cell voltage of its packs (coreReport), and of each pack its own (packCells, for the
 * count that ends an alarm); nothing that arrives without them is a report of its cells: its inverter's messages, and a
 * pack's charge, power and pack temperature, say nothing of when its cells were last read, and can arrive before any cell
 * has been. The first report this process sees from a device, or from a pack, is not new (it may repeat one from before a
 * restart), nor is one among the last REPORTS_REMEMBERED that differed from the one before them; an older cached body this
 * process had not read is taken as new, at any time. The memory is no longer than that because a panel whose readings recur
 * would otherwise never have a second rise to a temperature, or a fall to one, counted.
 *
 * A COUNTED READING. The panel's reading is current by the server's rule (shp2ReadbackFresh: listed online, a quota within
 * five minutes, not a cloud replay), its report carries circuit readings and is new, and is not the one last counted for
 * that battery. The slot has a hardware link and a temperature; a value of PANEL_SLOT_TEMP_GLITCH_FLOOR_C or less, or
 * PANEL_SLOT_TEMP_GLITCH_CEILING_C or more (after rounding), is not a reading. Classified and printed on the rounded °C; °F
 * is shown from the rounded °C.
 *
 * LEVELS. Info on one counted reading at or above its line; warning and critical on PANEL_SLOT_TEMP_CONFIRM_READINGS
 * counted readings in a row at or above theirs (a gap of more than PANEL_SLOT_TEMP_STREAK_GAP_MS between counted readings
 * starts the count again). A standing level is kept by any counted reading at or above its own line; one counted reading
 * under it lowers it to the reading's class, or ends the alarm under the info line. No hysteresis.
 *
 * NO READING, NO CHANGE. While no reading is counted (the panel offline, stale, replayed, unmeasurable, not polled since
 * the start, repeating an earlier report; the slot with no hardware link, no temperature or a glitch value; the battery no
 * longer listed), the standing level is HELD with a sentence that says why.
 *
 * IDS. `temp-slot-<battery serial>-<severity>`, with `-<panel serial>` on a panel other than the house panel (latched at
 * the raise): the severity is in the id as in the cell alarm, so a change of level is a new id. Every id that leaves the set
 * has a TRANSITION RECORD here (up, down, cleared, own-cells, unlisted), and the monitor resolves a temp-slot id only on one
 * (panelSlotTempLeftOnRecord), with its text (panelSlotTempNotice); an id that leaves with no record is frozen, never
 * resolved. A failure in the pass costs its advance and never a standing alarm: every episode is emitted on every pass.
 *
 * ENDS. A counted reading under the info line; the battery's own cell temperatures current again and, since they were last
 * not, OWN_REPORTS_TO_END new reports from each pack that gives a temperature (the cloud can answer with two cached
 * bodies this process had not seen, and the packs can report one by one; until then this alarm stands beside the Core's own;
 * the notice does not say the battery cooled), judged after this pass's panel reading is counted, and only while no counted
 * reading of the last PANEL_SLOT_TEMP_STREAK_GAP_MS is above the hottest of them (panelReadsHotter). In 45 255 five-minute
 * means of three slots, August to October 2026, the Core's hottest cell was never under its slot's reading plus 1 °C, so a
 * slot that reads hotter than every cell shown may hold a pack that is missing from the Core's telemetry;
 * PANEL_SLOT_TEMP_CONFIRM_READINGS new reports in a row from the episode's
 * panel that list its slot as not connected or with another battery in it (slotNow), while no panel whose reading is current
 * lists it (a listing another panel left behind when it went offline, stale or into a replay says nothing of where the
 * battery is now). A slot listed as not connected that still names the battery, with its hardware link and a temperature at
 * or above the info line, keeps the alarm: a reading at or above the standing level's own line is counted, and can raise it;
 * one under that line is held. Any other report that does not list the battery (a partial body) neither raises nor ends
 * anything. No cold-side alarm: the panel's reading is offset from the HOTTEST cell (not the coldest), and its one-sample
 * glitch is a reading of about 0 °C, exactly a cold false positive.
 *
 * STATE. Per battery, in a main-thread holder like the host-pressure episode; written beside the DB (panel-slot-temp.json,
 * atomic) after each evaluation that changed it, at most once a minute for a new reading alone, and read back before the
 * first evaluation: a restart neither drops a standing alarm nor pushes again one with a notification on record, and the
 * restored episode holds until a counted reading confirms or clears it. The reports seen from each device, and which of
 * them was last counted, are this process's only and are never written: after a restart only the first body is known to be a possible repeat.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { DeviceSnapshot } from './snapshot.js';
import type { DpuPack, DpuProjection, Shp2Projection } from './ecoflow/project.js';
import type { Alert, AlertFact, Severity } from './alerts.js';
import { atomicWriteFileSync } from './atomicWrite.js';
import { connectedSourceListings, poolOutHouseSn, shp2ReadbackFresh, SHP2_READBACK_STALE_MS } from './shp2Membership.js';
import { shp2ContentWitness } from './shp2Shadow.js';
import { coreNumber, isDpuProduct } from './topology.js';
import { fmtSiteHm, fmtSiteWeekday, siteYmd } from './siteTime.js';

/* ───────────────────────────── constants ───────────────────────────── */

export const PANEL_SLOT_TEMP_ID_PREFIX = 'temp-slot-';
/** How far under the Cores' own cell lines (alerts.ts CELL_TEMP, in °C) these lines sit. */
export const PANEL_SLOT_TEMP_OFFSET_C = 8;
/** The lines on the panel's reading, whole °C: CELL_TEMP's 40 / 45 / 55 °C less the offset (pinned by test). */
export const PANEL_SLOT_TEMP_LINES_C: Readonly<Record<Severity, number>> = Object.freeze({ info: 32, warning: 37, critical: 47 });
/** Warning and critical are raised on this many counted readings in a row at or above their line; info on one. */
export const PANEL_SLOT_TEMP_CONFIRM_READINGS = 2;
/** A rounded reading at or under this is not a reading (the panel has reported about 0 °C for single samples). */
export const PANEL_SLOT_TEMP_GLITCH_FLOOR_C = 1;
/** A rounded reading at or above this is not a reading. */
export const PANEL_SLOT_TEMP_GLITCH_CEILING_C = 90;
/** Two counted readings further apart than this are not "in a row": the count starts again. */
export const PANEL_SLOT_TEMP_STREAK_GAP_MS = 10 * 60_000;
/** A battery's own telemetry older than this is not current (alerts.ts STALE_MS, the 'Telemetry stale' line). */
export const OWN_TELEMETRY_STALE_MS = 3 * 60_000;
/** A Core's own cells are current for this long after their last new report. Its BMS publishes cell voltages about every 3
 *  minutes (alerts.ts VDIFF_KNEE_RELAX_MS) and a poll reads them once a minute: two missed in a row are allowed for. */
export const OWN_CELLS_NEW_MS = 10 * 60_000;
/** An episode ends on the battery's own telemetry after this many new reports from each pack, seen while its cells are
 *  current: more than the two cached bodies the cloud can serve in turn. */
export const OWN_REPORTS_TO_END = 3;
/** The reports remembered per device, and per pack: the last ones that differed from the one before (an hour of a panel's polls, or more). */
export const REPORTS_REMEMBERED = 60;
/** Transition records are kept this long (the notify record's own lifetime). */
export const PANEL_SLOT_TEMP_RECORD_KEEP_MS = 24 * 3600_000;
/** A new reading alone (no change of level, hold, end or record) is written at most this often. */
export const PANEL_SLOT_TEMP_PERSIST_EVERY_MS = 60_000;

const RANK: Readonly<Record<Severity, number>> = { info: 1, warning: 2, critical: 3 };
const LEVELS: readonly Severity[] = ['critical', 'warning', 'info'];
const TITLE: Readonly<Record<Severity, string>> = Object.freeze({
  info: 'Battery warm (panel slot reading)',
  warning: 'Battery running hot (panel slot reading)',
  critical: 'Battery overheating (panel slot reading)',
});
export const PANEL_SLOT_TEMP_TITLES = TITLE;

/** °F from whole °C, as every text here prints it. */
export function panelSlotTempF(c: number): number {
  return Math.round(c * 1.8 + 32);
}

/** The level a rounded reading classifies at, or null under the info line. PURE. */
export function classifyPanelSlotTempC(c: number): Severity | null {
  for (const lvl of LEVELS) if (c >= PANEL_SLOT_TEMP_LINES_C[lvl]) return lvl;
  return null;
}

const lower = (a: Severity | null, b: Severity | null): Severity | null =>
  a == null || b == null ? null : RANK[a] <= RANK[b] ? a : b;
const higher = (a: Severity | null, b: Severity | null): Severity | null =>
  a == null ? b : b == null ? a : RANK[a] >= RANK[b] ? a : b;

/**
 * The level after one counted reading `c` (rounded °C), given the standing level and the streaks INCLUDING this reading.
 * A standing level is kept while the reading is at or above its line, and falls to the reading's class otherwise; a
 * higher level is reached only on its streak (info needs one reading). PURE.
 */
export function nextPanelSlotTempLevel(level: Severity | null, c: number, streakWarn: number, streakCrit: number): Severity | null {
  const cls = classifyPanelSlotTempC(c);
  const kept = lower(level, cls);
  const raised: Severity | null = streakCrit >= PANEL_SLOT_TEMP_CONFIRM_READINGS && c >= PANEL_SLOT_TEMP_LINES_C.critical ? 'critical'
    : streakWarn >= PANEL_SLOT_TEMP_CONFIRM_READINGS && c >= PANEL_SLOT_TEMP_LINES_C.warning ? 'warning'
      : cls != null ? 'info' : null;
  return higher(kept, raised);
}

/* ───────────────────────────── state ───────────────────────────── */

export interface SlotTempReading { c: number; atMs: number; panelSn: string; panelName: string; slot: number }
type HoldCause =
  | 'not-hydrated' | 'gone' | 'offline' | 'no-poll' | 'stale' | 'replay' | 'not-fresh' | 'unmeasured' | 'baseline'
  | 'repeat' | 'no-hw' | 'no-temp' | 'glitch' | SlotNow;
/** What a report that lists the battery in no connected slot says of the slot it was last read in (slotNow). */
type SlotNow = 'slot-unclear' | 'hot-not-connected' | 'not-connected' | 'other-battery';
interface Hold { cause: HoldCause; panelSn: string; panelName: string; slot: number | null; x?: number; atMs?: number }
interface Counted { c: number; atMs: number }
export interface SlotTempEpisode {
  coreSn: string;
  level: Severity;
  /** '' on the house panel, else `-<panel serial>`: latched at the raise. */
  idSuffix: string;
  /** The battery's name, latched for a pass with no device list (a restart into a cloud outage). */
  label: string;
  coreNum: number | null;
  raisedAtMs: number;
  levelSinceMs: number;
  peak: Counted;
  last: SlotTempReading;
  /** The readings counted in the PANEL_SLOT_TEMP_STREAK_GAP_MS up to the last one, that one included. */
  counted: Counted[];
  streakWarn: number;
  streakCrit: number;
  /** New reports in a row that list its slot as not connected or with another battery in it. */
  unlisted: number;
}
export type SlotTempTransitionKind = 'up' | 'down' | 'cleared' | 'own-cells' | 'unlisted';
export interface SlotTempTransition {
  /** The id that left the alert set. */
  id: string;
  atMs: number;
  kind: SlotTempTransitionKind;
  from: Severity;
  to: Severity | null;
  label: string;
  last: SlotTempReading;
  peak: Counted;
  /** On own-cells, and on no other kind: the battery's own telemetry at the end. */
  own: OwnCells | null;
}
/** When the battery's own telemetry last carried new cell readings, and the hottest temperature it showed (°C). */
interface OwnCells { atMs: number; hotC: number }

const episodes = new Map<string, SlotTempEpisode>();
const holds = new Map<string, Hold>();
let records: SlotTempTransition[] = [];
/** Per device, and per pack of a Core (packKey), the reports (panelReport, coreReport, packCells) this process has seen from
 *  it: the newest, when it arrived, and whether it is the first one, new, or a repeat of one seen before another came in
 *  between (A NEW REPORT, above); how many were new (a pack's count starts again: restartOwnReports), and when the last of
 *  those arrived; the last REPORTS_REMEMBERED, in order. */
interface Reports { newest: string; atMs: number; is: 'first' | 'new' | 'repeat'; news: number; newAtMs: number | null; recent: string[] }
const reportsOf = new Map<string, Reports>();
/** Per battery and panel (`<battery>|<panel>`): the panel report last counted for that battery. */
const countedReport = new Map<string, string>();
/** The ids that left the alert set on a recorded transition since they were last emitted. */
const leftOnRecord = new Set<string>();
let startedAtMs: number | null = null;
let logger: (m: string) => void = () => {};
let onDiskJson: string | null = null;
let onDiskShape: string | null = null;
let onDiskAtMs = 0;

/** Test hook: a fresh process. */
export function _resetPanelSlotTempForTest(): void {
  episodes.clear();
  holds.clear();
  records = [];
  reportsOf.clear();
  countedReport.clear();
  leftOnRecord.clear();
  startedAtMs = null;
  logger = () => {};
  onDiskJson = null;
  onDiskShape = null;
  onDiskAtMs = 0;
}

export function setPanelSlotTempLogger(log: (m: string) => void): void { logger = log; }

/** The standing episodes (read-only copies), for tests and the debug view. */
export function panelSlotTempEpisodes(): SlotTempEpisode[] {
  return [...episodes.values()].map((e) => ({ ...e, peak: { ...e.peak }, last: { ...e.last }, counted: e.counted.map((r) => ({ ...r })) }));
}
export function panelSlotTempRecords(): SlotTempTransition[] { return records.map((r) => ({ ...r })); }

export function panelSlotTempId(coreSn: string, level: Severity, idSuffix: string): string {
  return `${PANEL_SLOT_TEMP_ID_PREFIX}${coreSn}-${level}${idSuffix}`;
}
export function isPanelSlotTempId(id: string): boolean { return id.startsWith(PANEL_SLOT_TEMP_ID_PREFIX); }

/* ───────────────────────────── text helpers ───────────────────────────── */

function whenText(ms: number, nowMs: number): string {
  const hm = fmtSiteHm(ms);
  if (siteYmd(ms) === siteYmd(nowMs)) return hm;
  if (ms <= nowMs && nowMs - ms < 6 * 86_400_000) {
    const wd = fmtSiteWeekday(ms);
    if (wd) return `${wd.slice(0, 3)} ${hm}`;
  }
  return `${siteYmd(ms)} ${hm}`;
}
/** An age stated as "at least": every step rounds down (alerts.ts fmtAgeAtLeast). */
function ageAtLeast(ms: number): string {
  if (ms < 0 || !Number.isFinite(ms)) return 'an unknown time';
  const s = Math.floor(ms / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}
const lineText = (lvl: Severity): string => `${panelSlotTempF(PANEL_SLOT_TEMP_LINES_C[lvl])}°F ${lvl}`;
const absentLabel = (panelName: string, slot: number): string => `the battery in ${panelName} slot ${slot}`;
const isAbsentLabel = (label: string): boolean => label.startsWith('the battery in ');
const possessive = (label: string): string => (isAbsentLabel(label) ? "the battery's" : `${label}'s`);
const READBACK_MIN = Math.round(SHP2_READBACK_STALE_MS / 60_000);

/* ───────────────────────────── new reports ───────────────────────────── */

/** What is compared of a panel's body: null when it carries no circuit readings (shp2ContentWitness's rule). Not the pool
 *  figures: the store fills a missing one from an earlier body for a while (project.ts BACKUP_POOL_GRACE_HOLD_MS), so one body
 *  repeated would change. PURE. */
export function panelReport(p: Shp2Projection): string | null {
  return shp2ContentWitness(p) == null ? null : JSON.stringify([p.circuits.map((c) => c.watts), p.gridWatt, p.sourceWatts, p.sources]);
}

/** A pack's hottest cell, as the Core's own cell alarm reads it (alerts.ts `temp-cell-`). */
const hottestCell = (k: DpuPack): number | null => k.maxCellTemp ?? k.temp;
/** A pack's cell temperatures and voltages; null while none of them has been read. Not its charge, flow or pack temperature,
 *  which arrive in messages with no cell reading in them (mqttTranslate.ts cmdId 4), before the first poll of its cells too. */
function packCells(k: DpuPack): string | null {
  const cells = [k.minCellTemp, k.cellTemps, k.minCellVoltageMv, k.maxCellVoltageMv, k.cellVoltagesMv];
  return k.maxCellTemp == null && cells.flat().every((v) => v == null) ? null : JSON.stringify([k.num, hottestCell(k), ...cells]);
}

/** What is compared of a Core's own telemetry: its packs' cells, and nothing of its inverter (mqttTranslate.ts cmdId 1, 2 and
 *  21), whose messages go on while no pack reports; null while no cell of it has been read. PURE. */
export function coreReport(p: DpuProjection): string | null {
  return p.packs.map(packCells).filter((c) => c != null).join() || null;
}

const packKey = (coreSn: string, num: number | ''): string => `${coreSn}|${num}`;

/** Fold the newest report of a device or a pack, which arrived at `atMs`, into what this process has seen from it. */
function noteReport(key: string, report: string | null, atMs: number): void {
  if (report == null) return;
  const r = reportsOf.get(key);
  if (!r) { reportsOf.set(key, { newest: report, atMs, is: 'first', news: 0, newAtMs: null, recent: [report] }); return; }
  if (report === r.newest) return;
  r.newest = report;
  r.atMs = atMs;
  r.is = r.recent.includes(report) ? 'repeat' : 'new';
  if (r.is === 'new') { r.news += 1; r.newAtMs = atMs; }
  r.recent.push(report); // a repeat too: served in turn, two cached bodies are never forgotten
  if (r.recent.length > REPORTS_REMEMBERED) r.recent.shift();
}

/** Every device's newest report; an error costs that device's own. A panel's body with no circuit readings is not folded, so
 *  the body before it, back after it, is still the newest one and not a repeat. */
function noteReports(devices: Record<string, DeviceSnapshot>, nowMs: number): void {
  for (const dev of Object.values(devices)) {
    try {
      const p = dev.projection;
      const atMs = dev.lastTelemetryAtMs ?? nowMs;
      if (p?.kind === 'shp2') noteReport(dev.sn, panelReport(p), atMs);
      if (p?.kind !== 'dpu') continue;
      noteReport(dev.sn, coreReport(p), atMs);
      for (const k of p.packs) noteReport(packKey(dev.sn, k.num), packCells(k), atMs);
    } catch {
      /* nothing new is known of this device on this pass */
    }
  }
}

/* ───────────────────────────── the battery's own telemetry ───────────────────────────── */

/** Within `ms` of the clock, either way: a time further ahead of it is from before the host clock was set back. */
const near = (t: number | null | undefined, ms: number, nowMs: number): t is number =>
  typeof t === 'number' && Number.isFinite(t) && Math.abs(nowMs - t) <= ms;

const packsOf = (dev: DeviceSnapshot | undefined): DpuPack[] =>
  (dev?.projection?.kind === 'dpu' ? (dev.projection as DpuProjection).packs : []);

/** When the battery's own cell temperatures are current: the time its cells last sent a new report (or, `orFirst`, the first
 *  one this process has read of them), else null (WHO IS COVERED, above). */
export function ownCellsNewAtMs(dev: DeviceSnapshot | undefined, nowMs: number, orFirst = false): number | null {
  if (!dev || !isDpuProduct(dev.productName) || dev.online !== true || dev.projection?.kind !== 'dpu') return null;
  const r = reportsOf.get(dev.sn);
  const at = r?.newAtMs ?? (orFirst ? r?.atMs : null);
  if (!near(dev.lastTelemetryAtMs, OWN_TELEMETRY_STALE_MS, nowMs) || !near(at, OWN_CELLS_NEW_MS, nowMs)) return null;
  return packsOf(dev).some((k) => hottestCell(k) != null) ? at : null;
}

/** The new reports of its own cells counted from the pack with the fewest, of those that give a temperature (ENDS, above). */
const ownReports = (dev: DeviceSnapshot): number =>
  Math.min(...packsOf(dev).filter((k) => hottestCell(k) != null).map((k) => reportsOf.get(packKey(dev.sn, k.num))?.news ?? 0));

/** The hottest cell the battery's own telemetry shows, over the packs in it. */
const ownHottest = (dev: DeviceSnapshot): number => Math.max(...packsOf(dev).map((k) => hottestCell(k) ?? -Infinity));

/** Whether a counted panel reading of the last PANEL_SLOT_TEMP_STREAK_GAP_MS is above every cell the battery's own telemetry
 *  shows (ENDS, above). */
const panelReadsHotter = (ep: SlotTempEpisode, dev: DeviceSnapshot, nowMs: number): boolean =>
  ep.counted.some((r) => nowMs - r.atMs <= PANEL_SLOT_TEMP_STREAK_GAP_MS && r.c > ownHottest(dev));

/** The counts that start again: every pack's while the battery's own cell temperatures are not current, else that of a pack
 *  whose own cells have sent nothing new for as long. */
function restartOwnReports(coreSn: string, own: number | null, nowMs: number): void {
  for (const [key, r] of reportsOf) if (key.startsWith(packKey(coreSn, '')) && (own == null || !near(r.newAtMs, OWN_CELLS_NEW_MS, nowMs))) r.news = 0;
}

/** Why the panel's reading is the basis, as one clause about the battery's own cell temperatures. */
function whyClause(dev: DeviceSnapshot | undefined, ep: SlotTempEpisode, hydrated: boolean, nowMs: number): string {
  const label = ep.label;
  if (!dev) {
    return hydrated
      ? `No device on the EcoFlow account matches the battery ${ep.last.panelName} listed in slot ${ep.last.slot} at its last counted reading, so no cell temperature of its own is read`
      : `The EcoFlow device list has not been read since the add-on started, so whether ${label} reports its own cell temperatures is not known here`;
  }
  if ((dev.productName || 'Unknown') === 'Unknown') return `The add-on does not know ${label}'s product, so it reads no cell temperature from it`; // snapshot.ts guessProductFromName
  if (!isDpuProduct(dev.productName)) return `${label} is not a DELTA Pro Ultra, so the add-on reads no cell temperature from it`;
  if (dev.online !== true) return `EcoFlow lists ${label} offline, so its own cell temperatures are not evaluated`;
  if (dev.projection?.kind !== 'dpu') return `${label} has sent no telemetry of its own since the add-on started, so its own cell temperatures are not read`;
  if (packsOf(dev).every((k) => hottestCell(k) == null)) return `${label}'s own telemetry carries no cell temperature`;
  const arrived = dev.lastTelemetryAtMs;
  const newAt = reportsOf.get(dev.sn)?.newAtMs;
  if (!near(arrived, OWN_TELEMETRY_STALE_MS, nowMs) || !near(newAt, OWN_CELLS_NEW_MS, nowMs)) {
    return `${label} is listed online, but the add-on does not take its own cell temperatures as current: its telemetry last arrived at ${arrived ? whenText(arrived, nowMs) : 'a time not known'}, and ${newAt ? `last carried new cell readings at ${whenText(newAt, nowMs)}` : 'its cell readings have not been seen to change since the add-on started'}`;
  }
  const hot = ownHottest(dev);
  const missing = panelReadsHotter(ep, dev, nowMs) ? ' (one is: a pack may be missing from that telemetry)' : '';
  return `${label}'s own telemetry last carried new cell readings at ${whenText(newAt, nowMs)}, its hottest temperature ${panelSlotTempF(hot)}°F (${hot} °C); this alarm ends on it when ${OWN_REPORTS_TO_END} new reports of its cells have been counted from each pack that gives a temperature (fewest from one pack so far: ${ownReports(dev)}) and no counted panel reading of the last ${PANEL_SLOT_TEMP_STREAK_GAP_MS / 60_000} min is above its hottest temperature${missing}`;
}

/* ───────────────────────────── one listing, one pass ───────────────────────────── */

type Shp2Device = DeviceSnapshot & { projection: Shp2Projection };
type Listing = { panel: Shp2Device; src: Shp2Projection['sources'][number] };
type Obs =
  | { kind: 'hold'; hold: Hold }
  | { kind: 'same' }
  | { kind: 'counted'; c: number };

const countedKey = (coreSn: string, panelSn: string): string => `${coreSn}|${panelSn}`;

/** Why no reading can be counted from a panel's newest report: its reading is not current (shp2ReadbackFresh's own
 *  conditions, in its order), or the report is not a new one. Null when one can. */
function panelHold(panel: DeviceSnapshot | undefined, slot: number | null, nowMs: number, hydrated: boolean, name: string, sn: string): Hold | null {
  const h = (cause: HoldCause, extra: Partial<Hold> = {}): Hold => ({ cause, panelSn: sn, panelName: name, slot, ...extra });
  if (!panel) return h(hydrated ? 'gone' : 'not-hydrated');
  if (panel.online !== true) return h('offline');
  const q = panel.lastQuotaAtMs;
  if (typeof q !== 'number' || !Number.isFinite(q) || q <= 0) return h('no-poll');
  if (nowMs - q > SHP2_READBACK_STALE_MS) return h('stale', { atMs: q });
  if (panel.contentStaleSinceMs != null) return h('replay', { atMs: panel.contentStaleSinceMs });
  if (panel.projection?.kind !== 'shp2' || !shp2ReadbackFresh(panel, nowMs)) return h('not-fresh');
  if (panelReport(panel.projection) == null) return h('unmeasured');
  const is = reportsOf.get(sn)?.is;
  if (is === 'repeat') return h('repeat');
  if (is !== 'new') return h('baseline');
  return null;
}

/** One listed battery on its panel's newest report: held with a cause, the report last counted for it again, or a reading. */
function observe(l: Listing, coreSn: string, nowMs: number, hydrated: boolean): Obs {
  const { panel, src } = l;
  const held = panelHold(panel, src.slot, nowMs, hydrated, panel.deviceName, panel.sn);
  if (held) return { kind: 'hold', hold: held };
  const report = reportsOf.get(panel.sn) as Reports;
  const h = (cause: HoldCause, x?: number): Obs =>
    ({ kind: 'hold', hold: { cause, panelSn: panel.sn, panelName: panel.deviceName, slot: src.slot, atMs: report.atMs, x } });
  if (!src.hwConnect) return h('no-hw');
  const raw = src.emsBatTemp;
  if (raw == null || !Number.isFinite(raw)) return h('no-temp');
  const c = Math.round(raw);
  if (c <= PANEL_SLOT_TEMP_GLITCH_FLOOR_C || c >= PANEL_SLOT_TEMP_GLITCH_CEILING_C) return h('glitch', c);
  if (countedReport.get(countedKey(coreSn, panel.sn)) === report.newest) return { kind: 'same' };
  return { kind: 'counted', c };
}

function holdKey(h: Hold | undefined): string { return h == null ? '' : `${h.cause}|${h.panelSn}|${h.slot}`; }

function setHold(ep: SlotTempEpisode, hold: Hold, nowMs: number): void {
  const prev = holds.get(ep.coreSn);
  holds.set(ep.coreSn, hold);
  if (holdKey(prev) !== holdKey(hold)) {
    logger(`panel-slot-temp: ${ep.label} ${ep.level} held, not cleared — ${holdCauseText(hold, ep, nowMs)}`);
  }
}

/** The hold is over; `why` says how, and only a counted reading says a reading was counted. */
function clearHold(ep: SlotTempEpisode, why: string): void {
  if (holds.delete(ep.coreSn)) logger(`panel-slot-temp: ${ep.label} ${ep.level} — ${why}`);
}

const idOf = (ep: SlotTempEpisode): string => panelSlotTempId(ep.coreSn, ep.level, ep.idSuffix);

function pushRecord(ep: SlotTempEpisode, kind: SlotTempTransitionKind, to: Severity | null, atMs: number, own: OwnCells | null = null): void {
  leftOnRecord.add(idOf(ep));
  records.push({
    id: idOf(ep), atMs, kind, from: ep.level, to,
    label: ep.label, last: { ...ep.last }, peak: { ...ep.peak }, own,
  });
}

function endEpisode(ep: SlotTempEpisode, kind: Exclude<SlotTempTransitionKind, 'up' | 'down'>, atMs: number, own: OwnCells | null = null): void {
  pushRecord(ep, kind, null, atMs, own);
  episodes.delete(ep.coreSn);
  holds.delete(ep.coreSn);
  const why = kind === 'cleared'
    ? `${ep.last.panelName} slot ${ep.last.slot} counted ${ep.last.c} °C, under the ${lineText('info')} line`
    : kind === 'own-cells'
      ? `${ep.label} reports its own cell temperatures, the hottest ${own?.hotC} °C; ${ep.last.panelName} slot ${ep.last.slot} last counted ${ep.last.c} °C at ${whenText(ep.last.atMs, atMs)}; the end does not say the battery cooled`
      : `${ep.last.panelName}'s last ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted reports list slot ${ep.last.slot} as not connected or with another battery in it, and no panel whose reading is current lists ${ep.label} in a connected slot`;
  logger(`panel-slot-temp: ${ep.label} ${ep.level} ended (${kind}) — ${why}`);
}

function applyReading(ep: SlotTempEpisode | undefined, coreSn: string, c: number, l: Listing,
  devices: Record<string, DeviceSnapshot>, nowMs: number, houseSn: string | undefined): void {
  const { newest, atMs: bodyAtMs } = reportsOf.get(l.panel.sn) as Reports;
  countedReport.set(countedKey(coreSn, l.panel.sn), newest);
  const reading: SlotTempReading = { c, atMs: bodyAtMs, panelSn: l.panel.sn, panelName: l.panel.deviceName, slot: l.src.slot };
  if (!ep) {
    const sw = c >= PANEL_SLOT_TEMP_LINES_C.warning ? 1 : 0;
    const sc = c >= PANEL_SLOT_TEMP_LINES_C.critical ? 1 : 0;
    const level = nextPanelSlotTempLevel(null, c, sw, sc);
    if (level == null) return;
    const dev = devices[coreSn];
    const label = dev?.deviceName ?? absentLabel(l.panel.deviceName, l.src.slot);
    const created: SlotTempEpisode = {
      coreSn, level, idSuffix: l.panel.sn === houseSn ? '' : `-${l.panel.sn}`, label,
      coreNum: dev && isDpuProduct(dev.productName) ? coreNumber(dev, devices) : null,
      raisedAtMs: nowMs, levelSinceMs: nowMs, peak: { c, atMs: bodyAtMs }, last: reading, counted: [{ c, atMs: bodyAtMs }],
      streakWarn: sw, streakCrit: sc, unlisted: 0,
    };
    episodes.set(coreSn, created);
    logger(`panel-slot-temp: ${label} ${level} raised — ${reading.panelName} slot ${reading.slot} counted ${c} °C (${panelSlotTempF(c)}°F), at or above the ${lineText(level)} line; the panel's one temperature for that battery, not the hottest cell`);
    return;
  }
  if (bodyAtMs - ep.last.atMs > PANEL_SLOT_TEMP_STREAK_GAP_MS) { ep.streakWarn = 0; ep.streakCrit = 0; }
  ep.streakWarn = c >= PANEL_SLOT_TEMP_LINES_C.warning ? ep.streakWarn + 1 : 0;
  ep.streakCrit = c >= PANEL_SLOT_TEMP_LINES_C.critical ? ep.streakCrit + 1 : 0;
  ep.last = reading;
  ep.counted = [...ep.counted.filter((r) => bodyAtMs - r.atMs <= PANEL_SLOT_TEMP_STREAK_GAP_MS), { c, atMs: bodyAtMs }];
  if (isAbsentLabel(ep.label)) ep.label = absentLabel(reading.panelName, reading.slot); // it is named by where it is read
  if (c > ep.peak.c) ep.peak = { c, atMs: bodyAtMs };
  clearHold(ep, `a reading is counted again (${reading.panelName} slot ${reading.slot}, ${c} °C)`);
  const next = nextPanelSlotTempLevel(ep.level, c, ep.streakWarn, ep.streakCrit);
  if (next == null) { endEpisode(ep, 'cleared', nowMs); return; }
  if (next !== ep.level) {
    const from = ep.level;
    pushRecord(ep, RANK[next] > RANK[from] ? 'up' : 'down', next, nowMs);
    ep.level = next;
    ep.levelSinceMs = nowMs;
    logger(`panel-slot-temp: ${ep.label} ${from} → ${next} — ${reading.panelName} slot ${reading.slot} counted ${c} °C (${panelSlotTempF(c)}°F)`);
  }
}

/** What this report, which lists the battery in no connected slot, says of the slot it was last read in. Unclear when a slot
 *  may still hold it: one connected with no serial, or one with its serial and no connection state (a body is read key by
 *  key, and either key can be missing). */
function slotNow(panel: Shp2Device, ep: SlotTempEpisode): SlotNow {
  const slots = panel.projection.sources ?? [];
  const was = slots.find((s) => s.slot === ep.last.slot);
  if (was == null || slots.some((s) => s.disconnectReported !== true && (s.isConnected ? !s.sn : s.sn === ep.coreSn))) return 'slot-unclear';
  if (was.disconnectReported !== true) return !!was.sn && was.sn !== ep.coreSn ? 'other-battery' : 'slot-unclear';
  return was.sn === ep.coreSn && was.hwConnect && was.emsBatTemp != null && Math.round(was.emsBatTemp) >= PANEL_SLOT_TEMP_LINES_C.info
    ? 'hot-not-connected' : 'not-connected';
}

/** A listed battery's newest report, folded into its episode (or into a new one). */
function advanceListed(ep: SlotTempEpisode | undefined, coreSn: string, l: Listing, devices: Record<string, DeviceSnapshot>,
  nowMs: number, hydrated: boolean, houseSn: string | undefined): void {
  const obs = observe(l, coreSn, nowMs, hydrated);
  if (obs.kind === 'counted') applyReading(ep, coreSn, obs.c, l, devices, nowMs, houseSn);
  else if (ep && obs.kind === 'hold') setHold(ep, obs.hold, nowMs);
  // 'same': the panel is current again on the very report last counted. The hold is over, and no reading was counted.
  else if (ep) clearHold(ep, `${l.panel.deviceName}'s reading is current again; its newest report is the one last counted for this battery, at ${whenText(ep.last.atMs, nowMs)}`);
}

function advanceUnlisted(ep: SlotTempEpisode, devices: Record<string, DeviceSnapshot>, nowMs: number, hydrated: boolean, houseSn: string | undefined): void {
  const panel = devices[ep.last.panelSn];
  const name = panel?.deviceName ?? ep.last.panelName;
  const held = panelHold(panel, ep.last.slot, nowMs, hydrated, name, ep.last.panelSn);
  if (held) { setHold(ep, held, nowMs); return; }
  const p = panel as Shp2Device;
  const is = slotNow(p, ep);
  const hold: Hold = { cause: is, panelSn: p.sn, panelName: name, slot: ep.last.slot };
  if (is === 'hot-not-connected') {
    ep.unlisted = 0;
    const src = p.projection.sources.find((s) => s.slot === ep.last.slot) as Listing['src'];
    hold.x = Math.round(src.emsBatTemp as number);
    // Read as a listed slot at or above the standing level's own line, where a reading can raise it and never lowers it.
    if (hold.x >= PANEL_SLOT_TEMP_LINES_C[ep.level]) { advanceListed(ep, ep.coreSn, { panel: p, src }, devices, nowMs, hydrated, houseSn); return; }
  } else if (is !== 'slot-unclear') {
    const key = countedKey(ep.coreSn, p.sn);
    const { newest } = reportsOf.get(p.sn) as Reports;
    if (countedReport.get(key) !== newest) {
      ep.unlisted += 1;
      countedReport.set(key, newest);
      if (ep.unlisted >= PANEL_SLOT_TEMP_CONFIRM_READINGS) { endEpisode(ep, 'unlisted', nowMs); return; }
    }
  }
  setHold(ep, hold, nowMs);
}

/** Advance every battery a panel lists and every standing episode. Each battery is contained: an error costs its own advance
 *  on this pass, never another battery's. */
function advanceAll(devices: Record<string, DeviceSnapshot>, nowMs: number, hydrated: boolean): void {
  noteReports(devices, nowMs);
  records = records.filter((r) => nowMs - r.atMs <= PANEL_SLOT_TEMP_RECORD_KEEP_MS);
  // A reading dated ahead of the clock is from before it was set back: its ten minutes run from now.
  for (const ep of episodes.values()) for (const r of ep.counted) r.atMs = Math.min(r.atMs, nowMs);
  const houseSn = poolOutHouseSn(devices);
  const listings = new Map<string, Listing>();
  for (const l of connectedSourceListings(devices, nowMs)) listings.set(l.src.sn as string, l);
  const sns = new Set<string>([...listings.keys(), ...episodes.keys()]);
  for (const coreSn of sns) {
    try {
      const ep = episodes.get(coreSn);
      const own = ownCellsNewAtMs(devices[coreSn], nowMs);
      restartOwnReports(coreSn, own, nowMs);
      const id = ep && idOf(ep);
      if (!ep && ownCellsNewAtMs(devices[coreSn], nowMs, true) != null) continue;
      const listed = listings.get(coreSn);
      // A listing on another panel than the episode's counts only while that panel's reading is current (ENDS, above).
      const l = ep && listed && listed.panel.sn !== ep.last.panelSn && !shp2ReadbackFresh(listed.panel, nowMs) ? undefined : listed;
      if (ep && devices[coreSn]) {
        ep.label = devices[coreSn].deviceName;
        if (isDpuProduct(devices[coreSn].productName)) ep.coreNum = coreNumber(devices[coreSn], devices);
      }
      if (l) {
        if (ep) ep.unlisted = 0; // a report that lists the battery breaks a run of reports that do not
        advanceListed(ep, coreSn, l, devices, nowMs, hydrated, houseSn);
      } else if (ep) advanceUnlisted(ep, devices, nowMs, hydrated, houseSn);
      // After this pass's reading, which may have ended the alarm or changed its level: a new level stands for a pass.
      if (!ep || own == null || episodes.get(coreSn) !== ep || idOf(ep) !== id) continue;
      const dev = devices[coreSn];
      if (ownReports(dev) >= OWN_REPORTS_TO_END && !panelReadsHotter(ep, dev, nowMs)) endEpisode(ep, 'own-cells', nowMs, { atMs: own, hotC: ownHottest(dev) });
    } catch {
      /* this battery's advance failed on this pass; its episode, if any, is emitted as it stood */
    }
  }
}

/**
 * One evaluation: advance the holder, then return every standing episode's alert. An error in the advance costs that advance,
 * and an error in one alert's detail costs that detail: a standing alarm is in the returned set on every pass. `hydrated` is
 * false only before the first device list of this process (ConnectivityContext.lastDeviceListSuccessAt 0).
 */
export function panelSlotTempPass(devices: Record<string, DeviceSnapshot>, nowMs: number, hydrated: boolean): Alert[] {
  startedAtMs ??= nowMs;
  try {
    advanceAll(devices, nowMs, hydrated);
  } catch {
    /* no battery advanced on this pass; every standing episode is emitted below as it stood */
  }
  const out: Alert[] = [];
  for (const ep of episodes.values()) {
    try {
      out.push(alertFor(ep, devices, nowMs, hydrated));
    } catch {
      out.push({
        id: idOf(ep), severity: ep.level, category: 'Thermal', device: ep.label,
        title: TITLE[ep.level], coreNum: ep.coreNum, sourceSn: ep.coreSn,
        detail: `The alarm on the panel's slot reading stands at ${ep.level}; its detail could not be built on this pass.`,
      });
    }
    leftOnRecord.delete(idOf(ep));
  }
  return out;
}

/* ───────────────────────────── the alert ───────────────────────────── */

function holdCauseText(h: Hold, ep: SlotTempEpisode, nowMs: number): string {
  const P = h.panelName;
  const s = h.slot;
  const moved = h.panelSn !== ep.last.panelSn || (s != null && s !== ep.last.slot);
  const lead = moved ? `${P}'s latest report lists ${ep.label} in slot ${s}, and ` : '';
  const start = startedAtMs ?? nowMs;
  const ends = `; this alarm ends after ${PANEL_SLOT_TEMP_CONFIRM_READINGS} reports in a row that list the slot as not connected or with another battery in it (${ep.unlisted} so far)`;
  const tail = ((): string => {
    switch (h.cause) {
      case 'not-hydrated': return `the EcoFlow device list has not been read since the add-on started at ${whenText(start, nowMs)}`;
      case 'gone': return `${P} is not in the EcoFlow device list`;
      case 'offline': return `EcoFlow lists ${P} offline`;
      case 'no-poll': return `no polled report from ${P} has been read since the add-on started`;
      case 'stale': return `no polled report from ${P} has been read for ${ageAtLeast(nowMs - (h.atMs ?? nowMs))}`;
      case 'replay': return `the add-on takes ${P}'s reports as a replay of an earlier report; their circuit, grid and pool readings first stopped moving at or before ${whenText(h.atMs ?? nowMs, nowMs)}`;
      case 'not-fresh': return `the add-on does not take ${P}'s reading as current`;
      case 'unmeasured': return `${P}'s latest report carries no circuit readings, so it is not taken as a new report`;
      case 'baseline': return `no report from ${P} has been counted since the add-on started at ${whenText(start, nowMs)} (the first one read after a start is not counted: it may repeat one from before the start)`;
      case 'repeat': return `${P}'s latest report has the same circuit and grid watts and slot data as an earlier one, so it is not taken as a new report`;
      case 'no-hw': return `${P} shows slot ${s} with no hardware link`;
      case 'no-temp': return `${P}'s report at ${whenText(h.atMs ?? nowMs, nowMs)} gives no temperature for slot ${s}`;
      case 'glitch': return `${P}'s report at ${whenText(h.atMs ?? nowMs, nowMs)} gives slot ${s} as ${h.x} °C, which this alarm does not count (it counts ${PANEL_SLOT_TEMP_GLITCH_FLOOR_C + 1}–${PANEL_SLOT_TEMP_GLITCH_CEILING_C - 1} °C)`;
      case 'slot-unclear': return `${P}'s latest report is missing slot data, so whether ${ep.label} is still in one of its slots cannot be told`;
      case 'hot-not-connected': return `${P}'s latest report lists slot ${s} as not connected, and still gives a temperature for ${ep.label} there at or above the ${lineText('info')} line: ${panelSlotTempF(h.x as number)}°F (${h.x} °C)`;
      case 'not-connected': return `${P}'s latest report lists slot ${s} as not connected${ends}`;
      case 'other-battery': return `${P}'s latest report lists another battery in slot ${s}${ends}`;
    }
  })();
  return `${lead}${tail}`;
}

function alertFor(ep: SlotTempEpisode, devices: Record<string, DeviceSnapshot>, nowMs: number, hydrated: boolean): Alert {
  const dev = devices[ep.coreSn];
  const C = ep.label;
  const r = ep.last;
  const P = devices[r.panelSn]?.deviceName ?? r.panelName;
  const F = panelSlotTempF(r.c);
  const at = whenText(r.atMs, nowMs);
  const hold = holds.get(ep.coreSn);
  const absent = isAbsentLabel(C);
  const why = whyClause(dev, ep, hydrated, nowMs);
  const reading = `${P}'s last counted reading for slot ${r.slot}${absent ? '' : ` (${C})`}, at ${at}, was ${F}°F (${r.c} °C), at or above the ${lineText(ep.level)} line.`;
  const what = `That is the one battery temperature the panel reports for that slot, not ${possessive(C)} hottest cell.`;
  const held = hold ? ` No reading has been counted since then: ${holdCauseText(hold, ep, nowMs)}. The alarm is held, not cleared.` : '';
  // Short: a critical says its title twice around this, inside one spoken pass (poolOut.ts POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS,
  // held by test for every critical shape). The panel is named only for a battery that is named by its slot.
  const spoken = `${absent ? P : 'The panel'} read ${F}°F for ${absent ? `slot ${r.slot}` : ep.coreNum != null ? `Core ${ep.coreNum}` : C}, not the hottest cell.${hold ? ' Held: no reading counted since.' : ''}`;
  const lines = LEVELS.slice().reverse().map((l) => `${l} ≥ ${panelSlotTempF(PANEL_SLOT_TEMP_LINES_C[l])}°F (${PANEL_SLOT_TEMP_LINES_C[l]} °C)`).join(' · ');
  const facts: AlertFact[] = [
    { label: 'Last counted reading', value: `${F}°F (${r.c} °C) from ${P} slot ${r.slot} at ${at}` },
    { label: 'What it is', value: 'The one battery temperature the panel reports for the slot, in whole degrees: not the hottest cell' },
    { label: 'Lines (panel reading)', value: `${lines}, each ${PANEL_SLOT_TEMP_OFFSET_C} °C under the line of the same level for a Core's own hottest cell` },
    { label: 'Raised and lowered', value: `info on one counted reading at or above its line; warning and critical on ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted readings in a row at or above theirs (more than ${PANEL_SLOT_TEMP_STREAK_GAP_MS / 60_000} min between two starts the count again); one counted reading under a level's line lowers or ends it` },
    { label: 'Counted reading', value: `a report from a panel the add-on takes as current (listed online, read within ${READBACK_MIN} min, not a replay) that is not the first one after the add-on starts, and whose circuit and grid watts and slot data are not all those of an earlier one (remembered since that start: the last ${REPORTS_REMEMBERED} that differed from the one before); not ${PANEL_SLOT_TEMP_GLITCH_FLOOR_C} °C or less or ${PANEL_SLOT_TEMP_GLITCH_CEILING_C} °C or more` },
    { label: 'Own cell temperatures', value: why },
    { label: 'Peak', value: `${panelSlotTempF(ep.peak.c)}°F (${ep.peak.c} °C) at ${whenText(ep.peak.atMs, nowMs)}` },
    ...(hold ? [{ label: 'Held', value: holdCauseText(hold, ep, nowMs) }] : []),
  ];
  return {
    id: idOf(ep),
    severity: ep.level,
    category: 'Thermal',
    device: C,
    title: TITLE[ep.level],
    detail: `${reading} ${what}${held} ${why}.`,
    spokenDetail: spoken,
    facts,
    coreNum: ep.coreNum,
    sourceSn: ep.coreSn,
  };
}

/** The standing episode an id belongs to. */
const episodeOf = (id: string): SlotTempEpisode | undefined => [...episodes.values()].find((ep) => idOf(ep) === id);

/** The last counted reading of the episode an id belongs to (featureSnapshot), or null. Never the battery's projection. */
export function panelSlotTempFeatureOf(id: string): { c: number; slot: number } | null {
  const ep = episodeOf(id);
  return ep ? { c: ep.last.c, slot: ep.last.slot } : null;
}

/* ───────────────────────────── the monitor's questions ───────────────────────────── */

/** The falling edge's question: did an id that this process emitted leave the set on a transition recorded here? Asked by
 *  order, never by time: a host clock set back between a raise and its end dates the end before the raise. */
export function panelSlotTempLeftOnRecord(id: string): boolean { return leftOnRecord.has(id); }

/** The newest transition of an id, in the order recorded, among those dated at or after `sinceMs` (all when omitted). */
const latestRecord = (id: string, sinceMs = -Infinity): SlotTempTransition | null =>
  records.findLast((r) => r.id === id && r.atMs >= sinceMs) ?? null;

/** When the id left the alert set on a transition recorded at or after `sinceMs` (the newest), else null. */
export function panelSlotTempFellAt(id: string, sinceMs: number): number | null {
  return latestRecord(id, sinceMs)?.atMs ?? null;
}

/** The monitor's boot orphan hold: a temp-slot id with no transition on record at or after the push is held. */
export function panelSlotTempOrphanHeld(id: string, pushedAtMs: number): boolean {
  return isPanelSlotTempId(id) && panelSlotTempFellAt(id, pushedAtMs) == null;
}

/** For the first evaluation after a restart, when the monitor tracks no entry and only times are left (inside a process it
 *  goes by order: TrackedAlert.endedOnRecordMs): a standing temp-slot alert whose notify record predates a transition of the
 *  same id. That transition's time: the record is an earlier episode's, and the one standing is pushed as new. Null for any
 *  other alert, and when the level standing now was raised at or before that push, which is then taken as its own. With a
 *  host clock that was set back before the restart the times can mislead: an alarm raised after the step and not yet pushed
 *  can be dated before the push of the one that ended, and is then taken as already pushed. */
export function panelSlotTempEndedEpisodeAt(alert: Pick<Alert, 'id'>, rec: { ts: number } | undefined): number | null {
  if (rec == null || !isPanelSlotTempId(alert.id)) return null;
  const ep = episodeOf(alert.id);
  return ep != null && ep.levelSinceMs <= rec.ts ? null : panelSlotTempFellAt(alert.id, rec.ts);
}

/** After an alarm that ended: whether one for its battery stands again, as a sentence (a raise writes no record). */
function standsAgainText(ended: SlotTempTransition, nowMs: number): string {
  const ep = [...episodes.values()].find((e) => ended.id.startsWith(`${PANEL_SLOT_TEMP_ID_PREFIX}${e.coreSn}-`));
  return ep ? ` An alarm for this battery stands again, at ${ep.level} since ${whenText(ep.levelSinceMs, nowMs)}.` : '';
}

/** What became of an alarm since the change of level `rec`, as a sentence or two: its battery's newest record, when that is a
 *  later one (a notice can wait for the quiet hours to end). */
function sinceThenText(rec: SlotTempTransition, nowMs: number): string {
  const alarmOf = (r: SlotTempTransition): string => r.id.replace(`-${r.from}`, '');
  const now = records.findLast((r) => alarmOf(r) === alarmOf(rec));
  if (now == null || now === rec) return '';
  const at = whenText(now.atMs, nowMs);
  if (now.to != null) return ` Since then the alarm was ${now.kind === 'up' ? 'raised' : 'lowered'} to ${now.to}, at ${at}.`;
  return (now.kind === 'cleared' ? ` Since then the alarm ended, at ${at}, on a counted reading of ${panelSlotTempF(now.last.c)}°F (${now.last.c} °C).`
    : ` Since then the alarm ended, at ${at}; that end does not say the battery cooled.`) + standsAgainText(now, nowMs);
}

/** What the resolve push of a temp-slot id says, from the newest transition of that id: the word in place of "Resolved",
 *  the title and the body. Built at send time, so its clock times read against `nowMs`. */
export function panelSlotTempNotice(id: string, nowMs: number): { prefix: string; title: string; body: string } | null {
  const rec = latestRecord(id);
  if (rec == null) return null;
  const r = rec.last;
  const C = rec.label;
  const P = r.panelName;
  const absent = isAbsentLabel(C);
  const where = `${P}'s counted reading for slot ${r.slot}${absent ? '' : ` (${C})`}`;
  const at = whenText(rec.atMs, nowMs);
  const F = panelSlotTempF(r.c);
  const what = `That is the one battery temperature the panel reports for that slot, not ${possessive(C)} hottest cell.`;
  switch (rec.kind) {
    case 'up':
      return {
        prefix: 'Replaced',
        title: `Battery temperature alarm raised to ${rec.to} (panel slot reading)`,
        body: `At ${at} ${where} was ${F}°F (${r.c} °C): ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted readings in a row had reached the ${lineText(rec.to as Severity)} line, so this ${rec.from} alarm was replaced by the ${rec.to} one. ${what}${sinceThenText(rec, nowMs)}`,
      };
    case 'down':
      return {
        prefix: 'Replaced',
        title: `Battery temperature alarm lowered to ${rec.to} (panel slot reading)`,
        body: `At ${at} ${where} was ${F}°F (${r.c} °C), under the ${lineText(rec.from)} line, so this ${rec.from} alarm was replaced by the ${rec.to} one. ${what}${sinceThenText(rec, nowMs)}`,
      };
    case 'cleared':
      return {
        prefix: 'Resolved',
        title: 'Battery temperature under the line (panel slot reading)',
        body: `At ${at} ${where} was ${F}°F (${r.c} °C), under the ${lineText('info')} line, so the alarm on the panel's reading ended; it had reached ${panelSlotTempF(rec.peak.c)}°F (${rec.peak.c} °C) at ${whenText(rec.peak.atMs, nowMs)}. ${what}${standsAgainText(rec, nowMs)}`,
      };
    case 'own-cells': {
      const own = rec.own as OwnCells;
      const reports = `(its own telemetry last carried new cell readings at ${whenText(own.atMs, nowMs)}, its hottest temperature ${panelSlotTempF(own.hotC)}°F (${own.hotC} °C))`;
      const last = `${P}'s last counted reading for slot ${r.slot}, ${F}°F (${r.c} °C) at ${whenText(r.atMs, nowMs)}, was`;
      return r.c > own.hotC ? {
        prefix: 'Ended',
        title: 'Battery temperature, last panel reading over 10 min old (panel slot reading)',
        body: `At ${at} the last counted reading of ${P}'s slot ${r.slot} was over ${PANEL_SLOT_TEMP_STREAK_GAP_MS / 60_000} min old, and ${C} was reporting its own cell temperatures ${reports}, so this alarm on the panel's slot reading ended. ${last} above that: a pack may be missing from ${possessive(C)} own telemetry, and whether the battery has cooled is not known here.${standsAgainText(rec, nowMs)}`,
      } : {
        prefix: 'Ended',
        title: `Battery temperature read from ${possessive(C)} own cells again`,
        body: `At ${at} ${C} was reporting its own cell temperatures again ${reports}, and ${last} not above that, so this alarm on the panel's slot reading ended, and the add-on went back to judging ${possessive(C)} temperature from its own cells. This notice does not say the battery cooled.${standsAgainText(rec, nowMs)}`,
      };
    }
    case 'unlisted':
      return {
        prefix: 'Ended',
        title: 'Battery temperature no longer read (panel slot reading)',
        body: `At ${at} ${P}'s last ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted reports listed slot ${r.slot} as not connected or with another battery in it, and no panel whose reading was current listed ${C} in a connected slot, so this alarm on the panel's slot reading ended. Its last counted reading, at ${whenText(r.atMs, nowMs)}, was ${F}°F (${r.c} °C); whether ${C} has cooled is not known here.${standsAgainText(rec, nowMs)}`,
      };
  }
}

/* ───────────────────────────── the file ───────────────────────────── */

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isSev = (v: unknown): v is Severity => v === 'info' || v === 'warning' || v === 'critical';
function parseReading(v: unknown): SlotTempReading | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!isNum(o.c) || !isNum(o.atMs) || typeof o.panelSn !== 'string' || typeof o.panelName !== 'string' || !isNum(o.slot)) return null;
  return { c: o.c, atMs: o.atMs, panelSn: o.panelSn, panelName: o.panelName, slot: o.slot };
}
function parseCounted(v: unknown): Counted | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  return isNum(o.c) && isNum(o.atMs) ? { c: o.c, atMs: o.atMs } : null;
}
/** One episode as the file holds it, or null when any field is missing or of the wrong type. PURE. */
export function parseSlotTempEpisode(v: unknown): SlotTempEpisode | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const last = parseReading(o.last);
  const peak = parseCounted(o.peak);
  if (typeof o.coreSn !== 'string' || o.coreSn === '' || !isSev(o.level) || typeof o.idSuffix !== 'string' || typeof o.label !== 'string') return null;
  if (!(o.coreNum === null || isNum(o.coreNum)) || !isNum(o.raisedAtMs) || !isNum(o.levelSinceMs) || last == null || peak == null) return null;
  if (!isNum(o.streakWarn) || !isNum(o.streakCrit) || !isNum(o.unlisted) || !Array.isArray(o.counted)) return null;
  const counted = o.counted.map(parseCounted);
  if (counted.some((r) => r == null)) return null;
  return {
    coreSn: o.coreSn, level: o.level, idSuffix: o.idSuffix, label: o.label, coreNum: o.coreNum as number | null,
    raisedAtMs: o.raisedAtMs, levelSinceMs: o.levelSinceMs, peak, last, counted: counted as Counted[],
    streakWarn: o.streakWarn, streakCrit: o.streakCrit, unlisted: o.unlisted,
  };
}
function parseRecord(v: unknown): SlotTempTransition | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const last = parseReading(o.last);
  const peak = parseCounted(o.peak);
  const kinds: readonly string[] = ['up', 'down', 'cleared', 'own-cells', 'unlisted'];
  if (typeof o.id !== 'string' || !isPanelSlotTempId(o.id) || !isNum(o.atMs) || typeof o.kind !== 'string' || !kinds.includes(o.kind)) return null;
  if (!isSev(o.from) || !(o.to === null || isSev(o.to)) || typeof o.label !== 'string' || last == null || peak == null) return null;
  const own = o.own as OwnCells | null;
  if (o.kind === 'own-cells' ? !isNum(own?.atMs) || !isNum(own?.hotC) : own !== null) return null;
  return { id: o.id, atMs: o.atMs, kind: o.kind as SlotTempTransitionKind, from: o.from, to: o.to as Severity | null, label: o.label, last, peak, own };
}

function stateJson(): { json: string; shape: string } {
  const eps = [...episodes.values()].sort((a, b) => (a.coreSn < b.coreSn ? -1 : 1));
  const json = JSON.stringify({ version: 1, episodes: eps, records });
  // The "shape": everything but a new reading's value and time. A change of shape is written at once.
  const shape = JSON.stringify({ e: eps.map((e) => [e.coreSn, e.level, e.idSuffix, e.label, e.coreNum, e.unlisted]), r: records.length, h: [...holds.entries()].map(([k, h]) => [k, holdKey(h)]) });
  return { json, shape };
}

/**
 * Read the file at start-up, before the first evaluation. Every valid episode is carried with no gap limit (it holds until
 * a counted reading confirms or clears it); records younger than PANEL_SLOT_TEMP_RECORD_KEEP_MS are kept. A missing file
 * carries nothing; an unreadable or malformed one carries nothing and says so. Sets the logger.
 */
export function restorePanelSlotTemp(path: string, nowMs: number, log: (m: string) => void): void {
  _resetPanelSlotTempForTest(); // a start: nothing of an earlier holder (a test's earlier monitor) is carried but the file
  logger = log;
  startedAtMs = nowMs;
  let raw: unknown;
  try {
    if (!existsSync(path)) return;
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    log(`panel-slot-temp: state at ${path} is unreadable (${e instanceof Error ? e.message : String(e)}) — ignored; no episode is carried across the restart, and one is raised again only on counted readings`);
    return;
  }
  const o = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (o == null || !Array.isArray(o.episodes) || !Array.isArray(o.records)) {
    log(`panel-slot-temp: state at ${path} is malformed — ignored; no episode is carried across the restart, and one is raised again only on counted readings`);
    return;
  }
  let skipped = 0;
  for (const v of o.episodes) {
    const ep = parseSlotTempEpisode(v);
    if (ep == null) { skipped++; continue; }
    episodes.set(ep.coreSn, ep);
  }
  for (const v of o.records) {
    const r = parseRecord(v);
    if (r == null) { skipped++; continue; }
    if (nowMs - r.atMs <= PANEL_SLOT_TEMP_RECORD_KEEP_MS) records.push(r);
  }
  const st = stateJson();
  onDiskJson = st.json;
  onDiskShape = st.shape;
  onDiskAtMs = nowMs;
  if (episodes.size > 0) {
    const list = [...episodes.values()].map((e) => `${e.label} ${e.level} since ${whenText(e.levelSinceMs, nowMs)}`).join(', ');
    log(`panel-slot-temp: ${episodes.size} episode(s) carried across the restart (${list}); each keeps its level, and no reading has been counted for it since the restart`);
  }
  if (skipped > 0) log(`panel-slot-temp: ${skipped} entr${skipped === 1 ? 'y' : 'ies'} in ${path} malformed — ignored`);
}

/**
 * Write the state after an evaluation when it changed: at once for a change of level, hold, end or record; at most once
 * every PANEL_SLOT_TEMP_PERSIST_EVERY_MS for a new reading alone. Nothing is written while there was never anything to
 * write. Best-effort: a failed write is retried on the next evaluation, and nothing is thrown into the alarm loop.
 */
export function persistPanelSlotTemp(path: string, nowMs: number): void {
  const st = stateJson();
  if (st.json === onDiskJson) return;
  if (onDiskJson == null && episodes.size === 0 && records.length === 0) return;
  if (st.shape === onDiskShape && Math.abs(nowMs - onDiskAtMs) < PANEL_SLOT_TEMP_PERSIST_EVERY_MS) return;
  try {
    atomicWriteFileSync(path, st.json);
    onDiskJson = st.json;
    onDiskShape = st.shape;
    onDiskAtMs = nowMs;
  } catch {
    /* retried on the next evaluation */
  }
}
