export interface DpuPack {
  num: number;
  soc: number | null;
  soh: number | null;
  actSoh: number | null;
  inputWatts: number | null;
  outputWatts: number | null;
  /** v1.186.2 — the MQTT stream's fresh in/out (server snapshot.ts); display prefers it. */
  liveFlow?: { inputWatts: number | null; outputWatts: number | null; atMs: number };
  temp: number | null;
  cycles: number | null;
  remainTimeMin: number | null;
  packSn: string | null;
  designCapMah: number | null;
  fullCapMah: number | null;
  remainCapMah: number | null;
  accuChgMah: number | null;
  accuDsgMah: number | null;
  cellTemps: number[];
  mosTemps: number[];
  ptcTemps: number[];
  hwBoardTemp: number | null;
  curResTemp: number | null;
  minCellTemp: number | null;
  maxCellTemp: number | null;
  minMosTemp: number | null;
  maxMosTemp: number | null;
  cellVoltagesMv: number[];
  minCellVoltageMv: number | null;
  maxCellVoltageMv: number | null;
  maxVolDiffMv: number | null;
  balanceState: number | null;
  packVoltageMv: number | null;
  adBatVoltageMv: number | null;
  ocvMv: number | null;
}

export interface DpuProjection {
  kind: 'dpu';
  soc: number | null;
  packCount: number | null;
  packs: DpuPack[];
  pvHighWatts: number | null;
  pvLowWatts: number | null;
  pvTotalWatts: number | null;
  pvHighVolts: number | null;
  pvHighAmps: number | null;
  pvLowVolts: number | null;
  pvLowAmps: number | null;
  pvHighErrCode: number | null;
  pvLowErrCode: number | null;
  acInWatts: number | null;
  acOutWatts: number | null;
  acOutFreq: number | null;
  acOutVol: number | null;
  batVol: number | null;
  batAmp: number | null;
  totalInWatts: number | null;
  totalOutWatts: number | null;
  remainTimeMin: number | null;
  mpptHvTemp: number | null;
  mpptLvTemp: number | null;
  splitPhase: { L11: number | null; L12: number | null; L14: number | null; L21: number | null; L22: number | null };
  sysErrCode: number | null;
  emsParaVolMaxMv: number | null;
  emsParaVolMinMv: number | null;
  chgMaxSoc: number | null;
  dsgMinSoc: number | null;
}

export interface Shp2Circuit {
  ch: number;
  name: string;
  watts: number | null;
  setAmp: number | null;
  linkCh: number | null;
  linkMark: boolean;
  loadPriority: number | null;
  loadIsEnable: boolean | null;
}

export interface Shp2PairedCircuit {
  primaryCh: number;
  secondaryCh: number | null;
  name: string;
  watts: number | null;
  breakerAmps: number | null;
  loadPriority: number | null;
  loadIsEnable: boolean | null;
  isSplitPhase: boolean;
}

export interface Shp2EnergySource {
  slot: number;
  sn: string | null;
  batteryPercentage: number | null;
  isConnected: boolean;
  isAcOpen: boolean;
  fullCap: number | null;
  ratePower: number | null;
  emsBatTemp: number | null;
  hwConnect: boolean;
  errorCodeNum: number | null;
  /** v0.40.1 — observability only: SHP2 still counts this slot's battery, but its
   *  underlying DPU is itself cloud-offline (stale telemetry). Capacity unaffected. */
  dpuStale?: boolean;
  /** v1.188.1 — the server's verdict: the slot's Core is listed ONLINE but its own meter is frozen
   *  (content unchanged for 5 min). The Energy flow card reads it from this slot instead. */
  dpuFrozen?: boolean;
  /** v1.188.1 (review) — the server's verdict, from the energy bridge: Home Assistant's power
   *  sensors count this slot's Core at its OWN reading (a Core the cloud lists offline whose live
   *  stream still arrives included). Absent: no verdict was sent (the card keeps its own rule). */
  ownReading?: boolean;
  /** v1.188.1 (review) — this dark slot's PV (W) where the server reads the panel's PV field as
   *  measured (checked and trusted, the sun up), else null. */
  pvMeasuredW?: number | null;
}

export interface Shp2Projection {
  kind: 'shp2';
  area: string | null;
  backupBatPercent: number | null;
  backupFullCapWh: number | null;
  backupRemainWh: number | null;
  backupChargeTimeMin: number | null;
  backupDischargeTimeMin: number | null;
  backupReserveSoc: number | null;
  chargeWattPower: number | null;
  /** v0.34.0 — total whole-home grid power into the home at the SHP2 main
   *  (wattInfo.gridWatt). The authoritative grid-import figure; DPU `acInWatts`
   *  only captures grid that charges the DPUs, not grid serving home loads directly. */
  gridWatt: number | null;
  circuits: Shp2Circuit[];
  pairedCircuits: Shp2PairedCircuit[];
  sources: Shp2EnergySource[];
  sourceWatts: number[];
  strategy: Shp2Strategy;
}

export interface Shp2ChargeWindow {
  startMinute: number;
  endMinute: number;
}

export interface Shp2TimeTask {
  type: string | null;
  isEnabled: boolean;
  rangeEnabled: boolean;
  timeMode: string | null;
  chargeWatts: number | null;
  chargeCeilingSoc: number | null;
  chargeFloorSoc: number | null;
  windows: Shp2ChargeWindow[];
  slotMinutes: number;
}

export interface Shp2Strategy {
  loadShedEnabled: boolean;
  loadShedConfigured: boolean;
  midPriorityDischargeFloorSoc: number | null;
  backupMode: number | null;
  overloadMode: number | null;
  smartBackupMode: number | null;
  backupReserveSoc: number | null;
  backupReserveEnabled: boolean;
  solarBackupReserveSoc: number | null;
  timeTask: Shp2TimeTask | null;
}

export interface GenericProjection {
  kind: 'generic';
  soc: number | null;
  inWatts: number | null;
  outWatts: number | null;
  pvWatts: number | null;
  acInWatts: number | null;
  acOutWatts: number | null;
  remainTimeMin: number | null;
  temp: number | null;
}

export type Projection = DpuProjection | Shp2Projection | GenericProjection;

export interface DeviceSnapshot {
  sn: string;
  deviceName: string;
  productName: string;
  online: boolean;
  /** v1.185.0 — the pinned HOUSE panel (server resolveHousePanel); set on exactly one panel. */
  housePanel?: boolean;
  /** v1.185.0 — set on every panel while the pinned house panel is missing from the account. */
  housePanelMissing?: string;
  /** v1.185.0 — the panel's last known Core roster. */
  lastRoster?: string[];
  lastUpdated: number;
  lastError?: string;
  projection?: Projection;
  /** v1.176.0 — server clock: when telemetry CONTENT last landed (REST quota or MQTT delta).
   *  Not bumped by a /status online flip or a failed poll. */
  lastTelemetryAtMs?: number;
  /** v1.217.0 — mirrored from the server (snapshot.ts, sent since v1.142.0): server clock of the last REST quota
   *  write, the clock the server's readbackFresh verdict reads. For a panel it equals lastTelemetryAtMs. */
  lastQuotaAtMs?: number;
  /** v1.217.0 — mirrored from the server (snapshot.ts, sent since v1.143.0): server clock of the last change of
   *  `online`. Absent when the flag has not changed since the add-on started. */
  onlineChangedAtMs?: number;
  /** v1.175.0 — mirrored from the server (snapshot.ts): ms epoch since which a panel that is
   *  still answering has been replaying an identical payload (a cloud shadow), else null.
   *  Its figures are frozen while this is set; the server already zeroes its grid reading. */
  contentStaleSinceMs?: number | null;
  /** v1.225.0 — mirrored from the server (snapshot.ts): while the cloud goes back to readings of this panel it had served before,
   *  when the one on screen first arrived. Hours can lie between it and the start of the replay above. */
  shownBodySinceMs?: number;
  // v0.37.0 — the SHP2 device carries its own grid backstop + off_grid flag,
  // attached server-side by snapshotForClient(). GridBackstop is defined below.
  grid?: GridBackstop;
  off_grid?: boolean;
  /** v1.188.1 — set on every panel by the server (shp2ReadbackFresh): false while that panel's
   *  reading is not fresh. `grid.panelFresh` judges only the house panel. */
  readbackFresh?: boolean;
  /** v1.190.1 — set on every panel by the server (shp2Membership.ts backupTimerGate): which of the
   *  panel's two backup timers applies, the gate /api/ha-state publishes backup_charge_minutes and
   *  backup_discharge_minutes through. The card shows a timer only while its flag is true. */
  backupTimers?: { charge: boolean; discharge: boolean };
}

export type Severity = 'critical' | 'warning' | 'info';

export interface AlertFact {
  label: string;
  value: string;
}

export interface Alert {
  id: string;
  severity: Severity;
  category: 'Battery' | 'Solar' | 'Thermal' | 'SHP2' | 'Grid' | 'Connectivity';
  device: string;
  title: string;
  detail: string;
  source?: 'threshold' | 'learned';
  /**
   * v0.44.0 — explicit ISA priority/tier. When present, priorityOf() reads this
   * FIRST and skips the severity+source heuristic (keeps it in lockstep with the
   * server). Lets a real measured threshold crossing reach ISA Medium without
   * faking source='learned'.
   */
  priority?: 'critical' | 'high' | 'medium' | 'low';
  /**
   * When `false`, this alert is suppressed from chime/push/broadcast but still
   * shown on the Alerts page (e.g. a spare DPU's offline alarm, or a home core
   * that's actively balancing). `undefined`/`true` annunciate normally. Rendered
   * as a muted "silenced" badge — NOT a "spare" tag, since a balancing home core
   * also lands here.
   */
  annunciate?: boolean;
  /** v1.197.0 — set while a maintenance window holds this alert: when the window ends (epoch ms).
   *  Rendered as a "shelved — maintenance until HH:MM" badge instead of "silenced". */
  shelvedUntilMs?: number;
  /** Subject identity — Core (DPU) number, then pack number, when scoped to one. */
  coreNum?: number | null;
  packNum?: number | null;
  /** Structured statistical breakdown — populated for learned alerts. */
  facts?: AlertFact[];
}

/** v1.230.0 — a critical alarm that stands, and whether anybody has acknowledged it (server criticalAck.ts). */
export interface CriticalView {
  key: string;
  title: string;
  device: string;
  detail: string;
  /** A fault in the equipment: repeated until acknowledged. */
  equipment: boolean;
  sinceMs: number;
  ackMs: number | null;
}

/** v1.197.0 — a Core's maintenance window in force (the snapshot's `maintenance`, server maintenanceWindow.ts). */
export interface MaintenanceWindowView {
  sn: string;
  label: string;
  coreNum: number | null;
  startedAtMs: number;
  untilMs: number;
  remainingMs: number;
  heldCount: number;
  heldCritical: number;
  source: 'web' | 'api' | 'ha';
  note: string | null;
}

/**
 * One row of the Cleared view, as `GET /api/alerts/history` serves it: the fields the table
 * renders, flat, and nothing else of the alert. Mirrors the server's ClearedHistoryRow
 * (server/src/clearedHistory.ts); server/test/clearedHistoryWeb.test.ts holds the two together
 * through CLEARED_ROW_FIELDS in pages/clearedHistoryModel.ts.
 */
export interface ClearedHistoryRow {
  id: string;
  title: string;
  detail: string;
  severity: Severity;
  priority?: Alert['priority'];
  source?: Alert['source'];
  category: Alert['category'];
  device: string;
  coreNum?: number | null;
  packNum?: number | null;
  raisedAt: number;
  clearedAt: number;
  durationMs: number;
  closedAs?: { title: string; severity: Severity };
  peakAs?: { title: string; detail: string; atMs: number };
  pushed?: boolean;
}

/** `GET /api/alerts/history`: a window of the ledger, newest first (see ClearedHistoryRow). */
export interface ClearedHistoryPage {
  cleared: ClearedHistoryRow[];
  /** Rows in the whole ledger, whatever the window. */
  total: number;
  /** Rows in `cleared`. */
  shown: number;
  /** The `days` window served; null for `since` and `all`. */
  windowDays: number | null;
  /** The window's lower bound (ms epoch, inclusive); null for `all`. */
  since: number | null;
}

// v0.36.0 — mirrors the server's GridBackstop (server/src/gridState.ts),
// surfaced on the fleet snapshot as `snapshot.grid`. The dashboard cards
// (EnergyFlow, Shp2Card) render a 3-state grid-supply indicator from it.
export interface GridBackstop {
  present: boolean;
  backstopping: boolean;
  importLive: boolean;
  declared: boolean;
  importWatts: number;
  homeGridWatts: number;
  reason: string;
  /** v1.179.0 — false: the panel's reading is not a fresh readback (the server zeroes its grid
   *  figures); null: no panel. Optional for payloads from older servers. */
  panelFresh?: boolean | null;
  /** v1.184.0 — the veto rests on a panel reading that is not being refreshed; clearable. */
  vetoClearable?: boolean;
  /** v1.217.0 — mirrored from the server (gridState.ts, sent since v1.179.0): `present` is false only because
   *  nothing reports the grid present or absent, not because anything reports it absent. */
  presenceUnknown?: boolean;
  /** v1.217.0 — mirrored from the server (gridState.ts, sent since v0.89.0): the grid status of every FRESH panel
   *  reading (gridSta): false = a fresh reading not Grid OK, true = Grid OK, null = no fresh reading of it. */
  shp2GridConnected?: boolean | null;
  /** v1.217.0 — display only (index.ts snapshotForClient, gridState.ts liveGridEntityAbsent): a usable grid-presence
   *  entity reports the grid absent. Absent from an older server. */
  entityAbsent?: boolean;
}

export interface FleetSnapshot {
  generatedAt: number;
  devices: Record<string, DeviceSnapshot>;
  alerts?: Alert[];
  grid?: GridBackstop;
  off_grid?: boolean;
  /** v1.185.0 — which panel is the house panel, and whether one must be pinned. */
  housePanel?: { sn: string | null; state?: 'pinned' | 'missing' | 'ambiguous' | 'none'; ambiguous: boolean; missing?: string | null; panels: Array<{ sn: string; name: string }> };
  /** v1.197.0 — the Cores a maintenance window holds now. */
  maintenance?: MaintenanceWindowView[];
  /** v1.230.0 — the critical alarms that stand, the ones nobody has acknowledged first. */
  criticals?: CriticalView[];
}

export interface ForecastHour {
  ts: number;
  forecastPvW: number;
  forecastLoadW: number;
  cloudCoverPct: number | null;
  ghiWm2: number | null;
  projectedSocPct: number | null;
  modelled: boolean;
  /** Predicted EV-charging load folded into forecastLoadW for this hour (absent when none). */
  predictedEvLoadW?: number;
}

export interface HourResponse {
  hour: number;
  coeff: number | null;
  r2: number;
  samples: number;
  observedMaxPvW: number;
  /** v1.20.0 (F21) — slot mean daylight GHI; feeds the peak-coefficient brightness gate. */
  meanGhiWm2?: number;
}

export interface SolarResponseModel {
  hourly: HourResponse[];
  peakCoeff: number;
  /** v1.20.0 (F21) — the brightness floor (W/m²) the backend peak gate used;
   *  mirrors gate on this instead of hardcoding 300. Optional: absent on
   *  payloads from a pre-v1.20 backend. */
  peakGateMinGhiWm2?: number;
  pairCount: number;
  historyDays: number;
}

export interface DeviceSolarModel {
  sn: string;
  device: string;
  model: SolarResponseModel;
  hv: SolarResponseModel;
  lv: SolarResponseModel;
}

export interface SoilingEstimate {
  dropPct: number;
  baselineCoeff: number;
  recentCoeff: number;
  cleanDays: number;
}

export interface DayForecast {
  generatedAt: number;
  hasWeather: boolean;
  historyDays: number;
  reserveSoc: number;
  hours: ForecastHour[];
  forecastPvWhNext24: number;
  typicalPvWhPerDay: number;
  minProjectedSoc: number | null;
  minProjectedSocTs: number | null;
  solarModel: SolarResponseModel;
  deviceModels: DeviceSolarModel[];
  soiling: SoilingEstimate | null;
  // v0.75.0 — home-core coverage basis for this forecast. When a wired home Core
  // is cloud-offline the PV / projected-low-SoC is computed from a degraded basis;
  // the card shows a calm "Forecast basis: N of M home Cores reporting" caveat when
  // homeDpusCoveragePartial is true. Optional for back-compat with older servers.
  homeDpusConnected?: number;
  homeDpusReporting?: number;
  homeDpusCoveragePartial?: boolean;
  /** v0.78.0 — the RESTORED display basis: each connected home Core's own recorded PV, offline ones
   *  included. v1.195.0 — read by the cards (cardText.forecastView). */
  forecastPvWhNext24Display?: number;
  typicalPvWhPerDayDisplay?: number;
  /** v1.178.0 — no PV history to project from: the PV figures are a model-less 0, not a forecast. */
  pvForecastUnavailable?: boolean;
  /** v1.195.0 — the restored basis per hour (with the restored model's own flag for the hour), its
   *  projected low, and how many offline Cores it restored from their recorded PV (an offline Core
   *  with none is not counted). Display only: the runway alarm and every alert read the fields above.
   *  Absent from an older server (the cards then show the alarm basis, as before). */
  hoursDisplay?: Array<{ ts: number; forecastPvW: number; projectedSocPct: number | null; modelled: boolean }>;
  minProjectedSocDisplay?: number | null;
  minProjectedSocTsDisplay?: number | null;
  restoredCoreCount?: number;
  /** v1.187.10 — built while a home Core listed online had sent no first reading yet (the boot race).
   *  v1.195.0 — read by the cards (cardText.forecastView `pending`): the restored badge does not call
   *  such a Core offline. */
  homeBasisPending?: boolean;
  /** v1.191.1 — the site zone the server computed these hours in (siteTime.ts), stamped by GET
   *  /api/forecast; the cards label an hour in it, never the browser's zone. Absent from an older
   *  server: no hour shown. */
  siteTimeZone?: string;
  /** v1.186.5 — the Cores the alarm-basis solar model is fitted on (the panel-wired Cores the add-on has read
   *  since it started). Absent from an older server. */
  solarModelSns?: string[];
  /** v1.218.0 — the forecast cards' solar on the panel's own per-slot readings, sent by GET /api/forecast while no
   *  Core PV is in the forecast's window and no Core is counted (null otherwise; absent from an older server). Display
   *  only: the runway alarm, every alert and Home Assistant read the fields above (cardText.forecastView). v1.220.0 —
   *  null too while those fields count the panel's readings themselves (`alarmSolar.basis` 'panel'). */
  panelSolar?: PanelSolarDisplay | null;
  /** v1.220.0 — whose solar the fields above (and the runway alarm) count. Absent from an older server. */
  alarmSolar?: AlarmSolar;
}

/** v1.220.0 — whose solar the runway alarm, the alerts and Home Assistant's forecast sensors count (server analytics.ts
 *  AlarmSolar): the panel's own per-slot readings ('panel'), or the panel-wired Cores the add-on has read since it
 *  started ('cores'). Counts and days only. */
export interface AlarmSolar {
  basis: 'cores' | 'panel';
  /** Why the panel's readings are not counted for a Core the figures miss, and the same in words (a clause, no full
   *  stop). Null on 'panel', and where no slot needs them. */
  why: string | null;
  whyText: string | null;
  slotsConnected: number;
  /** Connected slots whose Core the add-on has read since it started; slots the panel basis counts. */
  slotsRead: number;
  slotsCounted: number;
  /** v1.220.0 — the slot numbers counted ([] on 'cores'); absent from an older server. */
  slots?: number[];
  /** On 'panel' with fewer slots counted than connected: why (a clause); else null. */
  leftOutText: string | null;
  /** The Cores' own series: no PV history at all; a home Core listed online with no reading yet. */
  coresPvUnavailable: boolean;
  coresPending: boolean;
  /** The panel basis counted (null otherwise): the site day it is as of, how many days before the forecast's own that
   *  is, and what is in it (types.ts PanelSolarDisplay). */
  asOfDay: string | null;
  basisDaysOld: number | null;
  panelDays: number | null;
  coreHours: number | null;
  partialFit: boolean | null;
}

/** v1.218.0 — GET /api/forecast `panelSolar` (server analytics.ts PanelSolarDisplay). Slot numbers only. */
export interface PanelSolarDisplay {
  /** The forecast (generatedAt) it was walked on: shown only beside that forecast. */
  forecastTs: number;
  basisBuiltAt: number;
  /** The site day the basis was built as of, and how many site days before the forecast's own day that is. */
  asOfDay: string;
  basisDaysOld: number;
  pvWhNext24: number;
  typicalPvWhPerDay: number;
  typicalPvCurveWhPerHour: number[];
  hours: Array<{ ts: number; forecastPvW: number; projectedSocPct: number | null; modelled: boolean }>;
  minProjectedSoc: number | null;
  minProjectedSocTs: number | null;
  pairCount: number;
  /** Site days with a daylight hour that resolved to the panel's reading. */
  panelDays: number;
  panelHours: number;
  /** Hours that took a slot's Core's own records. */
  coreHours: number;
  slotsConnected: number;
  slotsWithReadings: number;
  fit: { usedFullCoverageOnly: boolean; fullHours: number; unionHours: number };
}

export type DegradeStatus = 'projecting' | 'stable' | 'learning' | 'no-data';

export interface PackDegradation {
  /** v1.182.0 — a home pack (its Core is wired to the panel), not a bench spare. */
  home?: boolean;
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  status: DegradeStatus;
  currentSoh: number | null;
  currentCapacityKwh: number | null;
  designCapacityKwh: number | null;
  capacityFadeKwh: number | null;
  cycles: number | null;
  lifetimeThroughputKwh: number | null;
  fadePctPerYear: number | null;
  fadeUncertaintyPct: number | null;
  cyclesPerYear: number | null;
  fadePctPer100Cycles: number | null;
  r2: number | null;
  dataSpanDays: number;
  samples: number;
  yearsToEol: number | null;
  yearsToEolLow: number | null;
  yearsToEolHigh: number | null;
  eolDate: number | null;
  projectedCyclesAtEol: number | null;
  peerFadeRatio: number | null;
  peerOutlier: boolean;
  avgPackTempC: number | null;
  arrheniusFactor: number | null;
  fadePctPerYearAt25C: number | null;
  coolingBenefitYears: number | null;
  coulombicEffPct: number | null;
  summary: string;
}

// v0.9.77 — SoC-saturation curtailment report from /api/curtailment.
export interface OpportunisticLoad {
  id: string;
  name: string;
  estimatedW: number;
  category: 'pool' | 'ev' | 'water' | 'hvac' | 'other';
  description: string;
  fitsInSurplus: boolean;
  haServiceHint: string | null;
}
export interface CurtailmentHour {
  hour: number;
  surplusW: number;
  curtailedKwh: number;
  socAvg: number;
  pvActualW: number;
  pvExpectedW: number;
  loadW: number;
  weatherVerified: boolean;
}
export interface CurtailmentReport {
  generatedAt: number;
  active: boolean;
  currentSurplusW: number;
  current: {
    socAvg: number;
    pvActualW: number;
    pvExpectedW: number | null;
    loadW: number;
    ghiWm2: number | null;
    bayesianSamples: number;
    chargeCeilingPct: number | null;
    saturationThresholdPct: number;
  };
  inactiveReason:
    | null
    | 'soc-too-low'
    | 'pv-too-low'
    | 'no-daylight'
    | 'no-model'
    | 'small-gap'
    | 'pv-exceeds-load'
    | 'no-shp2'
    | 'no-home-dpus';
  todayKwh: number;
  todayHours: CurtailmentHour[];
  recent7dKwh: number;
  recent7dHoursCount: number;
  hourlyHistogram: Array<{ hour: number; avgSurplusW: number; samples: number }>;
  opportunisticLoads: OpportunisticLoad[];
}

export interface RunwayProjection {
  generatedAt: number;
  backupRemainingKwh: number | null;
  backupReserveKwh: number | null;
  backupFullKwh: number | null;
  recentLoadWatts: number;
  hoursToReserve: number | null;
  hoursToEmpty: number | null;
  reserveAtMs: number | null;
  emptyAtMs: number | null;
  forecastPvUsedKwh: number;
  loadHorizonKwh: number;
  horizonHours: number;
  unavailable: string | null;
  /** v0.15.21 (web surfaced v0.46.0) — true when the forecast load curve was
   *  implausibly empty and the whole horizon fell back to a flat observed-load
   *  estimate (post-restart worker race). Lower-fidelity than a healthy projection. */
  loadModelDegraded?: boolean;
  /** v1.52.0 — true when the pool is ALREADY at/under the reserve floor. The
   *  crossing detector only arms while the state is ABOVE the floor, so on a
   *  below-floor pool `hoursToReserve` is the *next* crossing after a modelled
   *  solar recharge — a true number that reads as false without this flag.
   *  null = undeterminable (missing pool/reserve), never a fabricated false. */
  belowReserveFloor?: boolean | null;
  /** v1.52.0 — live grid context, so the card can qualify an ISLANDED
   *  projection instead of presenting it as unconditional fact. */
  grid?: { present?: boolean; backstopping?: boolean; importLive?: boolean } | null;
  /** v1.177.0 — the islanded pool's lowest point inside the horizon, and when. */
  troughKwh?: number | null;
  troughAtMs?: number | null;
  /** v1.177.0 — the pool at the end of the horizon. */
  endKwh?: number | null;
  /** v1.177.0 — what recentLoadWatts is (see server RunwayProjection). */
  recentLoadBasis?: 'hour-mean' | 'live' | 'single-sample' | 'carried' | null;
  /** v1.187.19 — the energy basis (see server RunwayProjection): the kWh figures are the
   *  panel's nameplate × capacityScale (the packs' measured full-charge capacity), and the
   *  hours drain load/η plus overheadW. */
  capacityScale?: number | null;
  capacityBasis?: 'measured' | 'held' | 'min-known' | 'nameplate' | null;
  overheadW?: number | null;
  /** v1.216.7 — η in the drain the trough is walked with (overheadW + load/η); null where that is not the drain. */
  drainEfficiency?: number | null;
  /** v1.220.0 — whose solar forecastPvUsedKwh counts. Absent from an older server. */
  alarmSolar?: AlarmSolar;
}

export interface RoundTripDay {
  date: string;
  chargedKwh: number;
  dischargedKwh: number;
  efficiencyPct: number | null;
}

export interface RoundTripEfficiency {
  generatedAt: number;
  windowDays: number;
  daysWithData: number;
  totalChargedKwh: number;
  totalDischargedKwh: number;
  efficiencyPct: number | null;
  perDay: RoundTripDay[];
}

export interface FleetDegradation {
  generatedAt: number;
  eolSoh: number;
  packs: PackDegradation[];
}

export interface CircuitDayTotal {
  date: string;
  dayStartMs: number;
  dayEndMs: number;
  isToday: boolean;
  kwh: number;
  peakW: number;
  peakAtMs: number | null;
  coverageMs: number;
}

export interface CircuitHistory {
  sn: string;
  ch: number;
  days: CircuitDayTotal[];
  summary: {
    daysWithData: number;
    totalKwh: number;
    avgKwh: number;
    peakDay: CircuitDayTotal | null;
    minDay: CircuitDayTotal | null;
  };
}

// v0.7.5 — advanced analytics surfaces
export interface SelfConsumption {
  generatedAt: number;
  windowDays: number;
  pvKwh: number;
  loadKwh: number;
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  gridImportKwh: number;   // DPU ac_in — grid that CHARGED the DPUs (a subset of total home grid)
  /** v0.34.0 — total whole-home grid import metered at the SHP2 main (grid_home_w). */
  gridToHomeKwh: number;
  /** v0.40.0 — the coverage-GATED whole-home grid term the KPIs use: the SHP2-main
   *  meter when grid_home_w covers the load window, gridImportKwh on a DPU-only
   *  install, and null when an SHP2 home's grid_home_w hasn't accumulated enough
   *  history yet (display it as "—", matching solarFractionOfLoadPct). This is the
   *  figure to SHOW for "grid import" — gridImportKwh (ac_in) reads ~0 whenever the
   *  grid serves home loads directly through the panel rather than charging DPUs. */
  gridForKpiKwh: number | null;
  /** v0.40.0 — grid_home_w coverage as a fraction of panel_load coverage (0..1). */
  gridHomeCoverageFrac: number;
  pvToLoadKwh: number;
  pvToBatteryKwh: number;
  solarFractionOfLoadPct: number | null;
  directUseRatioPct: number | null;
  /** v1.216.7 — the server has sent these three since v0.69.0 (analytics.ts SelfConsumption); the
   *  web type dropped them, so the card printed the Cores-only figures (pvKwh, pvToBatteryKwh,
   *  batteryDischargeKwh, directUseRatioPct) as measured zeros while no Core reported.
   *  homeDpusConnected: the Cores the panel lists as connected sources. homeDpusReporting: those
   *  contributing their own telemetry now. homeDpusCoveragePartial: a panel is present and not
   *  every listed Core reports (or it lists none). Optional so a payload without them (the
   *  screenshot fixture, scripts/screenshots/fixture.mts) reads as full coverage, as before. */
  homeDpusConnected?: number;
  homeDpusReporting?: number;
  homeDpusCoveragePartial?: boolean;
}

export interface ThermalEventCounts {
  /** v1.182.0 — a home pack (its Core is wired to the panel), not a bench spare. */
  home?: boolean;
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  warmEvents: number;
  hotEvents: number;
  overheatEvents: number;
  warmHours: number;
  hotHours: number;
  overheatHours: number;
  dataSpanDays: number;
  hardLifeScore: number;
}

export interface FleetThermalEvents {
  generatedAt: number;
  packs: ThermalEventCounts[];
}

export interface MpptString {
  sn: string;
  device: string;
  coreNum: number | null;
  string: 'HV' | 'LV';
  recentEffPct: number | null;
  baselineEffPct: number | null;
  driftPctPts: number | null;
  samples: number;
  spanDays: number;
}

export type StandbyBlockedReason =
  | 'no-ac-out-history'
  | 'ac-output-stage-idle'
  | 'insufficient-idle-samples';

export interface InverterStandby {
  sn: string;
  device: string;
  coreNum: number | null;
  idleWatts: number | null;
  baselineIdleWatts: number | null;
  trendWattsPerWeek: number | null;
  samples: number;
  /** v1.131.1 — null when a figure is published; otherwise why there is none. */
  blockedReason: StandbyBlockedReason | null;
}

export interface EquipmentHealth {
  generatedAt: number;
  mpptStrings: MpptString[];
  inverterStandby: InverterStandby[];
}

export interface ShadeHour {
  hour: number;
  observedW: number;
  expectedW: number;
  shortfallPct: number;
  clearDays: number;
}

export interface ShadeReport {
  generatedAt: number;
  hours: ShadeHour[];
  estTotalKwhPerYear: number;
}

export interface SoilingPerDevice {
  sn: string;
  device: string;
  coreNum: number | null;
  dropPct: number | null;
  cleanDays: number;
  recentCoeff: number | null;
  baselineCoeff: number | null;
}

export interface SoilingDecomposition {
  generatedAt: number;
  perDevice: SoilingPerDevice[];
  perHour: Array<{ hour: number; dropPct: number; samples: number }>;
}

export interface DeviceProductionRatio {
  sn: string;
  device: string;
  coreNum: number | null;
  recentMedianW: number | null;
  fleetMedianW: number | null;
  ratio: number | null;
  modifiedZ: number | null;
  outlier: boolean;
  samples: number;
}

export interface StringMismatchReport {
  generatedAt: number;
  devices: DeviceProductionRatio[];
}

export interface EvSessionPattern {
  sn: string;
  circuit: number;
  dayOfWeek: number;
  startHour: number;
  typicalDurationHours: number;
  typicalWatts: number;
  recurrences: number;
  energyKwh: number;
}

export interface EvWindowPrediction {
  generatedAt: number;
  sessionsObserved: number;
  patterns: EvSessionPattern[];
  upcomingNext24h: Array<{ ts: number; durationHours: number; watts: number; dayOfWeek: number }>;
}

export interface ChargeCurvePack {
  /** v1.182.0 — a home pack (its Core is wired to the panel), not a bench spare. */
  home?: boolean;
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  checkpoints: Array<{
    soc: number;
    baselineV: number | null;
    recentV: number | null;
    driftMv: number | null;
    baselineSamples: number;
    recentSamples: number;
  }>;
  meanDriftMv: number | null;
  status: 'baseline' | 'tracking' | 'no-data';
}

export interface ChargeCurveReport {
  generatedAt: number;
  packs: ChargeCurvePack[];
}

export interface InternalResistanceDevice {
  sn: string;
  device: string;
  coreNum: number | null;
  recentMilliohms: number | null;
  baselineMilliohms: number | null;
  trendMilliohmsPerMonth: number | null;
  /** v1.22.0 (F27) — OLS fit quality of the R trend, diagnostic; present even
   *  when the trend is gated null (low r² / span / plausibility ceiling). */
  trendR2: number | null;
  samples: number;
  status: 'tracking' | 'learning' | 'insufficient-cadence' | 'no-data';
}

export interface InternalResistanceReport {
  generatedAt: number;
  devices: InternalResistanceDevice[];
}

export interface ForecastSkillDay {
  date: string;
  predictedKwh: number;
  actualKwh: number;
  errorKwh: number;
  errorPct: number | null;
}

export interface ForecastSkillReport {
  generatedAt: number;
  days: ForecastSkillDay[];
  meanAbsErrorKwh: number | null;
  meanAbsErrorPct: number | null;
  biasFactor: number | null;
  windowDays: number;
}

export interface AmbientThermalPack {
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  ambientCoeff: number | null;
  loadCoeff: number | null;
  intercept: number | null;
  r2: number | null;
  samples: number;
  predictedPeak24hC: number | null;
  predictedPeakAtMs: number | null;
}

export interface AmbientThermalReport {
  generatedAt: number;
  packs: AmbientThermalPack[];
}

export interface ConfidenceSnapshot {
  generatedAt: number;
  degradationMedianR2: number | null;
  /** v1.20.0 (F21) — day-level replay r² of predicted vs actual daily PV kWh
   *  (replaces solarModelMedianR2, which was degenerate by construction in a
   *  low-variance climate — it read 0.02 for a model whose day-level skill
   *  is ~0.94). */
  forecastDayR2: number | null;
  thermalMedianR2: number | null;
  forecastSkillBiasFactor: number | null;
  forecastSkillMaePct: number | null;
}

export interface NwsAlert {
  id: string;
  event: string;
  severity: string;
  certainty: string;
  urgency: string;
  // NWS CAP times (ISO). onset=event begins, effective=message valid,
  // ends=event ends ("in effect until"), expires=message refresh deadline (short,
  // NOT the event end). Show onset→ends; expires is only a fallback. See nws.ts.
  onset: string | null;
  effective: string | null;
  ends: string | null;
  expires: string | null;
  headline: string | null;
  description: string | null;
  instruction: string | null;
  areaDesc: string | null;
}

export interface Incident {
  id: string;
  severity: Severity;
  scope: 'pack' | 'core' | 'category' | 'system';
  coreNum: number | null;
  packNum: number | null;
  category: string;
  title: string;
  device: string;
  alertCount: number;
  alertIds: string[];
  topAlertTitle: string;
  detail: string;
}

/**
 * GET /api/site — the site facts the cards read from the server (no second fetch, no browser-zone
 * guess). v1.191.0: zone and its source (lane A), currency (lane B), PV strings (lane C) and the
 * per-DPU bench-spare flag (lane D) are each filled by their lane; the server returns today's values.
 */
export interface Site {
  /** v1.191.0 (lane A) — the IANA zone the server computes every local date and hour in, and its source. */
  siteTimeZone: string;
  source: 'SITE_TIMEZONE' | 'TZ' | 'default';
  lat: number;
  lon: number;
  currency: string;
  pvStrings: { hv: { count: number; watts: number }; lv: { count: number; watts: number } };
  /** v1.191.0 (lane C) — where the coordinates come from (SITE_LOCATION_FROM_HA). */
  locationSource?: 'FORECAST_LAT/LON' | 'home-assistant';
  /** Whether `pvStrings` is PV_STRINGS or today's default layout. */
  pvStringsSource?: 'default' | 'PV_STRINGS';
  /** Each DPU's own strings (CA23: an override for its name or panel slot, else `pvStrings`). */
  pvStringsPerDpu?: Record<string, { hv: { count: number; watts: number }; lv: { count: number; watts: number } }>;
  /** The PV array the physics uses; `legacy` = no PV_* option set (the reference array). */
  pv?: { source: 'legacy' | 'configured'; nameplateW: number; tiltDeg: number; azimuthDeg: number };
  /** Solar assumptions (CA24): today's bands while `legacy`; otherwise hemisphere, solar noon and daylight from the site. */
  solar?: { legacy: boolean; hemisphere: 'north' | 'south'; solarNoonHour: number; daylightHours: [number, number] };
  /** Mains voltages (server hwSpec). */
  mainsV?: { line: number; split: number };
  perDpu: Record<string, { benchSpare: boolean }>;
}
