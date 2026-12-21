/**
 * v1.217.0 — device maps for the panel-slot battery temperature alarm (panelSlotTemp.ts), as computeAlerts reads them.
 * Serials are placeholders. A panel body is told by its readings: the circuit vector moves with `seq`, and every body has one
 * unless a test removes the circuit readings. A Core's own cell readings (one voltage of each pack) move with `contentAt`.
 */
import type { DeviceSnapshot } from '../../src/snapshot.js';

export const P1 = 'PANEXXX00XXX0001';
export const P2 = 'PANEXXX00XXX0002';
export const C1 = 'COREXXX00XXX0001';
export const C2 = 'COREXXX00XXX0002';
export const C3 = 'COREXXX00XXX0003';
/** 13:00 at the site (America/Phoenix, UTC−7). */
export const T0 = Date.UTC(2026, 6, 15, 20, 0, 0);

/** `connected: false` is a slot the panel reports as not connected (isConnect 0); `connected: null`, a body without that key. */
export interface SlotSpec { slot: number; sn: string | null; temp?: number | null; connected?: boolean | null; hw?: boolean }
export interface PanelSpec {
  sn?: string;
  name?: string;
  online?: boolean;
  /** lastQuotaAtMs (default: bodyAt, else now). */
  quotaAt?: number;
  /** contentNewAtMs; null leaves it unset. */
  bodyAt?: number | null;
  staleSince?: number | null;
  slots: SlotSpec[];
  /** false: every circuit unreadable (no content witness). */
  circuits?: boolean;
  house?: boolean;
  seq?: number;
  now: number;
}

export function panel(o: PanelSpec): DeviceSnapshot {
  const sn = o.sn ?? P1;
  const bodyAt = o.bodyAt === null ? undefined : (o.bodyAt ?? o.now);
  return {
    sn,
    deviceName: o.name ?? (sn === P1 ? 'Smart Home Panel 2' : 'Garage Panel'),
    productName: 'Smart Home Panel 2',
    online: o.online ?? true,
    lastUpdated: o.now,
    lastQuotaAtMs: o.quotaAt ?? bodyAt ?? o.now,
    lastTelemetryAtMs: o.quotaAt ?? bodyAt ?? o.now,
    ...(bodyAt != null ? { contentNewAtMs: bodyAt } : {}),
    contentStaleSinceMs: o.staleSince ?? null,
    ...(o.house !== false && sn === P1 ? { housePanel: true } : {}),
    projection: {
      kind: 'shp2', area: null, backupBatPercent: 80, backupFullCapWh: 92160, backupRemainWh: 70000, backupChargeTimeMin: null,
      backupDischargeTimeMin: null, backupReserveSoc: 10, chargeWattPower: null, forceChargeCeilingSoc: null,
      stormWatchEnabled: null, epsMode: null, gridWatt: 0, gridConnected: true, sourceWatts: [],
      circuits: Array.from({ length: 12 }, (_, i) => ({ ch: i + 1, name: `Circuit ${i + 1}`, watts: o.circuits === false ? null : 100 + i + (o.seq ?? 0), setAmp: 20, linkCh: null, linkMark: false, loadPriority: null, loadIsEnable: null })),
      pairedCircuits: [],
      sources: o.slots.map((s) => ({
        slot: s.slot, sn: s.sn, batteryPercentage: 70, isConnected: s.connected === undefined || s.connected === true,
        ...(s.connected === false ? { disconnectReported: true } : {}), isAcOpen: true, fullCap: 30720,
        ratePower: 7200, emsBatTemp: s.temp ?? null, hwConnect: s.hw ?? true, errorCodeNum: 0, forceCharge: null,
      })),
    },
  } as unknown as DeviceSnapshot;
}

export interface CoreSpec {
  sn?: string;
  name?: string;
  product?: string;
  online?: boolean;
  /** Give it a DPU projection (packs with these hottest-cell temperatures; null = a pack with none). */
  packTemps?: Array<number | null>;
  telemetryAt?: number;
  /** contentChangedAtMs (default: telemetryAt), and the cell readings themselves: another time is other content. null leaves it unset. */
  contentAt?: number | null;
}

export function core(o: CoreSpec = {}): DeviceSnapshot {
  const sn = o.sn ?? C2;
  const contentAt = o.contentAt === undefined ? o.telemetryAt : o.contentAt;
  const packs = (o.packTemps ?? []).map((t, i) => ({
    num: i + 1, soc: 70, soh: 100, actSoh: 100, inputWatts: 0, outputWatts: 0, temp: t, cycles: 10, remainTimeMin: null,
    packSn: null, designCapMah: null, fullCapMah: null, maxCellTemp: t, minCellTemp: t, maxMosTemp: null, hwBoardTemp: null,
    curResTemp: null, maxVolDiffMv: 5, maxCellVoltageMv: 3300, minCellVoltageMv: 3295,
    cellTemps: t == null ? [] : [t], cellVoltagesMv: [3295, 3300, (contentAt ?? 0) / 1000],
  }));
  return {
    sn,
    deviceName: o.name ?? 'Core 2',
    productName: o.product ?? 'DELTA Pro Ultra',
    online: o.online ?? false,
    lastUpdated: o.telemetryAt ?? 0,
    ...(o.telemetryAt != null ? { lastTelemetryAtMs: o.telemetryAt, lastQuotaAtMs: o.telemetryAt } : {}),
    ...(contentAt != null ? { contentChangedAtMs: contentAt } : {}),
    ...(o.packTemps != null ? {
      projection: {
        kind: 'dpu', soc: 70, packs,
        pvHighWatts: 0, pvLowWatts: 0, pvTotalWatts: 0, pvHighVolts: 0, pvHighAmps: 0, pvLowVolts: 0, pvLowAmps: 0,
        pvHighErrCode: 0, pvLowErrCode: 0, acInWatts: 0, acOutWatts: 0, totalInWatts: 0, totalOutWatts: 0,
        batVol: 53, batAmp: 0, mpptHvTemp: 35, mpptLvTemp: 35,
        splitPhase: { L11: null, L12: null, L14: null, L21: null, L22: null },
        sysErrCode: 0, emsParaVolMaxMv: 58_000, emsParaVolMinMv: 42_000, chgMaxSoc: 100, dsgMinSoc: 10,
      },
    } : {}),
  } as unknown as DeviceSnapshot;
}

export const byKey = (...devs: DeviceSnapshot[]): Record<string, DeviceSnapshot> =>
  Object.fromEntries(devs.map((d) => [d.sn, d]));
