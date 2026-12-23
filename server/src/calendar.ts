import type { DayForecast } from './analytics.js';
import type { DeviceSnapshot } from './snapshot.js';
import type { Shp2Projection } from './ecoflow/project.js';
import type { EvWindowPrediction } from './analytics.js';
import type { NwsAlert } from './nws.js';
import { findShp2 } from './shp2Membership.js';
import { siteYmd, addDaysYmd, zonedWallTimeMs, siteTimeZone } from './siteTime.js';

/**
 * RFC5545 iCalendar (.ics) feed for HA's `generic_ics_calendar`,
 * `local_calendar`, or any iOS/Google calendar subscription.
 *
 * Surfaces panel events as a feed users can pull into their normal
 * calendar app: SHP2 TOU charge windows, predicted EV charging
 * sessions, forecast SoC dips below reserve, active NWS storm
 * windows. Read-only — purely informational.
 *
 * Caching is intentionally HTTP-layer (Cache-Control: max-age) rather
 * than function-level. The function-level cache pattern would need to
 * be keyed on input shape to invalidate when the underlying forecast
 * / NWS / EV-prediction changed — but those sources already cache
 * internally, so a fresh build per request is cheap.
 */

/** RFC5545 line-folding (DTSTART, DTEND, DESCRIPTION lines must wrap at 75 chars). */
function fold(line: string): string {
  if (line.length <= 75) return line;
  const parts: string[] = [];
  let i = 0;
  while (i < line.length) {
    parts.push(line.slice(i, i + 73));
    i += 73;
  }
  return parts.join('\r\n ');
}

/** Escape per RFC5545 §3.3.11. */
function esc(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

function ical(dt: number): string {
  const d = new Date(dt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    d.getUTCFullYear().toString() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    'T' +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    'Z'
  );
}

interface CalEvent {
  uid: string;
  start: number;
  end: number;
  summary: string;
  description: string;
  category: string;
}

function emit(ev: CalEvent[]): string {
  const head = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Power//v0.8.0//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Power',
    'X-WR-CALDESC:Forecast events from Power',
  ];
  const tail = ['END:VCALENDAR'];
  const lines: string[] = [...head];
  const now = ical(Date.now());
  for (const e of ev) {
    lines.push('BEGIN:VEVENT');
    lines.push(fold(`UID:${e.uid}@ecoflow-panel`));
    lines.push(`DTSTAMP:${now}`);
    lines.push(`DTSTART:${ical(e.start)}`);
    lines.push(`DTEND:${ical(e.end)}`);
    lines.push(fold(`SUMMARY:${esc(e.summary)}`));
    lines.push(fold(`DESCRIPTION:${esc(e.description)}`));
    lines.push(`CATEGORIES:${esc(e.category)}`);
    lines.push('END:VEVENT');
  }
  return [...lines, ...tail].join('\r\n') + '\r\n';
}

export interface CalendarSources {
  devices: Record<string, DeviceSnapshot>;
  forecast: DayForecast | null;
  evWindow: EvWindowPrediction | null;
  nwsAlerts: NwsAlert[];
}

export function buildCalendarIcs(src: CalendarSources): string {
  const events: CalEvent[] = [];

  // SoC dip below reserve — single event at the projected dip time. v1.220.0 — none from a forecast still missing a basis (a home
  // Core's first reading, or the panel's solar): its low is projected without that solar, and the publishers withhold it too.
  if (src.forecast?.homeBasisPending !== true && src.forecast?.minProjectedSoc != null && src.forecast.minProjectedSocTs != null &&
      src.forecast.minProjectedSoc < src.forecast.reserveSoc) {
    const start = src.forecast.minProjectedSocTs;
    const end = start + 3600 * 1000;
    events.push({
      uid: `soc-dip-${start}`,
      start, end,
      summary: `⚠️ Battery dip ~${src.forecast.minProjectedSoc}% (reserve ${src.forecast.reserveSoc}%)`,
      description: `Day-ahead forecast projects the backup pool dipping below the reserve floor. Consider pre-charging or deferring high-draw loads.`,
      category: 'Battery',
    });
  }

  // SHP2 TOU charge windows.
  const shp2 = findShp2(src.devices); // v1.185.0 — the house panel's schedule
  if (shp2 && shp2.projection.strategy?.timeTask?.windows) {
    const tt = shp2.projection.strategy.timeTask;
    for (const w of tt.windows) {
      // Project the recurring window onto the next 3 days for visibility.
      // v1.191.0 (T15, CA18) — onto the SITE calendar (the panel's minutes are device-local, which
      // the setup guide asks to match the site zone), not the host's midnight.
      for (let day = 0; day < 3; day++) {
        const ymd = addDaysYmd(siteYmd(Date.now()), day);
        const start = zonedWallTimeMs(ymd, Math.floor(w.startMinute / 60), w.startMinute % 60, siteTimeZone());
        const end = zonedWallTimeMs(ymd, Math.floor(w.endMinute / 60), w.endMinute % 60, siteTimeZone());
        if (end <= Date.now()) continue;
        events.push({
          uid: `tou-${day}-${w.startMinute}`,
          start, end,
          summary: `🔋 SHP2 scheduled charge window`,
          description: `Configured TOU window: charge to ${tt.chargeCeilingSoc ?? '—'}% at up to ${tt.chargeWatts ?? '—'} W. Mode: ${tt.timeMode ?? '—'}.`,
          category: 'Schedule',
        });
      }
    }
  }

  // Predicted EV charging sessions.
  if (src.evWindow) {
    for (const u of src.evWindow.upcomingNext24h) {
      // v1.15.0 — the LIVE overlay entry (a session charging right now) is not a
      // prediction: its uid would churn on every regeneration and the wording
      // below would misdescribe it. The calendar shows mined patterns only.
      if (u.live) continue;
      const end = u.ts + u.durationHours * 3_600_000;
      events.push({
        uid: `ev-${u.ts}`,
        start: u.ts, end,
        summary: `🚗 Predicted EV charging (~${u.watts} W)`,
        description: `Pattern detected from circuit history: typical ${u.durationHours} h session at ${u.watts} W on this day-of-week and hour. Energy: ~${Math.round((u.watts * u.durationHours) / 1000)} kWh.`,
        category: 'EV',
      });
    }
  }

  // Active NWS storm windows — the EVENT span is onset→ends (fall back to
  // effective / expires only when the event fields are absent). `expires` alone
  // is the message-refresh deadline, not the storm's end, so a calendar block
  // built from it would be misleadingly short.
  for (const a of src.nwsAlerts) {
    const startIso = a.onset ?? a.effective;
    const endIso = a.ends ?? a.expires;
    if (!startIso || !endIso) continue;
    const start = Date.parse(startIso);
    const end = Date.parse(endIso);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= Date.now()) continue;
    events.push({
      uid: `nws-${a.id || a.event}`.replace(/[^a-zA-Z0-9-]/g, '_').slice(0, 96),
      start, end,
      summary: `🌩️ ${a.event}`,
      description: `${a.headline ?? ''} ${a.areaDesc ? '— ' + a.areaDesc : ''} (severity ${a.severity}, urgency ${a.urgency}). Pre-charge backup pool to 100% before onset.`,
      category: 'Weather',
    });
  }

  return emit(events);
}
