/**
 * v1.190.2 — what the Today figures say about where they came from.
 *
 * While a home Core is dark (no reading of its own) the server's energy bridge meters it at its
 * Smart Home Panel 2 source slot, and `/api/summary/today` counts the energy the bridge booked for
 * it — the figures Home Assistant's Energy counters add — in place of its absent samples
 * (`fleet.bridged`: server/src/aggregator.ts BridgedTotals). A figure with a panel-metered part says
 * so: "via panel". Solar booked on the bridge's inferred basis is a lower bound (net slot output plus
 * the stored-energy rise, short of the Cores' own draw) and says that too, a window that booked 0 Wh
 * on it included (v1.216.7 review). At night the bridge books no solar (the sun is down: physics, not
 * a reading), so a night-only bridged span leaves the Solar figure unmarked. Pure, so the server suite runs it (server/test/todayBridge.test.ts).
 */

import { fmtLocaleIn } from '../siteTime';
import { fmtWh } from '../format';

/** The bridge's share of the day, as the server sends it (aggregator.ts BridgedTotals). */
export interface TodayBridged {
  pvWh: number;
  acOutWh: number;
  acInWh: number;
  chargeWh: number;
  dischargeWh: number;
  pvInferredWh: number;
  windows: { night: number; measured: number; inferred: number; unbridgeable: number };
  cores: string[];
}

export interface TodayNotes {
  /** Solar produced: null, 'via panel', 'via panel · lower bound' or 'via panel · partly a lower bound'. */
  solar: string | null;
  /** AC output and Batteries (net): null or 'via panel'. */
  acOut: string | null;
  battery: string | null;
}

export function todayNotes(b: TodayBridged | undefined | null): TodayNotes {
  if (!b) return { solar: null, acOut: null, battery: null };
  const w = b.windows;
  const booked = w.night + w.measured + w.inferred > 0;
  const daylight = w.measured + w.inferred > 0;
  let solar: string | null = null;
  if (daylight) {
    // v1.216.7 review — by window, as the battery tile (todaySolarInferred): an inferred window that booked 0 Wh is a lower
    // bound too (the true Solar there may exceed it by up to the Cores' draw), so it is marked as one.
    const inferredSolar = todaySolarInferred(b);
    if (inferredSolar === 'all') solar = 'via panel · lower bound';
    else if (inferredSolar === 'part') solar = 'via panel · partly a lower bound';
    else solar = 'via panel';
  }
  return { solar, acOut: booked ? 'via panel' : null, battery: booked ? 'via panel' : null };
}

/** A net smaller than this prints as "0 Wh" (fmtWh rounds to the watt-hour): no direction. */
const NET_NONE_WH = 0.5;

/** The Batteries (net) sub-label on the Cores' own pack basis: the direction, and the panel note
 *  when there is one. v1.216.7 — a net that prints as 0 Wh reads "no net flow"; it read "charged". */
export function batterySub(netWh: number, note: string | null): string {
  const dir = Math.abs(netWh) < NET_NONE_WH ? 'no net flow' : netWh > 0 ? 'discharged' : 'charged';
  return note ? `${dir} · ${note}` : dir;
}

/**
 * v1.216.7 — the Today figures the battery, AC input and panel-load tiles read
 * (/api/summary/today `fleet`: server/src/aggregator.ts FleetEnergyTotals).
 */
export interface TodayFleet {
  pvWh: number;
  acOutWh: number;
  panelLoadWh: number;
  /** Positive = net out of the batteries. */
  batteryNetWh: number;
  batteryChargeWh?: number;
  batteryDischargeWh?: number;
  homeCoverage?: number;
  panelLoadCoverage?: number | null;
  bridged?: TodayBridged;
}

/**
 * v1.216.7 — what the battery figure is a measurement OF.
 *  - 'pack':  the Cores' own pack readings (energy into and out of the packs), no panel share.
 *  - 'ac':    every figure on the card is the energy bridge's: the AC exchange at the panel's battery
 *             slots, so battery net in = Solar + AC input − AC output exactly (energyBridge.ts:
 *             net = acOut − acIn − pv per window). Where Solar is measured, and at night, it includes the
 *             Cores' charging and inverter loss and their standby draw: on 2026-12-15 it read 37.94 kWh in
 *             while the pool rose about 25.4 kWh on the measured basis. Where Solar is inferred it
 *             includes them in part or not at all (todaySolarInferred).
 *  - 'mixed': both, summed (a Core reporting for part of the day, or beside a dark one).
 */
export type TodayBatteryBasis = 'pack' | 'ac' | 'mixed';

/** Two figures this close are the same booking (the server sums the same rows). */
const SAME_WH = 1;

export function todayBatteryBasis(f: TodayFleet): TodayBatteryBasis {
  const b = f.bridged;
  if (!b || todayNotes(b).battery == null) return 'pack';
  const same = (x: number | undefined, y: number): boolean => x != null && Math.abs(x - y) <= SAME_WH;
  const allBridged = same(f.batteryChargeWh, b.chargeWh) && same(f.batteryDischargeWh, b.dischargeWh)
    && same(f.pvWh, b.pvWh) && same(f.acOutWh, b.acOutWh);
  return allBridged ? 'ac' : 'mixed';
}

/** One Today tile's text. */
export interface TodayTile {
  label: string;
  value: string;
  sub?: string;
  /** The tile's tooltip. */
  title?: string;
  accent?: string;
}

const AC_FORMULA = 'Solar + AC input − AC output';

/**
 * v1.216.7 review — which of the day's bridged daylight windows are on the energy bridge's inferred
 * basis (energyBridge.ts: its 'inferred' windows, and the 'unchecked' ones it books the same way): 'none',
 * 'all' (no daylight window on the measured basis) or 'part' — the split todayNotes marks "lower
 * bound" / "partly a lower bound" (it calls this), so the battery tile and the Solar tile say it together.
 * Counted by window, not by the Solar booked (pvInferredWh): an inferred window whose envelope stayed flat
 * books 0 Wh (every morning until the true PV exceeds the Cores' draw, or a whole overcast day) while the
 * true Solar there may exceed it by up to the draw, so the measured-basis texts are false there as well.
 *
 * What the AC-side battery figure F = Solar + AC input − AC output then is. At each slot the energy
 * balance is true Solar + AC input = AC output + the stored-energy change S + the Cores' own draw D
 * (conversion loss and standby). Measured Solar (the checked field) and the night's 0 stand for true
 * Solar, so F = S + D: the figure includes the draw (the measured-basis text). Inferred Solar is the rise of the envelope
 * max(prev, Σ(AC output − AC input) + Δpct × capacity), i.e. the running maximum of Σ(true Solar − D):
 * never above true Solar, never below true Solar − D, and short of it by up to D (energyBridge.ts:
 * 0.83–0.90 of the measured PV, short by the Cores' own draw). F is short by the same amount, so
 * S ≤ F ≤ S + D, give or take a 1 % SoC step per Core per anchor and the error in the capacity the
 * percent is scaled by (Δpct × capWh: energyBridge.ts, "the capacity error"): where the envelope rises the window
 * books the stored-energy rise itself (windowSplit: net = −ΔS), where it is flat it books the AC side
 * and a later rise pays that back. Neither "measured" nor "includes the loss and standby" is then
 * true; the bounds are, whatever the mix of measured, inferred and night windows.
 */
export function todaySolarInferred(b: TodayBridged | undefined | null): 'none' | 'all' | 'part' {
  if (!b || !(b.windows.inferred > 0)) return 'none';
  return b.windows.measured > 0 ? 'part' : 'all';
}

/** The inferred bound's own error, both parts of it: the readings' 1 % quantization and the capacity figure the percent is
 *  scaled by (energyBridge.ts: "one SoC step of quantization at each end and the capacity error"). */
const SOC_STEPS = 'give or take the 1 % steps of the state-of-charge readings and the error in the packs\' capacity figure';

/**
 * v1.216.7 — the battery tile. The value is a magnitude and the direction is a word: the server's
 * sign (positive = out) went straight to the screen beside a direction word ("-37.94 kWh ·
 * charged"). On the AC basis the label names what was measured, energy into (or out of) the battery
 * units at the AC side, and the tooltip says the loss and standby sit between it and the packs.
 * v1.216.7 review — except where Solar is inferred (todaySolarInferred): the loss and standby are then
 * missing from Solar in part or in whole, so the tooltip gives the bounds the stored energy lies in,
 * and nothing on it is called measured. The measured-basis texts are as before.
 */
export function todayBatteryTile(f: TodayFleet | null | undefined): TodayTile {
  if (!f) return { label: 'Batteries (net)', value: fmtWh(null) };
  const net = f.batteryNetWh;
  const dir: 'in' | 'out' | 'none' = Math.abs(net) < NET_NONE_WH ? 'none' : net > 0 ? 'out' : 'in';
  const value = fmtWh(Math.abs(net));
  const accent = dir === 'out' ? 'text-bad' : dir === 'in' ? 'text-ok' : undefined;
  const basis = todayBatteryBasis(f);
  const note = todayNotes(f.bridged).battery;
  if (basis === 'pack') {
    return {
      label: 'Batteries (net)', value, accent, sub: batterySub(net, note),
      title: 'From the Cores\' own pack readings: energy into the packs and out of them, netted.',
    };
  }
  const inferred = todaySolarInferred(f.bridged);
  if (basis === 'ac') {
    if (inferred !== 'none') {
      // v1.216.7 review — Solar (partly) inferred: the figure is bounded by the stored-energy change, S ≤ F ≤ S + D
      // (todaySolarInferred), and none of it is called measured or said to include the loss and standby.
      const solarIs = `${inferred === 'part' ? 'Part of the Solar' : 'Solar'} is inferred from the slots' net AC output and state-of-charge rise, short by up to the Cores' own loss and standby draw`;
      const inferredSub = inferred === 'part' ? 'via panel · solar partly inferred' : 'via panel · solar inferred';
      if (dir === 'in') {
        return {
          label: 'Into batteries (AC, net)', value, accent, sub: inferredSub,
          title: `On the AC side at the panel's battery slots: ${AC_FORMULA}. ${solarIs}, so the packs stored at most this, and at least this less that loss and draw, ${SOC_STEPS}.`,
        };
      }
      if (dir === 'out') {
        return {
          label: 'Out of batteries (AC, net)', value, accent, sub: inferredSub,
          title: `On the AC side at the panel's battery slots: AC output − AC input − Solar. ${solarIs}, so the packs supplied at least this, and at most this plus that loss and draw, ${SOC_STEPS}.`,
        };
      }
      return {
        label: 'Batteries (AC, net)', value, accent, sub: 'no net flow · via panel',
        title: `On the AC side at the panel's battery slots: ${AC_FORMULA}. ${solarIs}, ${SOC_STEPS}.`,
      };
    }
    if (dir === 'in') {
      return {
        label: 'Into batteries (AC, net)', value, accent, sub: 'via panel · incl. loss and standby',
        title: `Measured on the AC side at the panel's battery slots: ${AC_FORMULA}. It includes the Cores' charging loss and standby draw, so less than this was stored in the packs.`,
      };
    }
    if (dir === 'out') {
      return {
        label: 'Out of batteries (AC, net)', value, accent, sub: 'via panel · packs supplied more',
        title: 'Measured on the AC side at the panel\'s battery slots: AC output − AC input − Solar. The Cores\' conversion loss and standby draw are not in it, so the packs supplied more than this.',
      };
    }
    return {
      label: 'Batteries (AC, net)', value, accent, sub: 'no net flow · via panel',
      title: `Measured on the AC side at the panel's battery slots: ${AC_FORMULA}.`,
    };
  }
  const mixedDir = dir === 'in' ? 'net in' : dir === 'out' ? 'net out' : 'no net flow';
  const mixedAcPart = inferred === 'none'
    ? 'which includes their charging loss and standby draw.'
    : `which includes at most their own loss and standby draw: ${inferred === 'part' ? 'part of their Solar' : 'their Solar'} is inferred from the slots' net AC output and state-of-charge rise, short by up to that loss and draw, ${SOC_STEPS}.`;
  return {
    label: 'Batteries (net)', value, accent, sub: `${mixedDir} · partly AC side, via panel`,
    title: `The reporting Cores' own pack readings, plus, for the Cores metered at the panel, the AC-side figure at their slots (${AC_FORMULA}), ${mixedAcPart}`,
  };
}

/**
 * v1.216.7 — the AC input tile: the energy the panel delivered into the battery slots it metered
 * (fleet.bridged.acInWh), the term that makes Solar + AC input − AC output equal the battery
 * figure on the AC basis. It was in the payload and not on the card, so a force-charge day showed
 * more energy into the batteries than the day's solar with nothing to account for it. null on the
 * pack basis: the payload carries no AC input for a Core on its own meters.
 */
export function todayAcInTile(f: TodayFleet | null | undefined): TodayTile | null {
  if (!f || !f.bridged) return null;
  const basis = todayBatteryBasis(f);
  if (basis === 'pack') return null;
  return {
    label: 'AC input',
    value: fmtWh(f.bridged.acInWh),
    sub: basis === 'ac' ? 'via panel' : 'via panel · panel-metered Cores only',
    title: 'AC energy into the Cores at their panel slots.',
  };
}

/** Both figures cover at least this share of the day before their difference is shown. */
const FULL_COVERAGE = 0.99;

/** The panel's load meter and its grid + slot meters do not close exactly (server/src/energyBridge.ts: on
 *  2026-10-15 the load read 47.95 kWh against grid 2.22 + slot out 45.60 = 47.82, 130 Wh or 0.27 % apart). A
 *  difference within this share of the load is that non-closure, not a supply other than the Cores. */
const LOAD_NON_CLOSURE_SHARE = 0.01;
/** v1.216.7 review — the same mismatch may be a fixed offset (the 130 Wh is ~5 W all day, e.g. the panel's own draw), so
 *  a floor of about twice it holds on a light day too. */
const LOAD_NON_CLOSURE_FLOOR_WH = 250;

/**
 * v1.216.7 — the Panel load note on the AC basis: how much of the load the Cores' AC output did
 * not cover. Both are the panel's own meters (the load, and the slots' outflow), so the difference
 * is the panel's other supply. undefined off the AC basis (a Core's own AC-output reading is not
 * the slot exchange), when either figure covers less than the day, or when what is left over is
 * within the meters' non-closure (LOAD_NON_CLOSURE_SHARE of the load): with the 0.5 Wh floor alone,
 * a day on the Cores alone could print the meters' mismatch as energy "not from the Cores".
 */
export function todayPanelLoadNote(f: TodayFleet | null | undefined): string | undefined {
  if (!f || todayBatteryBasis(f) !== 'ac') return undefined;
  if ((f.panelLoadCoverage ?? 0) < FULL_COVERAGE || (f.homeCoverage ?? 0) < FULL_COVERAGE) return undefined;
  const beyond = f.panelLoadWh - f.acOutWh;
  const minShown = Math.max(NET_NONE_WH, LOAD_NON_CLOSURE_FLOOR_WH, LOAD_NON_CLOSURE_SHARE * f.panelLoadWh);
  return beyond >= minShown ? `${fmtWh(beyond)} not from the Cores` : undefined;
}

/** v1.191.1 — the Today card's "since …": the payload's start (the site's midnight) in the zone the
 *  server computed it in (`siteTimeZone`), in the browser's own locale text ("since 12:00 AM"). It
 *  was the browser's zone, so a viewer elsewhere read "since 03:00 AM" over the site's day. null
 *  without a zone (an older server): no time rather than the browser's. */
export function sinceLabel(sinceMs: number | null | undefined, zone: string | null | undefined): string | null {
  const t = fmtLocaleIn(sinceMs, zone, { hour: '2-digit', minute: '2-digit' });
  return t == null ? null : `since ${t}`;
}
