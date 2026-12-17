/**
 * panelSlotTemp.ts — the battery temperature alarm read from a panel's slot reading, for a battery in a connected panel
 * slot that sends no fresh telemetry of its own.
 *
 * WHY. A Core's own cell temperature alarm (alerts.ts `temp-cell-…`) reads its packs, and a Core the EcoFlow cloud lists
 * offline, or one that has sent nothing since the add-on started, has no packs to read: no battery temperature alarm can
 * fire for it at all. The panel still reports ONE temperature per connected slot (`emsBatTemp`, whole °C). This module
 * alarms on that reading, on lines of its own: while the Cores reported their own cells, a Core's hottest cell read above
 * its slot's panel reading, so each line here is the cell line of the same level less PANEL_SLOT_TEMP_OFFSET_C.
 *
 * WHO IS COVERED. A battery a panel lists in a connected slot with a serial (connectedSourceListings: one listing per
 * battery, a panel whose reading is current first), on any panel, whose own cell temperatures are not current: its device
 * is not on the account, is not a DELTA Pro Ultra, is listed offline, has no projection, has sent no telemetry of its own
 * within OWN_TELEMETRY_STALE_MS (alerts.ts STALE_MS, pinned equal by test), or carries no cell temperature. A Core listed
 * online on a projection kept from before an outage is covered until telemetry of its own arrives.
 *
 * A COUNTED READING. The panel's reading is current by the server's rule (shp2ReadbackFresh: listed online, a quota within
 * five minutes, not a cloud replay), its circuits make its reports comparable (a content witness), its content moved since
 * the last reading counted for that battery (contentNewAtMs), and it is not the first body this process saw from that
 * panel (that one may repeat a report from before a restart: it sets the baseline). The slot has a hardware link and a
 * temperature; a value of PANEL_SLOT_TEMP_GLITCH_FLOOR_C or less, or PANEL_SLOT_TEMP_GLITCH_CEILING_C or more (after
 * rounding), is not a reading. Classified and printed on the rounded °C; °F is shown from the rounded °C.
 *
 * LEVELS. Info on one counted reading at or above its line; warning and critical on PANEL_SLOT_TEMP_CONFIRM_READINGS
 * counted readings in a row at or above theirs (a gap of more than PANEL_SLOT_TEMP_STREAK_GAP_MS between counted readings
 * starts the count again). A standing level is kept by any counted reading at or above its own line; one counted reading
 * under it lowers it to the reading's class, or ends the alarm under the info line. No hysteresis.
 *
 * NO READING, NO CHANGE. While no reading is counted (the panel offline, stale, replayed, unmeasurable, not reporting since
 * the start; the slot with no hardware link, no temperature or a glitch value; the battery no longer listed), the standing
 * level is HELD with a sentence that says why, and is neither raised nor cleared from a frozen value.
 *
 * IDS. `temp-slot-<battery serial>-<severity>`, with `-<panel serial>` on a panel other than the house panel (latched at
 * the raise): the severity is in the id as in the cell alarm, so a change of level is a new id. Every id that leaves the set
 * has a TRANSITION RECORD here (up, down, cleared, own-cells, unlisted), and the monitor resolves a temp-slot id only on one
 * (panelSlotTempFellAt), with its text (panelSlotTempNotice); an id that leaves with no record is frozen, never resolved.
 *
 * ENDS. A counted reading under the info line; telemetry of its own with a cell temperature (its own alarms take over; the
 * notice does not say the battery cooled); PANEL_SLOT_TEMP_CONFIRM_READINGS counted reports in a row from the episode's
 * panel that carry a list of connected batteries and list it nowhere, with no other panel listing it. A report with no such
 * list (a partial body) neither raises nor ends anything. No cold-side alarm: the panel's reading is offset from the HOTTEST
 * cell (not the coldest), and its one-sample glitch is a reading of about 0 °C, exactly a cold false positive.
 *
 * STATE. Per battery, in a main-thread holder like the host-pressure episode; written beside the DB (panel-slot-temp.json,
 * atomic) after each evaluation that changed it, at most once a minute for a new reading alone, and read back before the
 * first evaluation: a restart neither drops a standing alarm nor pushes it again, and the restored episode holds until a
 * counted reading confirms or clears it. The per-panel baseline is this process's only and is never written.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { DeviceSnapshot } from './snapshot.js';
import type { DpuProjection, Shp2Projection } from './ecoflow/project.js';
import type { Alert, AlertFact, Severity } from './alerts.js';
import { atomicWriteFileSync } from './atomicWrite.js';
import { allShp2s, connectedSourceListings, poolOutHouseSn, shp2ReadbackFresh, SHP2_READBACK_STALE_MS } from './shp2Membership.js';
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
  | 'not-hydrated' | 'gone' | 'offline' | 'no-projection' | 'no-poll' | 'stale' | 'replay' | 'not-fresh' | 'unmeasured' | 'baseline'
  | 'no-hw' | 'no-temp' | 'glitch' | 'no-table' | 'unlisted';
interface Hold { cause: HoldCause; panelSn: string; panelName: string; slot: number | null; x?: number; atMs?: number }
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
  peak: { c: number; atMs: number };
  last: SlotTempReading;
  streakWarn: number;
  streakCrit: number;
  /** The panel body last taken for this battery (counted, a glitch, no temperature, or an unlisting report). */
  lastBodyAtMs: number;
  /** Counted reports in a row that list this battery in no connected slot. */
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
  peak: { c: number; atMs: number };
  /** own-cells: when the battery's own telemetry arrived. */
  ownAtMs: number | null;
}

const episodes = new Map<string, SlotTempEpisode>();
const holds = new Map<string, Hold>();
let records: SlotTempTransition[] = [];
/** Per panel: the first contentNewAtMs this process saw (the baseline body, never counted). */
const baselineByPanel = new Map<string, number>();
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
  baselineByPanel.clear();
  startedAtMs = null;
  logger = () => {};
  onDiskJson = null;
  onDiskShape = null;
  onDiskAtMs = 0;
}

export function setPanelSlotTempLogger(log: (m: string) => void): void { logger = log; }

/** The standing episodes (read-only copies), for tests and the debug view. */
export function panelSlotTempEpisodes(): SlotTempEpisode[] {
  return [...episodes.values()].map((e) => ({ ...e, peak: { ...e.peak }, last: { ...e.last } }));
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
const possessive = (label: string): string => (label.startsWith('the battery in ') ? "the battery's" : `${label}'s`);
const STALE_MIN = Math.round(OWN_TELEMETRY_STALE_MS / 60_000);
const READBACK_MIN = Math.round(SHP2_READBACK_STALE_MS / 60_000);

/* ───────────────────────────── the battery's own telemetry ───────────────────────────── */

/** When the battery's own cell temperatures are current: the time of its own telemetry, else null. PURE. */
export function ownCellTempsAtMs(dev: DeviceSnapshot | undefined, nowMs: number): number | null {
  if (!dev || !isDpuProduct(dev.productName) || dev.online !== true) return null;
  const p = dev.projection;
  if (p?.kind !== 'dpu') return null;
  const at = dev.lastTelemetryAtMs;
  if (typeof at !== 'number' || !Number.isFinite(at) || nowMs - at > OWN_TELEMETRY_STALE_MS) return null;
  return (p as DpuProjection).packs.some((pk) => (pk.maxCellTemp ?? pk.temp) != null) ? at : null;
}

/** Why the battery's own cell temperatures are not the basis, as one clause. PURE. */
function whyClause(dev: DeviceSnapshot | undefined, label: string, hydrated: boolean, last: SlotTempReading, nowMs: number): string {
  if (!dev) {
    return hydrated
      ? `No device on the EcoFlow account matches the battery ${last.panelName} lists in slot ${last.slot}, so no cell temperature of its own is read`
      : `The EcoFlow device list has not been read since the add-on started, so whether ${label} reports its own cell temperatures is not known here`;
  }
  if (!isDpuProduct(dev.productName)) return `${label} is not a DELTA Pro Ultra, so the add-on reads no cell temperature from it`;
  if (dev.online !== true) return `EcoFlow lists ${label} offline, so its own cell temperatures are not evaluated`;
  if (dev.projection?.kind !== 'dpu') return `${label} has sent no telemetry of its own since the add-on started, so its own cell temperatures are not read`;
  const at = dev.lastTelemetryAtMs;
  if (typeof at !== 'number' || !Number.isFinite(at) || nowMs - at > OWN_TELEMETRY_STALE_MS) {
    return typeof at === 'number' && Number.isFinite(at) && at > 0
      ? `${label} is listed online, but its own telemetry last arrived at ${whenText(at, nowMs)}, more than ${STALE_MIN} min ago, so its own cell temperatures are not current`
      : `${label} is listed online, but no telemetry of its own has arrived in the last ${STALE_MIN} min, so its own cell temperatures are not current`;
  }
  return `${label}'s own telemetry carries no cell temperature`;
}

/* ───────────────────────────── one listing, one pass ───────────────────────────── */

type Shp2Device = DeviceSnapshot & { projection: Shp2Projection };
type Listing = { panel: Shp2Device; src: Shp2Projection['sources'][number] };
type Obs =
  | { kind: 'hold'; hold: Hold }
  | { kind: 'same' }
  | { kind: 'taken'; bodyAtMs: number; hold: Hold }
  | { kind: 'counted'; c: number; bodyAtMs: number };

/** Why a panel's reading is not current, or null when it is (shp2ReadbackFresh's own conditions, in its order). */
function panelHold(panel: DeviceSnapshot | undefined, slot: number | null, nowMs: number, hydrated: boolean, name: string, sn: string): Hold | null {
  const h = (cause: HoldCause, extra: Partial<Hold> = {}): Hold => ({ cause, panelSn: sn, panelName: name, slot, ...extra });
  if (!panel) return h(hydrated ? 'gone' : 'not-hydrated');
  if (panel.online !== true) return h('offline');
  if (panel.projection?.kind !== 'shp2') return h('no-projection');
  const q = panel.lastQuotaAtMs;
  if (typeof q !== 'number' || !Number.isFinite(q) || q <= 0) return h('no-poll');
  if (nowMs - q > SHP2_READBACK_STALE_MS) return h('stale', { atMs: q });
  if (panel.contentStaleSinceMs != null) return h('replay', { atMs: panel.contentStaleSinceMs });
  if (!shp2ReadbackFresh(panel, nowMs)) return h('not-fresh');
  if (shp2ContentWitness(panel.projection) == null) return h('unmeasured');
  const bodyAt = panel.contentNewAtMs;
  const base = baselineByPanel.get(sn);
  if (bodyAt == null || base == null || bodyAt <= base) return h('baseline');
  return null;
}

function observe(l: Listing, ep: SlotTempEpisode | undefined, nowMs: number, hydrated: boolean): Obs {
  const { panel, src } = l;
  const held = panelHold(panel, src.slot, nowMs, hydrated, panel.deviceName, panel.sn);
  if (held) return { kind: 'hold', hold: held };
  if (!src.hwConnect) return { kind: 'hold', hold: { cause: 'no-hw', panelSn: panel.sn, panelName: panel.deviceName, slot: src.slot } };
  const bodyAtMs = panel.contentNewAtMs as number;
  if (ep && bodyAtMs <= ep.lastBodyAtMs) return { kind: 'same' };
  const raw = src.emsBatTemp;
  if (raw == null || !Number.isFinite(raw)) {
    return { kind: 'taken', bodyAtMs, hold: { cause: 'no-temp', panelSn: panel.sn, panelName: panel.deviceName, slot: src.slot, atMs: bodyAtMs } };
  }
  const c = Math.round(raw);
  if (c <= PANEL_SLOT_TEMP_GLITCH_FLOOR_C || c >= PANEL_SLOT_TEMP_GLITCH_CEILING_C) {
    return { kind: 'taken', bodyAtMs, hold: { cause: 'glitch', panelSn: panel.sn, panelName: panel.deviceName, slot: src.slot, x: c, atMs: bodyAtMs } };
  }
  return { kind: 'counted', c, bodyAtMs };
}

function holdKey(h: Hold | undefined): string { return h == null ? '' : `${h.cause}|${h.panelSn}|${h.slot}`; }

function setHold(ep: SlotTempEpisode, hold: Hold, nowMs: number): void {
  const prev = holds.get(ep.coreSn);
  holds.set(ep.coreSn, hold);
  if (holdKey(prev) !== holdKey(hold)) {
    logger(`panel-slot-temp: ${ep.label} ${ep.level} held, not cleared — ${holdCauseText(hold, ep, nowMs)}`);
  }
}

function clearHold(ep: SlotTempEpisode): void {
  if (holds.delete(ep.coreSn)) {
    logger(`panel-slot-temp: ${ep.label} ${ep.level} — a reading is counted again (${ep.last.panelName} slot ${ep.last.slot}, ${ep.last.c} °C)`);
  }
}

function pushRecord(ep: SlotTempEpisode, kind: SlotTempTransitionKind, to: Severity | null, atMs: number, ownAtMs: number | null = null): void {
  records.push({
    id: panelSlotTempId(ep.coreSn, ep.level, ep.idSuffix), atMs, kind, from: ep.level, to,
    label: ep.label, last: { ...ep.last }, peak: { ...ep.peak }, ownAtMs,
  });
}

function endEpisode(ep: SlotTempEpisode, kind: Exclude<SlotTempTransitionKind, 'up' | 'down'>, atMs: number, ownAtMs: number | null = null): void {
  pushRecord(ep, kind, null, atMs, ownAtMs);
  episodes.delete(ep.coreSn);
  holds.delete(ep.coreSn);
  const why = kind === 'cleared'
    ? `${ep.last.panelName} slot ${ep.last.slot} counted ${ep.last.c} °C, under the ${lineText('info')} line`
    : kind === 'own-cells'
      ? `${ep.label} reports its own cell temperatures again; the alarm does not say the battery cooled`
      : `${ep.last.panelName}'s last ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted reports list ${ep.label} in no connected slot, and no other panel lists it`;
  logger(`panel-slot-temp: ${ep.label} ${ep.level} ended (${kind}) — ${why}`);
}

function applyReading(ep: SlotTempEpisode | undefined, coreSn: string, c: number, bodyAtMs: number, l: Listing,
  devices: Record<string, DeviceSnapshot>, nowMs: number, houseSn: string | undefined): void {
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
      raisedAtMs: nowMs, levelSinceMs: nowMs, peak: { c, atMs: bodyAtMs }, last: reading,
      streakWarn: sw, streakCrit: sc, lastBodyAtMs: bodyAtMs, unlisted: 0,
    };
    episodes.set(coreSn, created);
    logger(`panel-slot-temp: ${label} ${level} raised — ${reading.panelName} slot ${reading.slot} counted ${c} °C (${panelSlotTempF(c)}°F), at or above the ${lineText(level)} line; the panel's one temperature for that battery, not the hottest cell`);
    return;
  }
  if (bodyAtMs - ep.last.atMs > PANEL_SLOT_TEMP_STREAK_GAP_MS) { ep.streakWarn = 0; ep.streakCrit = 0; }
  ep.streakWarn = c >= PANEL_SLOT_TEMP_LINES_C.warning ? ep.streakWarn + 1 : 0;
  ep.streakCrit = c >= PANEL_SLOT_TEMP_LINES_C.critical ? ep.streakCrit + 1 : 0;
  ep.last = reading;
  ep.lastBodyAtMs = bodyAtMs;
  if (c > ep.peak.c) ep.peak = { c, atMs: bodyAtMs };
  clearHold(ep);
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

/** A list of connected batteries in this panel's report: one slot connected with a serial (snapshot.ts adopts no
 *  empty roster either). */
function carriesSlotTable(panel: Shp2Device): boolean {
  return (panel.projection.sources ?? []).some((s) => s.isConnected && !!s.sn);
}

function advanceUnlisted(ep: SlotTempEpisode, devices: Record<string, DeviceSnapshot>, nowMs: number, hydrated: boolean): void {
  const panel = devices[ep.last.panelSn];
  const name = panel?.deviceName ?? ep.last.panelName;
  const held = panelHold(panel, ep.last.slot, nowMs, hydrated, name, ep.last.panelSn);
  if (held) { setHold(ep, held, nowMs); return; }
  const p = panel as Shp2Device;
  const h = (cause: HoldCause): Hold => ({ cause, panelSn: p.sn, panelName: name, slot: ep.last.slot });
  if (!carriesSlotTable(p)) { setHold(ep, h('no-table'), nowMs); return; }
  const bodyAt = p.contentNewAtMs as number;
  if (bodyAt > ep.lastBodyAtMs) {
    ep.unlisted += 1;
    ep.lastBodyAtMs = bodyAt;
    if (ep.unlisted >= PANEL_SLOT_TEMP_CONFIRM_READINGS) { endEpisode(ep, 'unlisted', nowMs); return; }
  }
  setHold(ep, h('unlisted'), nowMs);
}

/**
 * One evaluation: advance every battery a panel lists and every standing episode, then return the alerts. Each battery
 * is contained: an error costs its own advance on this pass, never another battery's alarm. `hydrated` is false only
 * before the first device list of this process (ConnectivityContext.lastDeviceListSuccessAt 0).
 */
export function panelSlotTempPass(devices: Record<string, DeviceSnapshot>, nowMs: number, hydrated: boolean): Alert[] {
  startedAtMs ??= nowMs;
  for (const panel of allShp2s(devices)) {
    if (!baselineByPanel.has(panel.sn) && typeof panel.contentNewAtMs === 'number') baselineByPanel.set(panel.sn, panel.contentNewAtMs);
  }
  records = records.filter((r) => nowMs - r.atMs <= PANEL_SLOT_TEMP_RECORD_KEEP_MS);
  const houseSn = poolOutHouseSn(devices);
  const listings = new Map<string, Listing>();
  for (const l of connectedSourceListings(devices, nowMs)) listings.set(l.src.sn as string, l);
  const sns = new Set<string>([...listings.keys(), ...episodes.keys()]);
  for (const coreSn of sns) {
    try {
      const ep = episodes.get(coreSn);
      const own = ownCellTempsAtMs(devices[coreSn], nowMs);
      if (own != null) {
        if (ep) endEpisode(ep, 'own-cells', nowMs, own);
        continue;
      }
      const l = listings.get(coreSn);
      if (ep && devices[coreSn]) {
        ep.label = devices[coreSn].deviceName;
        if (isDpuProduct(devices[coreSn].productName)) ep.coreNum = coreNumber(devices[coreSn], devices);
      }
      if (!l) {
        if (ep) advanceUnlisted(ep, devices, nowMs, hydrated);
        continue;
      }
      if (ep) ep.unlisted = 0; // a report that lists the battery breaks a run of reports that do not
      const obs = observe(l, ep, nowMs, hydrated);
      if (obs.kind === 'counted') { applyReading(ep, coreSn, obs.c, obs.bodyAtMs, l, devices, nowMs, houseSn); continue; }
      if (!ep) continue;
      if (obs.kind === 'taken') { ep.lastBodyAtMs = obs.bodyAtMs; setHold(ep, obs.hold, nowMs); continue; }
      if (obs.kind === 'hold') { setHold(ep, obs.hold, nowMs); continue; }
      // 'same': the body last taken. A hold on that body (a glitch, no temperature) stands; any other ended with the
      // panel's return, and the last counted reading is again the panel's newest content.
      const h = holds.get(coreSn);
      if (h && h.cause !== 'glitch' && h.cause !== 'no-temp') clearHold(ep);
    } catch {
      /* this battery's advance failed on this pass; its episode, if any, is emitted as it stood */
    }
  }
  const out: Alert[] = [];
  for (const ep of episodes.values()) {
    try {
      out.push(alertFor(ep, devices, nowMs, hydrated));
    } catch {
      out.push({
        id: panelSlotTempId(ep.coreSn, ep.level, ep.idSuffix), severity: ep.level, category: 'Thermal', device: ep.label,
        title: TITLE[ep.level], coreNum: ep.coreNum, sourceSn: ep.coreSn,
        detail: `The alarm on the panel's slot reading stands at ${ep.level}; its detail could not be built on this pass.`,
      });
    }
  }
  return out;
}

/* ───────────────────────────── the alert ───────────────────────────── */

function holdCauseText(h: Hold, ep: SlotTempEpisode, nowMs: number): string {
  const P = h.panelName;
  const s = h.slot;
  const moved = h.panelSn !== ep.last.panelSn || (s != null && s !== ep.last.slot);
  const lead = moved && h.cause !== 'gone' && h.cause !== 'not-hydrated' ? `${P} now lists ${ep.label} in slot ${s}, and ` : '';
  const start = startedAtMs ?? nowMs;
  const tail = ((): string => {
    switch (h.cause) {
      case 'not-hydrated': return `the EcoFlow device list has not been read since the add-on started at ${whenText(start, nowMs)}`;
      case 'gone': return `${P} is not in the EcoFlow device list`;
      case 'offline': return `EcoFlow lists ${P} offline`;
      case 'no-projection': return `${P} has not reported since the add-on started`;
      case 'no-poll': return `no polled report from ${P} has been read since the add-on started`;
      case 'stale': return `no polled report from ${P} has been read for ${ageAtLeast(nowMs - (h.atMs ?? nowMs))}`;
      case 'replay': return `${P}'s reports have carried the same content since at least ${whenText(h.atMs ?? nowMs, nowMs)}, which the add-on takes as a replay of an earlier report`;
      case 'not-fresh': return `the add-on does not take ${P}'s reading as current`;
      case 'unmeasured': return `${P}'s reports carry no circuit readings, so whether a report is new cannot be told`;
      case 'baseline': return `no report from ${P} with new content has been read since the add-on started at ${whenText(start, nowMs)} (the first one after a start is not counted: it may repeat one from before the start)`;
      case 'no-hw': return `${P} shows slot ${s} with no hardware link`;
      case 'no-temp': return `${P}'s report at ${whenText(h.atMs ?? nowMs, nowMs)} gives no temperature for slot ${s}`;
      case 'glitch': return `${P}'s report at ${whenText(h.atMs ?? nowMs, nowMs)} gives slot ${s} as ${h.x} °C, which this alarm does not count (it counts ${PANEL_SLOT_TEMP_GLITCH_FLOOR_C + 1}–${PANEL_SLOT_TEMP_GLITCH_CEILING_C - 1} °C)`;
      case 'no-table': return `${P}'s latest report carries no list of its connected batteries`;
      case 'unlisted': return `${P}'s latest report lists ${ep.label} in no connected slot; this alarm ends after ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted reports in a row that list it nowhere (${ep.unlisted} so far)`;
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
  const absent = C.startsWith('the battery in ');
  const why = whyClause(dev, C, hydrated, r, nowMs);
  const reading = `${P}'s last counted reading for slot ${r.slot}${absent ? '' : ` (${C})`}, at ${at}, was ${F}°F (${r.c} °C), at or above the ${lineText(ep.level)} line.`;
  const what = `That is the one battery temperature the panel reports for that slot, not ${possessive(C)} hottest cell.`;
  const held = hold ? ` No reading has been counted since then: ${holdCauseText(hold, ep, nowMs)}. The alarm is held, not cleared.` : '';
  const spoken = hold
    ? `Held, not cleared: no reading is counted now. ${P}'s last counted reading for ${C} was ${F}°F, the panel's one temperature for that battery, not the hottest cell.`
    : `${P}'s last counted reading for ${C} was ${F}°F, at or above the ${ep.level} line. It is the panel's one temperature for that battery, not the hottest cell.`;
  const lines = LEVELS.slice().reverse().map((l) => `${l} ≥ ${panelSlotTempF(PANEL_SLOT_TEMP_LINES_C[l])}°F (${PANEL_SLOT_TEMP_LINES_C[l]} °C)`).join(' · ');
  const facts: AlertFact[] = [
    { label: 'Last counted reading', value: `${F}°F (${r.c} °C) from ${P} slot ${r.slot} at ${at}` },
    { label: 'What it is', value: 'The one battery temperature the panel reports for the slot, in whole degrees: not the hottest cell' },
    { label: 'Lines (panel reading)', value: `${lines}, each ${PANEL_SLOT_TEMP_OFFSET_C} °C under the line of the same level for a Core's own hottest cell` },
    { label: 'Raised and lowered', value: `info on one counted reading at or above its line; warning and critical on ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted readings in a row at or above theirs (more than ${PANEL_SLOT_TEMP_STREAK_GAP_MS / 60_000} min between two starts the count again); one counted reading under a level's line lowers or ends it` },
    { label: 'Counted reading', value: `a report from a panel the add-on takes as current (listed online, read within ${READBACK_MIN} min, not a replay) whose content is new since the last one counted; not the first one after the add-on starts, and not ${PANEL_SLOT_TEMP_GLITCH_FLOOR_C} °C or less or ${PANEL_SLOT_TEMP_GLITCH_CEILING_C} °C or more` },
    { label: 'Own cell temperatures', value: why },
    { label: 'Peak', value: `${panelSlotTempF(ep.peak.c)}°F (${ep.peak.c} °C) at ${whenText(ep.peak.atMs, nowMs)}` },
    ...(hold ? [{ label: 'Held', value: holdCauseText(hold, ep, nowMs) }] : []),
  ];
  return {
    id: panelSlotTempId(ep.coreSn, ep.level, ep.idSuffix),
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

/** The last counted reading of the episode an id belongs to (featureSnapshot), or null. Never the battery's projection. */
export function panelSlotTempFeatureOf(id: string): { c: number; slot: number } | null {
  for (const ep of episodes.values()) {
    if (panelSlotTempId(ep.coreSn, ep.level, ep.idSuffix) === id) return { c: ep.last.c, slot: ep.last.slot };
  }
  return null;
}

/* ───────────────────────────── the monitor's questions ───────────────────────────── */

/** When the id left the alert set on a transition this module recorded at or after `sinceMs` (the newest), else null. */
export function panelSlotTempFellAt(id: string, sinceMs: number): number | null {
  let best: number | null = null;
  for (const r of records) if (r.id === id && r.atMs >= sinceMs && (best == null || r.atMs > best)) best = r.atMs;
  return best;
}

/** The monitor's boot orphan hold: a temp-slot id with no transition on record at or after the push is held. */
export function panelSlotTempOrphanHeld(id: string, pushedAtMs: number): boolean {
  return isPanelSlotTempId(id) && panelSlotTempFellAt(id, pushedAtMs) == null;
}

/** For a standing temp-slot alert whose notify record predates a transition of the same id: that transition's time (the
 *  record is an earlier episode's, and the one standing is pushed as new). Any other alert, or none: null. */
export function panelSlotTempEndedEpisodeAt(alert: Pick<Alert, 'id'>, rec: { ts: number } | undefined): number | null {
  return rec == null || !isPanelSlotTempId(alert.id) ? null : panelSlotTempFellAt(alert.id, rec.ts);
}

/** What the resolve push of a temp-slot id says, from the newest transition of that id at or after `sinceMs`: the word
 *  in place of "Resolved", the title and the body. Built at send time, so its clock times read against `nowMs`. */
export function panelSlotTempNotice(id: string, sinceMs: number, nowMs: number): { prefix: string; title: string; body: string } | null {
  let rec: SlotTempTransition | null = null;
  for (const r of records) if (r.id === id && r.atMs >= sinceMs && (rec == null || r.atMs > rec.atMs)) rec = r;
  if (rec == null) return null;
  const r = rec.last;
  const C = rec.label;
  const P = r.panelName;
  const absent = C.startsWith('the battery in ');
  const where = `${P}'s counted reading for slot ${r.slot}${absent ? '' : ` (${C})`}`;
  const at = whenText(rec.atMs, nowMs);
  const F = panelSlotTempF(r.c);
  const what = `That is the one battery temperature the panel reports for that slot, not ${possessive(C)} hottest cell.`;
  switch (rec.kind) {
    case 'up':
      return {
        prefix: 'Replaced',
        title: `Battery temperature alarm raised to ${rec.to} (panel slot reading)`,
        body: `At ${at} ${where} was ${F}°F (${r.c} °C): ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted readings in a row had reached the ${lineText(rec.to as Severity)} line, so this ${rec.from} alarm was replaced by the ${rec.to} one. ${what}`,
      };
    case 'down':
      return {
        prefix: 'Replaced',
        title: `Battery temperature alarm lowered to ${rec.to} (panel slot reading)`,
        body: `At ${at} ${where} was ${F}°F (${r.c} °C), under the ${lineText(rec.from)} line, so this ${rec.from} alarm was replaced by the ${rec.to} one. ${what}`,
      };
    case 'cleared':
      return {
        prefix: 'Resolved',
        title: 'Battery temperature under the line (panel slot reading)',
        body: `At ${at} ${where} was ${F}°F (${r.c} °C), under the ${lineText('info')} line, so the alarm on the panel's reading ended; it had reached ${panelSlotTempF(rec.peak.c)}°F (${rec.peak.c} °C) at ${whenText(rec.peak.atMs, nowMs)}. ${what}`,
      };
    case 'own-cells':
      return {
        prefix: 'Ended',
        title: `Battery temperature read from ${possessive(C)} own cells again`,
        body: `At ${at} ${C} was reporting its own cell temperatures again (telemetry of its own at ${whenText(rec.ownAtMs ?? rec.atMs, nowMs)}), so this alarm on ${P}'s slot reading ended, and the add-on went back to judging ${possessive(C)} temperature from its own cells. This notice does not say the battery cooled: ${P}'s last counted reading for slot ${r.slot}, at ${whenText(r.atMs, nowMs)}, was ${F}°F (${r.c} °C).`,
      };
    case 'unlisted':
      return {
        prefix: 'Ended',
        title: 'Battery temperature no longer read (panel slot reading)',
        body: `At ${at} ${P}'s last ${PANEL_SLOT_TEMP_CONFIRM_READINGS} counted reports listed ${C} in no connected slot, and no other panel's report listed it, so this alarm on the panel's slot reading ended. Its last counted reading, at ${whenText(r.atMs, nowMs)}, was ${F}°F (${r.c} °C); whether ${C} has cooled is not known here.`,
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
function parsePeak(v: unknown): { c: number; atMs: number } | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  return isNum(o.c) && isNum(o.atMs) ? { c: o.c, atMs: o.atMs } : null;
}
/** One episode as the file holds it, or null when any field is missing or of the wrong type. PURE. */
export function parseSlotTempEpisode(v: unknown): SlotTempEpisode | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const last = parseReading(o.last);
  const peak = parsePeak(o.peak);
  if (typeof o.coreSn !== 'string' || o.coreSn === '' || !isSev(o.level) || typeof o.idSuffix !== 'string' || typeof o.label !== 'string') return null;
  if (!(o.coreNum === null || isNum(o.coreNum)) || !isNum(o.raisedAtMs) || !isNum(o.levelSinceMs) || last == null || peak == null) return null;
  if (!isNum(o.streakWarn) || !isNum(o.streakCrit) || !isNum(o.lastBodyAtMs) || !isNum(o.unlisted)) return null;
  return {
    coreSn: o.coreSn, level: o.level, idSuffix: o.idSuffix, label: o.label, coreNum: o.coreNum as number | null,
    raisedAtMs: o.raisedAtMs, levelSinceMs: o.levelSinceMs, peak, last,
    streakWarn: o.streakWarn, streakCrit: o.streakCrit, lastBodyAtMs: o.lastBodyAtMs, unlisted: o.unlisted,
  };
}
function parseRecord(v: unknown): SlotTempTransition | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const last = parseReading(o.last);
  const peak = parsePeak(o.peak);
  const kinds: readonly string[] = ['up', 'down', 'cleared', 'own-cells', 'unlisted'];
  if (typeof o.id !== 'string' || !isPanelSlotTempId(o.id) || !isNum(o.atMs) || typeof o.kind !== 'string' || !kinds.includes(o.kind)) return null;
  if (!isSev(o.from) || !(o.to === null || isSev(o.to)) || typeof o.label !== 'string' || last == null || peak == null) return null;
  if (!(o.ownAtMs === null || isNum(o.ownAtMs))) return null;
  return { id: o.id, atMs: o.atMs, kind: o.kind as SlotTempTransitionKind, from: o.from, to: o.to as Severity | null, label: o.label, last, peak, ownAtMs: o.ownAtMs as number | null };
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
  if (st.shape === onDiskShape && nowMs - onDiskAtMs < PANEL_SLOT_TEMP_PERSIST_EVERY_MS) return;
  try {
    atomicWriteFileSync(path, st.json);
    onDiskJson = st.json;
    onDiskShape = st.shape;
    onDiskAtMs = nowMs;
  } catch {
    /* retried on the next evaluation */
  }
}
