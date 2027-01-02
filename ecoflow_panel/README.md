# Power

Power plans time-of-use arbitrage, makes forecasts, analyses batteries and raises life-safety
alarms. It serves a grid-tied EcoFlow home, with or without the grid: a Smart Home Panel 2 and
Delta Pro Ultra Cores. Power runs more than 40 engines, listed in its
[engine index](https://github.com/tesseractAZ/power/blob/main/docs/reference/A-feature-inventory.md#a13-engine-index).

*Independent and open source, not affiliated with or endorsed by EcoFlow.*

- **Time-of-use charge planning.** Every 30 minutes Power simulates your battery hour by hour
  through the coming cheap window to the start of the next. It assumes the worst: P10 solar, P90
  load, EV charging. It sizes the grid charge to keep your reserve plus an outage cushion: by
  default 4 hours of your backup circuits' measured load × 1.25 and the Cores' standby. Each night
  is scored against your meters. APS R-EV is built in; `TARIFF_PLAN` describes others.
- **Writes only when you allow them.** By default Power only advises. With `NIGHT_CHARGE_MODE` set
  to supervised it makes at most one reserve raise per charge night, within 10–50%: announced,
  cancellable, read back and restored before on-peak. In that mode it can also run a force charge
  under `ARB_OBJECTIVE` cost or an outage line above 49%. With `ARB_COST_WINDOW`, Power can charge
  at midday in winter instead.
- **Forecasts.** Solar learned from your own array, home load with EV sessions, a P10–P90 band
  narrowed to its past errors, and the runway: how long your battery lasts if the grid fails.
- **Battery and PV health.** Fade and end of life per pack, efficiency, cell spread, defective
  packs, soiling, shade, clipping, warranty export.
- **Anomaly detection.** Temperatures and circuit loads against their typical for the hour, each
  pack against its siblings, each Core's solar against its peers.
- **Alarms.** Battery, cell, grid, host and telemetry alarms on screen and, once enabled, on your
  speakers and phone. A critical push sounds through Do Not Disturb. An equipment fault is repeated
  until it is over or you press **Acknowledge** in the red box. In quiet hours (22–06) nothing is
  spoken and only a Core out of the backup pool and Power's own notices are pushed, unless
  `CRITICAL_BREAKS_QUIET_HOURS` is on.
- **With a Core offline in the EcoFlow cloud** the panel's readings carry the charge-level, runway,
  backup-pool and temperature alarms and, once checked, the solar forecast. The checks inside that
  Core's packs wait.
- **Checked telemetry.** Replayed panel data is caught and not recorded; a silent device is
  reported.
- **Home Assistant.** A sidebar dashboard, a control-room console, a check of your Energy
  settings and, with MQTT discovery on, more than 100 entities, per-circuit sensors and the
  battery's charge split into grid and solar.

> [!WARNING]
> Power can warn you only while its host, your network, the EcoFlow cloud and your speakers all
> work. Set `HEARTBEAT_URL` to an outside monitoring service, which alerts you when Power stops
> checking in, and keep the host on an always-on circuit.

**Requirements.** EcoFlow IoT-Open developer keys: Power is cloud-only. Spoken alarms need
Music Assistant speakers and Piper; entities need an MQTT broker.

**Start here.** The **Documentation** tab covers setup, each alarm's meaning, every write Power can
make and troubleshooting. Enter your keys on the **Configuration** tab, then set what differs from
the reference home: location, tariff, solar, spares.

- [Setup for your home](https://github.com/tesseractAZ/power/blob/main/docs/guide/your-home.md)
- [Option reference](https://github.com/tesseractAZ/power/blob/main/docs/guide/options.md)
- [Entity reference](https://github.com/tesseractAZ/power/blob/main/docs/guide/entities.md)
- [Engineering reference](https://github.com/tesseractAZ/power/blob/main/docs/reference/README.md)
- [Security policy](https://github.com/tesseractAZ/power/blob/main/SECURITY.md)
- [Releases](https://github.com/tesseractAZ/power/releases) and
  [issues](https://github.com/tesseractAZ/power/issues)
