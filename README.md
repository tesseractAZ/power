# Power — time-of-use arbitrage planning, forecasting, battery analytics and life-safety alarms for grid-tied EcoFlow homes that run with or without the grid

**Power** is an open-source Home Assistant add-on (slug `ecoflow_panel`) for homes with an EcoFlow
Smart Home Panel 2 and Delta Pro Ultra Cores. The home is connected to the grid and can also run
without it. Power reads the EcoFlow devices through the EcoFlow cloud only. It is independent, not
made by EcoFlow.

- **It warns before the batteries run out:** on its dashboard, and on speakers and phones once you
  turn those on.
- **It plans grid charging for the cheapest hours** of a time-of-use tariff, and changes nothing on
  your devices unless you allow it.
- **It watches the equipment:** batteries, panel slots and solar strings, and whether it still hears
  from them at all.
- **Its alarms go on while Cores are offline in the EcoFlow cloud.** They then use what the panel
  reads of each Core. Only the checks inside a battery pack have to wait.
- **It shows its work** on a web dashboard, in Home Assistant and on a control-room console.

New here? Read the [operator guide](ecoflow_panel/DOCS.md), or go straight to
[Install](#install-on-home-assistant-aarch64-or-amd64). The next section explains how it works.

---

## How it works

- **Engines:** Power runs **more than 40 engines** in six groups: forecasting, battery and PV
  health, energy economics and time-of-use arbitrage, alarms and safety, learning and anomaly
  detection, and telemetry integrity. An engine is a model, estimator, planner, controller or
  detector. Each has a stated method, and something reads its output.
- **At the center** is the **battery-depletion life-safety alarm**.
- **The [engine index](docs/reference/A-feature-inventory.md#a13-engine-index)** lists every engine
  with its method, its place in the code and its status. An engine is live, opt-in, advisory-only,
  or able to write to devices behind a mode gate.

**The forecasts.** For each hour of the day, Power learns how much solar power the home's own array
gives for a forecast irradiance. This is a least-squares fit, with a recursive Bayesian version of
the same coefficient. The load forecast is a curve by hour of the day in which recent days count
more. EV charging sessions found in the history are added to it.

- **Solar and charge band:** The two forecasts give a low, a middle and a high case (P10, P50, P90)
  for solar and for the battery's state of charge. Once 14 days have been scored, the width of this
  band is compared with its real errors. It can become narrower, never wider. 21 equally likely
  paths then give the chance of holding the reserve and of reaching full.
- **Pack health:** A least-squares line (OLS) through each pack's loss of capacity projects its end
  of life. Before that, a detector sorts out the steps that a recalibration causes. Beside it run
  the internal-resistance trend, coulombic and round-trip efficiency, charge-curve drift and a count
  of thermal events.
- **Anomalies:** Pack, board and MPPT temperatures and the load of each panel circuit are compared
  with their own usual value for that hour. Packs and Cores are compared with their siblings. The
  score is a robust z-score (median/MAD).
- **For diagnosis only:** Four more models are published on the HTTP API, and nothing acts on them.
  They are a two-state Kalman filter for state of health (SoH), hierarchical Bayesian shrinkage of
  pack SoH, a Mahalanobis novelty score, and a logistic pack-risk model trained online.

**The night charge: forecast, plan, score.** Writing to the devices is opt-in and guarded.

- **How the night is planned**
  - Every 30 minutes a **night-charge planner** calculates the battery pool hour by hour, through
    the coming cheap window to the start of the next one, up to four days ahead.
  - It plans on the safe side: little solar (P10), high load (P90), and any predicted EV session at
    its P90 energy.
  - The cheap window comes from your time-of-use tariff. APS R-EV is built in; `TARIFF_PLAN`
    describes another.
  - It then works out, by bisection, how much to buy from the grid so that the pool keeps its
    reserve floor plus an outage cushion. By default the cushion covers a 4-hour outage: the panel's
    backup circuits at 1.25 × their measured 7-day mean load, plus the Cores' own standby.
  - With the `cost` objective it fills further, up to a ceiling that leaves room for solar or up to
    a set state of charge. It does not weigh prices.
- **Ledger and scoring:** Every new plan is published. Each evening's plan is kept in a ledger that
  is never pruned, and later scored against what was metered: PV, load, grid import and the energy
  delivered into the packs. Bounded calibrations learn from these scores. A readiness gate grades
  them, and it stays closed when in doubt.
- **Writes to the devices**
  - By default the night charge writes nothing to the devices.
  - With `NIGHT_CHARGE_MODE` set to `supervised`, the add-on raises the backup reserve once per
    charge night, to a value within 10–50%. It announces this beforehand, and you can cancel it.
  - It reads the value back, sends it again at most twice if it does not read back, and restores the
    reserve before on-peak.
  - A force charge, started just in time, can fill the pack further. It runs with the `cost`
    objective (`ARB_COST_MAX_SOC_PCT` above 50). With any objective it also runs on a night whose
    outage line is above 49%.
  - `auto` behaves exactly as `supervised`.
- **Winter mid-day charge:** With the `cost` objective and `ARB_COST_WINDOW`, a charge in winter's
  mid-day super-off-peak hours can take the night's place. While that option is unset, the charge is
  only sized and scored, never carried out.
- **Dispatch planners:** Two more planners, a greedy one and one with dynamic programming, publish
  recommendations on the HTTP API. These are never applied, whatever the objective.

**The alarms.** Power raises an alarm on the dashboard when the pool is projected to reach its
reserve floor. It does the same when a battery, cell, equipment or telemetry condition turns
critical.

- **Audible alarm:** Once `BROADCAST_ENABLED` is on, the alarm also sounds on the speakers you
  configure: a chime, then a spoken description in English and, if you like, in Spanish too. It goes
  out over Music Assistant and, if set up, a SIP phone that can announce. When playback fails, it is
  tried again.
- **The runway** is the forecast behind this alarm. It simulates the home without the grid: how many
  hours to the reserve, and to empty, if the grid failed now. It uses the packs' own measured
  full-charge capacity where one is known, and the nameplate capacity until then.
- **While a Core is offline** in the EcoFlow cloud, the depletion alarm goes on, because it uses the
  panel's readings. The checks inside a pack wait until that Core reports again.
- **A fault in the equipment** is repeated by day, on the speakers and the phone you have set up.
  Examples are an error code, a Core out of the backup pool, an overheating battery or a failing
  cell. It stops when the fault is over or somebody presses **Acknowledge** in the red box at the
  top of the page.

**The data.** Power reads EcoFlow's IoT-Open cloud in two ways: signed REST requests (HMAC-SHA256)
every 60 s, and live MQTT messages. It checks the data before it trusts it:

- An old panel answer that the cloud keeps repeating, and a frozen reading, stay out of the history.
- A silent device, or a message rate that has collapsed, is detected and reported.
- The old slot of a removed pack is hidden.

- **Storage and threads:** Every metric is stored as a time series in SQLite. Most engines that
  search this history run in a separate analytics worker, the runway simulator among them. The
  threshold alarms, the night charge (with its scorer and learners) and the telemetry-integrity
  detectors run on the main thread.
- **You see the results in four ways:**
  - a **web dashboard** (React + Tailwind CSS 4, also in the Home Assistant sidebar through Ingress);
  - a **control-room console** (TUI), in the browser and, once `SSH_ENABLED` is on, over SSH;
  - **Home Assistant entities**, once `MQTT_DISCOVERY_ENABLED` is on: more than 100 sensors, binary
    sensors and alarm-priority switches, plus a power and an energy sensor for every circuit of the
    Smart Home Panel 2. The energy counters feed the Energy Dashboard;
  - **Home Assistant notifications**, once you turn them on, with push to the companion app.

**How it is tested.** Every change goes through the test suite. Where a later change could switch
off a guard without anybody noticing, a mutation harness protects it: it breaks the code on purpose
and checks that a test notices. There are **186 harnesses** holding
**10504 anchor-asserted mutants**. CI checks the harness, mutant, test, reference and engine counts,
and the code anchor of every engine-index row, against the tree
([Quality & accuracy](#quality--accuracy)).

**The reference home** is a grid-tied home in Phoenix, AZ, on the APS R-EV time-of-use rate. It has
an EcoFlow **Smart Home Panel 2**, three **Delta Pro Ultra** Cores (battery and inverter), a
**42-panel / ~16.8 kW** solar array and an EV charger (EVSE).

- **Battery pool:** Each Core holds 5 packs. Together that is 15 × 6.144 kWh =
  **92.16 kWh nameplate**, the same pool the panel itself reports. The inverter units add no
  capacity.
- **Spares:** Two more Cores are not connected to the panel. They are monitored but are not part of
  the backup pool.
- **Your home:** The values of the reference home are built in. Another home sets its own tariff,
  solar array, devices, EV charging and plant limits as options. An option left unset keeps the
  built-in value. See [setting Power up for your home](docs/guide/your-home.md).
- **Clock:** The site clock follows Home Assistant's time zone unless `SITE_TIMEZONE` names another.
  It is America/Phoenix only when neither is set. `GET /api/site` reports the clock, coordinates,
  currency and PV array in use.

> 📖 **Documentation.** This README is the tour. There is more to read:
> - **The operator guide**, [`ecoflow_panel/DOCS.md`](ecoflow_panel/DOCS.md), is what Home Assistant
>   shows on the add-on's Documentation tab. It covers setup, what an alarm means and what to do,
>   what Power writes to your devices, options by goal, and troubleshooting.
> - **Two lists:** every option is in [`docs/guide/options.md`](docs/guide/options.md), and every
>   Home Assistant entity in [`docs/guide/entities.md`](docs/guide/entities.md).
> - **The manual** is the [engineering reference](docs/reference/README.md) (~20,200 lines in 24
>   reference files). It documents **every** feature and engine: what it does, its exact math, where
>   its data comes from, its endpoints, sensors and options, and how it handles special cases.
>
> 🖨️ **To read offline or print:** each
> [GitHub Release](https://github.com/tesseractAZ/power/releases) whose documentation build succeeds
> has all of it as one **`.docx`** and one **`.pdf`** file.
>
> - **What it holds:** this README, the operator guide with its setup, option and entity pages,
>   `SECURITY.md` and the whole engineering reference. Links between them work inside the document.
>   The frozen [`docs/history/`](docs/history/) is left out.
> - **Table of contents:** every level-1 and level-2 heading. The PDF shows page numbers. The
>   `.docx` has links, and Word adds the page numbers when it updates the field.
> - **To build it yourself:** run `python3 -I -B scripts/build-docs-docx.py`. It needs `pandoc`,
>   which CI installs from a pinned, sha256-checked upstream release. Then make the PDF with
>   `python3 -I -B scripts/build-docs-pdf.py <the .docx>`, which needs LibreOffice.

---

## Engines

An engine is a part of the program with a method of its own: a model, estimator, planner,
controller, detector or alarm evaluation. Something must read its output, such as an alarm, a plan,
a device write, a Home Assistant entity, an API field or a dashboard card.

- **What does not count:** gates and filters that only pass or block another engine's output,
  caching, and transport.
- **What counts once:** an algorithm, however many reports call it. A set of rules on top of another
  engine's output counts as part of that engine.
- **The [engine index](docs/reference/A-feature-inventory.md#a13-engine-index)** lists every engine
  with its method, status, thread and code anchor. CI fails when a row's file no longer declares the
  name it is anchored to. A mention in a comment or a string is not enough.

| Group | Engines | Examples |
|---|---|---|
| Forecasting | 8 | Per-hour least-squares irradiance→PV response with a recursive Bayesian posterior; recency-weighted load curves; a P10/P50/P90 solar and SoC band, narrowed (never widened) to its realized error, with 21 quantile paths for the reserve and full-charge probabilities; a forecast-skill hindcast with PV bias correction; EV-session mining and live-session detection; an ambient-coupled pack thermal forecast; a clear-sky physics ceiling (API) |
| Battery & PV health | 17 | OLS fade regression to end of life; a two-state Kalman SoH filter and hierarchical Bayesian shrinkage (API); self-validating coulombic efficiency; round-trip efficiency; charge-curve fingerprint; internal-resistance trend; thermal-event counting; soiling, shade, clipping and SoC-saturation curtailment; MPPT and standby-floor drift; LFP OCV→SoC (API); a pack-risk heuristic and an online-trained logistic regression (API) |
| Energy economics & arbitrage | 11 | The night-charge planner, its outcome scorer and its write-readiness gate; a reserve writer, a just-in-time force-charge controller and a Charge Now responder, each write-capable only behind options whose defaults never write; on-peak grid-to-battery and idle-pool detectors; energy-flow attribution with time-of-use cost accounting; greedy and dynamic-programming dispatch planners (API) |
| Alarms & safety | 12 | The islanded runway and projected-SoC simulator; the backup-pool SoC ladder; grid-backstop evidence fusion; threshold, cell-spread and defective-pack alarms; a tracker for a Core out of the panel's backup pool; runtime and cell-imbalance trend alarms; host health; a second panel's runway; a load-shed advisor (advisory) |
| Learning & anomaly detection | 7 | Hour-of-day self-baselines (median/MAD); peer fade-rate and pack peer outliers; string mismatch; Mahalanobis pack novelty (API); an alarm-flood auto-tuner for pushes; the night-ledger calibration learners |
| Telemetry integrity | 8 | A telemetry-blind detector with a remediate-first hold; a message-rate floor with a budgeted session self-heal; frozen cloud-payload and frozen-row detection; gap and outage detection; removed-pack detection; the dark-Core energy bridge; settings drift |

Most engines are **live**: computed by default and feeding an alarm, a plan, a dashboard card or
another engine.

- **Optional channels and advisory engines:** A few reach only a channel that is off by default
  (`BROADCAST_ENABLED`, `NOTIFY_CHANNEL`, `MQTT_DISCOVERY_ENABLED`). Those marked **(API)** or **(advisory)**
  are computed and published but never acted on by the add-on.
- **Writing to devices:** There are three write-capable engines. Each sits behind a mode gate, and
  none of them starts a write with the shipped defaults. A restore that undoes an earlier write of
  its own still runs.
- **How they are counted:** The counts follow the definition in the index. The number stated above
  also holds in the index's strict reading, which keeps only core engines and drops the
  advisory-only ones.

---

## Screenshots

The pictures show the add-on's own web UI with **made-up devices**. There are three DELTA Pro Ultra
Cores behind one Smart Home Panel 2, and an EV charger. Two accessory devices are there as well, one
of them offline. [`scripts/screenshots/`](scripts/screenshots/) provides them, with the clock fixed
at a June midday in the default site zone.

- **Nothing in them is real:** Serial numbers are placeholders, circuits have the panel's default
  names, and every figure is made up. No image shows a real installation.
- **To take them again:** run `npm --prefix web run build`, then
  `(cd server && node --import tsx ../scripts/screenshots/capture.mts)`. This takes all five.
- **No image is written** when the page asks for an endpoint the made-up fleet does not serve, or
  when its text holds a serial that is not a placeholder. The same goes for a device name ending in
  a hyphen and four digits, in the page's text or in an OCR read of the image.

| | |
|---|---|
| [**Dashboard**](docs/screenshots/dashboard.png) — outage runway, energy-flow sankey, the SHP2 and every DPU Core with per-pack state, 24 h forecast, and the clustered-incident digest | [**Solar**](docs/screenshots/solar.png) — per-Core PV, the learned GHI→PV response model, and weather-normalised soiling |
| [**Battery**](docs/screenshots/battery.png) — per-pack state-of-health, end-of-life projection, internal-resistance trend and cell-spread | [**Strategy**](docs/screenshots/strategy.png) — tonight's night-charge plan, EV-window prediction, load-shed order and the TOU charge schedule |
| [**Alerts**](docs/screenshots/alerts.png) — the alert board: what stands now, by priority, with the Core and pack it concerns and its outcome buttons. The Learned, Cleared and Alert Settings views are behind it | |

[![Dashboard](docs/screenshots/dashboard.png)](docs/screenshots/dashboard.png)

---

## What it does — at a glance

**Telemetry & history**
- **One picture from two sources:** EcoFlow's cloud MQTT messages, and a signed REST poll every 60
  seconds. The messages are reverse-engineered and merged per serial number (SN) across `cmdId`
  1/2/4/21/28. Together they give one snapshot of every DPU Core, the Smart Home Panel 2 (SHP2) and
  the EV charger (EVSE).
- **Cores that send nothing themselves** still have data: the panel reads each connected slot, and
  Power attributes that reading to the Core.
- **One or two Smart Home Panels:** The panel that is on the account at the first start becomes the
  house panel. A panel added later never takes over, and the role never moves by itself. The
  sensors, the alarms of the house pool and every night-charge write belong to the house panel. A
  second panel has alarms of its own: for its charge levels, reserve, runway, battery slots and
  circuits.
- **The cloud is not taken at its word:**
  - An answer (200 OK) that only repeats the last reading is detected and published as stale.
  - A frozen panel reading becomes `unknown` in Home Assistant instead of looking live.
  - A Core the cloud lists as offline is shown on the Alerts tab but not announced, unless the panel
    reads its slot as not connected.
  - Readings are recorded only while they are fresh. A Core that stays offline leaves a gap in its
    history, not its last reading repeated.
- **History:** Readings are kept in SQLite for `RECORDER_RETENTION_DAYS` (default 30 days, 7–3,650
  accepted). They are stored at adaptive intervals, and a value that has hardly changed is skipped.
  The night-charge ledger and the lifetime totals are never pruned.
- **Energy counters** that only go up feed Home Assistant's Energy Dashboard. Two more, which belong
  in no Energy setting, split the batteries' charge by source: from the grid and from solar.
- **A check of Home Assistant's Energy settings** names a Power entity that is in the wrong place or
  counted twice. It changes nothing.

**Forecasting**
- **Solar model:** For each hour of the day it learns how much PV power a given irradiance (GHI)
  yields. It is a least-squares fit (OLS) that leaves out hours that are too dark or have too few
  samples, plus a **recursive Bayesian** variant. The weather comes from Open-Meteo, with an opt-in
  ensemble of NWS cloud forecasts.
- **Day-ahead forecast** of solar (PV), load and **state of charge**, with a low and a high case (a
  **P10/P90 band**) that calibrates itself.
- **Multi-day forecast:** It looks 3 days ahead by default, and up to 7.
- **Forecast skill:** the daily kWh that were predicted are compared with the real ones (MAE, bias,
  r²).
- **A Core that has not been read since the add-on started** still counts: the forecast cards and
  the runway use the solar that the panel measures on its slot. These readings must pass checks,
  among them a 7-day energy balance.
- **Clear-sky ceiling (API):** the most PV the array could give under a clear sky, calculated from
  physics, and the share of it that was reached. Nothing compares it with the learned model
  automatically.

**Battery & PV health engines**
- **State of health (SoH)** of each pack: a least-squares line (OLS) through its loss of capacity.
  The API also has a Kalman-filter version.
- **End of life** is projected from that line. The line is fitted on the history of the configured
  retention, clamped to 120–365 days. The fade rate is capped at a plausible value, so that no false
  dates appear.
- **On the API only:** hierarchical-Bayesian shrinkage of pack SoH with 2σ outlier detection, and
  the state of charge (SoC) of LFP cells from their open-circuit voltage while a pack rests.
- **Pack risk**, on the HTTP API only: a heuristic score, and an advisory v2 that adds a logistic
  regression trained online and a Mahalanobis novelty track.
- **More checks of the packs:** internal-resistance trend, round-trip and coulombic efficiency,
  charge-curve fingerprint, a thermal forecast that follows the ambient temperature, and a counter
  of thermal events.
- **Checks of the solar side:** string mismatch, and PV soiling for each Core, corrected for the
  weather.
- **A pack confirmed as defective** stays marked, by its serial and not by its slot. The evidence
  for a **warranty** claim can be exported.
- The per-pack engines read the Core's own telemetry: while a Core is offline in the
  EcoFlow cloud, nothing new is learned about its packs.

**Energy economics & time-of-use arbitrage**

The night charge turns the forecasts into a plan that is sized, guarded and scored. Every 30
minutes:

1. **It plans for a bad day.**
   - **Solar (P10)** comes from the calibrated probability band. In a write mode that band may be
     refused, or may leave out a connected Core. Then a band fitted on the panel's own solar reading
     of each slot is used, once its checks pass.
   - **Load (P90)** is the day-ahead load curve times a factor learned from the ledger.
   - **Past 24 hours** both are widened by the band's real daily error × √(days ahead).
   - **A predicted EV session** counts with its P90 energy.
2. **It simulates the pool hour by hour** on its DC bus: pack + PV − load ÷ discharge efficiency −
   the Cores' standby. A surplus is stored at the charge efficiency, and the pool stays between
   empty and full.
   - **How far:** from now, through the coming cheap window, to the start of the next one, up to
     four days ahead. The hours after the window closes, and a weekend or holiday gap, are therefore
     planned as one stretch.
   - **Charging limits:** In each hour the charge is capped by the Cores' charge rate and, where a
     grid-input limit is set, by that limit less the house load. So an EV that charges overnight
     lowers the promised charge instead of being ignored.
3. **It solves how much to buy.** Each solve is a bisection of 48 steps that simulates the pool
   again every time. A plan runs up to three of them:
   - **the resilience lift**, measured at the lowest point of the pool;
   - **the cost target**, measured at the close of the window;
   - **the reserve setpoint:** the level at the close of the window from which the lowest point
     still holds the line.

   The plan names what limited it: the requirement, charge power, EV contention, pool headroom or
   the over-buy ceiling. It also flags any shortfall against the cushion.
4. **It shows two figures:** the worst-case amount the plan is sized on, and the energy the night is
   expected to draw (the median case).
5. **Without enough data it holds back.**
   - **Solar counts only on good grounds:** not on a forecast from climatology alone, not with fewer
     than 4 scored calibration days, and not with band coverage under 78%. With 4 to 13 days the
     plan uses a widened band.
   - **A night on which no solar counts** has no plan in `advisory` mode. In a write mode, with a
     fresh reading of the panel, it is sized on the outage cushion alone. With the `cost` objective,
     before a gap of more than a day, it also fills toward `ARB_COST_MAX_SOC_PCT`.
   - **Missing data:** With no forecast at all there is no plan. A start-up data gap defers the
     evening decision instead of cancelling it.
6. **It scores every night** once the window, the hours after it and the on-peak it governed have
   been metered. The ledger feeds the calibrations and the readiness gate.

In detail:

- **Energy accounting:** how much of the solar is used at home (solar fraction, PV to load and to
  battery), carbon, cost by time-of-use tariff, and solar lost to clipping or curtailment.
- **One set of prices** serves the cost engine and the dispatch planner: a price you set yourself,
  else a **confirmed** seasonal table of the utility, else a flat default. A table nobody has
  confirmed is refused. The prices in use are published with the figures.
- **Tariffs:** `TARIFF_PLAN` picks a flat, two-tier or custom tariff (periods, rates, seasons,
  holidays, currency). The default is the built-in **APS R-EV** preset, which follows the bill. It
  has on-peak 16:00–19:00 and overnight 23:00–05:00 Mon–Fri all year, super-off-peak 10:00–15:00 in
  winter, and off-peak otherwise.
  - **Seasons** follow **billing cycles**: usage months April–September are summer, October–March
    winter. The schedule's **off-peak holidays** are off-peak all day.
  - **Rates** come from your bill. You enter them, and they stay empty until you confirm them.
  - **A tariff that cannot be read** is never replaced by the preset. Every rate then reads unknown,
    the cost figures fall back to the flat rate, the planner holds, and a repair issue names the
    option.
- **What the night charge may write** is your choice (`NIGHT_CHARGE_MODE`):
  - **`advisory`** (default) writes nothing. You see tonight's plan as Home Assistant entities, on
    the API, on the dashboard's night-charge card and in an evening notification (21:30 site time by
    default).
  - **`supervised`** raises the reserve once per charge night, within limits. It is announced, and
    you can cancel it. Nothing is written when the panel already reads the night's target.
    - **Conditions and limits:** The write is armed only once an announcement has been delivered. It
      stays within the panel's 10–50% reserve range.
    - **Checked and undone:** Both the raise and the restore are read back and logged. The reserve
      is restored when the window closes, an hour before on-peak at the latest, or at once on a
      cancel or a grid loss.
    - **When nothing is raised:** within an hour of on-peak, and while the add-on's own host is
      under critical pressure. A restore still runs then.
    - **Unconfirmed restore:** If the panel does not confirm the restore, a critical alert goes out.
      The restore is sent again every quarter of an hour for up to a day. No later night is armed
      while the panel still reads the raised reserve.
    - **Cost force charge:** With the `cost` objective and `ARB_COST_MAX_SOC_PCT` above 50, the
      panel's own force charge, switched slot by slot, fills the pack beyond the highest reserve,
      toward the night's target. It starts just in time, in the last part of the night, and only
      once the reserve has been read back or already read the target. It stops at the target or when
      the window closes, and that is verified.
    - **Outage-line force charge:** With a 50% reserve the panel holds 49%. A night whose outage
      line is above that is force-charged toward it in the same modes, whatever the objective, until
      the window closes.
  - **`auto`** behaves exactly as `supervised`. It has no behaviour of its own yet. Any would have
    to wait for a readiness gate, which stays closed until nights with real writes prove the engine.
    They must show ≥21 scored nights, under-buy ≤10%, sizing bias in [0, 5] kWh, band coverage
    78–92% and no engine fault.

  Each night is sized for the worst case (P10 solar, P90 load), so that the pack holds
  `reserve + outage cushion`.

  The **outage cushion** is the energy to get through an outage of `ARB_OUTAGE_CUSHION_HOURS`
  (default 4). It covers the Smart Home Panel's backup circuits and the Cores' own standby. Setting
  0 switches the cushion off, and the plan says so. A daytime charge then waits for no outage
  margin.

  A **ledger** that is never pruned keeps each night's plan. It scores the plan against the metered
  solar, load, grid import and energy delivered into the batteries. Once the tariff rates are
  confirmed, it also prices the night's metered import: the energy only, not a bill.

  `ARB_OBJECTIVE` selects what a night is sized for:

  - **`resilience`** buys exactly what is required.
  - **`cost`** takes that as the minimum and fills further, up to a ceiling that leaves room for
    solar or up to a set state of charge. So the safety margin never shrinks when the objective
    changes.
  - Cost mode **fills further, it does not price**: its sizing reads no rate. See
    [`docs/NIGHT_CHARGE_ARBITRAGE_DESIGN.md`](docs/NIGHT_CHARGE_ARBITRAGE_DESIGN.md).
- **Winter mid-day charge:** Some tariffs have a cheap period in the daytime, called
  `super_off_peak`. With the APS R-EV preset it is 10:00–15:00 in winter. With the `cost` objective
  (`ARB_COST_MAX_SOC_PCT` above 50) the planner also sizes a charge for that period of the next day.
  - **Which evenings:** the evening before a winter weekday. It does not do so before a holiday, in
    the first seven days of the winter season, or while the confirmed rates make that period no
    cheaper than overnight.
  - **Safety:** The charge is planned behind an overnight outage backup, and the planner checks it
    again on the morning forecast.
  - **Where you see it:** in the Midday-Charge entities, in a read-only section of the night-charge
    card, and in the log. It is also stored on the night's ledger row and scored against the day.
  - **What it does:** nothing is armed, written, pushed or spoken for it, unless `ARB_COST_WINDOW`
    is `super_off_peak`.
  - **When it is armed:** With that option set, and in a write mode, it takes the place of the
    night's charge on an evening when the pool needs no outage backup. Every check must pass, among
    them confirmed rates, two sound plans, and a charge of 9 kWh or more measured in the last 21
    days. It is announced the evening before, and you can cancel it.
- **Charge Now responder:** It notices when the app's force charge buys grid power on-peak. By
  default it only advises. Set to `supervised`, it switches the charge off.
- **Advice only:** two dispatch planners that count the round-trip losses (a greedy one and a
  model-predictive DP), and a load-shed advisor. What they work out is never applied.

**Alarms & learning**
- **The runway engine** is the safety-critical one. It simulates hour by hour how the pool empties,
  including the loss from DC to AC. How severe its alarm is depends on the grid. Beside it, a ladder
  of alarms follows the battery's SoC on its way down, also below the reserve floor.
  - Below the reserve floor it says so, instead of counting down to a point already passed.
  - While the grid stands by, it states that every time shown is an **outage** projection, not a
    live countdown.
- **Cell-spread alarms** per pack: a warning from 24 mV, which stays down to 20 mV, and a critical
  at 50 mV. Near full charge LFP cells spread naturally, so there the critical is at 90 mV. From 150
  mV it sounds at any charge level.
  - **Muting:** While a pack is balancing or near full charge, the alarm is muted for a limited
    time. In doubt it sounds.
  - **Speech and pushes:** A warning is never spoken, and is pushed only below 85% charge. A
    critical is pushed and announced at any level.
  - **While a Core is offline** in the EcoFlow cloud, its packs are not checked, because these
    alarms read the Core's own telemetry.
- **For an offline Core the panel's readings stand in.** They give three alarms: a Core that has
  dropped out of the backup pool (pushed at any hour), a battery that reads warm, hot or overheating
  (90, 99 and 117 °F), and a slot's error code.
- **Equipment faults are repeated.** A new critical alarm is said once, in its own words. With
  `BROADCAST_MIN_SEVERITY: warning`, a new warning is too. A fault in the equipment is then repeated
  after an hour (by day) and at 9:00 and 18:00, on the speakers and the phone. That goes on until it
  is over, or acknowledged in the red box at the top of the page.
- **The add-on notices when it is blind.**
  - When telemetry stops, it first rebuilds its EcoFlow cloud session. It alarms if that does not
    help within a fixed time. It alarms at once when no rebuild is available: the last one was under
    15 minutes ago, or the day's budget is spent. It then keeps trying beside the alarm.
  - It also rebuilds a session whose message rate has collapsed, within a budget.
  - It watches the temperature and vital signs of its own host. An optional dead-man heartbeat over
    a separate channel covers the case where the host itself fails.
- **Alerts** come from fixed thresholds and from four families of **learned** checks: comparison
  with peers, comparison with the device's own baseline, the forecast of degradation and runtime,
  and the forecast of solar and load. NWS storm alerts are opt-in.
- **The alert monitor** waits out short flickers, groups what belongs together, silences what comes
  and goes, and keeps quiet hours. There is also a feed of **repair issues**.
- **An online learning loop** stores what was measured and what happened later, and updates the
  pack-risk model with it. It is advisory and on the HTTP API only.
- **Notifications** go through Home Assistant once you set `NOTIFY_CHANNEL: ha`. The shipped
  default, `none`, sends no alert. The one-time card of the Energy settings check is not an alert
  and is created either way.
  - **Cards:** An alert at or above `NOTIFY_MIN_SEVERITY` becomes a card in Home Assistant's
    notifications. It is shown once and dismissed when the condition clears. A digest comes in the
    morning.
  - **Pushes:** For each service named in `NOTIFY_HA_PUSH_TARGETS`, the alert also becomes a real
    push to the companion app. Device serials are shortened to their last six characters.
  - **Critical alerts, and only those,** carry the companion app's documented critical payload. A
    genuine battery or reserve-floor emergency therefore sounds through Do Not Disturb and the
    silent switch. Warnings arrive as ordinary pushes that respect the phone's settings.
  - **Quiet hours and grid loss**
    - In quiet hours (22:00–06:00 as shipped) no alarm is spoken, and pushes wait for the morning
      digest. Both hold for critical alarms too, unless `CRITICAL_BREAKS_QUIET_HOURS` is on.
    - Only two things are pushed at any hour: the alarm for a Core out of the backup pool, and the
      add-on's own notices.
    - Those notices are of the night charge, the Charge Now responder, a maintenance
      window, and a Core back after a day offline. A grid loss by itself is shown, not
      pushed.

**Delivery surfaces**
- **Announcements:** a chime, then speech. The speech is made locally by Piper over Wyoming, not in
  a cloud. It is in English, then in Spanish with `BROADCAST_BILINGUAL` on and a Spanish voice set.
  - **Where it plays:** as Music Assistant announcements, with a fixed volume for each target, and
    optionally on a **SIP** phone that can announce.
  - **Tones:** A library is built in. You can upload your own and assign one to each level.
  - **Retries:** An announcement that fails, or ends too fast to have been heard, is retried
    at 30 s, 90 s and 3 min. It is not retried where the speakers' answer timed out: it may
    have played. A retry re-checks which alarm it names before it plays. A failed speech
    render still plays the chime, and the words are tried once more 90 s later.
- **Web dashboard** with the pages Dashboard, Solar, Battery, Strategy and Alerts. Each forecast is
  on the page it belongs to, and the Alert Console is part of Alerts. The dashboard is built with
  React and Tailwind CSS 4. It is served on the LAN and through Home Assistant's Ingress.
- **Control-room console** (TUI, display-only): in the browser at `/console`, and over SSH. SSH is
  off by default and asks for the console's user name and password.
- **Data for other programs:** a consistent copy of the SQLite database in `/share`, the vendor's
  own daily energy figures in Home Assistant's long-term statistics, and the warranty evidence of a
  pack.

The [engineering reference](docs/reference/README.md) explains all of this in full, down to the
math.

---

## Architecture (60-second version)

```
EcoFlow cloud ──▶ snapshot store ──▶ SQLite recorder ──▶ analytics worker
  (REST+MQTT)     (DeviceSnapshot)    (time-series,        forecasting, battery & PV health,
                         │             lifetime accum.,    energy accounting, runway simulator,
                         │             night ledger)       trend and self-baseline detectors
                         ▼                                         │ reports
                  main-thread engines ◀────────────────────────────┘
                  alarm evaluation, grid resolver, telemetry-integrity detectors,
                  night-charge planner → scorer → ledger → readiness gate,
                  gated writers; physics, Bayesian and ML diagnostics (API only)
                         │
                         ├─▶ HTTP API  (:8787)
                         ├─▶ HA MQTT-discovery entities (opt-in)
                         ├─▶ React web UI
                         ├─▶ SSH TUI (:2323, off by default)
                         ├─▶ audible broadcast + HA push (opt-in)
                         └─▶ bounded device writes (opt-in, audit-logged; engine writes
                             readback-verified)
```

- **In a worker:** Most engines that search the recorder's history run **off the main thread**, the
  runway simulator among them. A client in front of the worker keeps each finished report for a
  while.
- **On the main thread:** the threshold alarms, the night charge and the telemetry-integrity
  detectors. The night-charge planner asks the worker for its forecasts.
- **More about it:** The [engine index](docs/reference/A-feature-inventory.md#a13-engine-index)
  gives each engine's thread. The recorder's schema, how the reports depend on each other, and the
  full flow of data are in
  [reference chapter 1 — System Architecture & Data Flow](docs/reference/01-architecture.md#1-system-architecture--data-flow).

---

## Install on Home Assistant (aarch64 or amd64)

For a 64-bit host running Home Assistant OS or Supervised:

1. In Home Assistant open **Settings → Add-ons → Add-on Store**, then the ⋮ menu → **Repositories**,
   and add `https://github.com/tesseractAZ/power`. **Power** now appears in the store, and later
   releases arrive through Home Assistant's own **Update** button. Continue at step 4.

   To install it as a local add-on instead, do steps 2–3. For these, enable the
   **Advanced SSH & Web Terminal** add-on and log in by SSH, or use the Home Assistant Console.
2. Clone this repo into the local add-ons folder:
   ```bash
   cd /addons      # HA OS default; on HA Supervised: /usr/share/hassio/addons/local
   git clone https://github.com/tesseractAZ/power.git ecoflow-panel
   ```
3. In Home Assistant: **Settings → Add-ons → Add-on Store**, ⋮ menu → **Reload**.
   **Power** appears under "Local add-ons".
4. Press **Install**. The Supervisor downloads a ready-made image from GHCR, which takes seconds.
   Open **Configuration**, paste your EcoFlow `ECOFLOW_ACCESS_KEY` and `ECOFLOW_SECRET_KEY`, set the
   site location, then press **Start**. Afterwards set what differs from the reference home:
   [your home](docs/guide/your-home.md).
5. Open the add-on's **Web UI** through Home Assistant's Ingress. On your trusted LAN the data API
   is at `http://<host>:8787`, and the control-room console at `http://<host>:8787/console`.

   The console also works over SSH, which is **off by default**:
   - Set `SSH_ENABLED: true` and a `TUI_PASSWORD` in Configuration. Every SSH login is refused until
     a password is set.
   - Connect with `ssh -p 2323 <user>@<host>`. Here `<user>` is `TUI_USERNAME`, or `operator` when
     that is empty.
   - The first connection shows the fingerprint of the host key. The add-on log prints it at every
     start.

- **Every option**, with its default and allowed range, is in
  [`docs/guide/options.md`](docs/guide/options.md).
- **By goal:** The operator guide's
  [Configuration by goal](ecoflow_panel/DOCS.md#configuration-by-goal) groups them by what you want
  to do.
- **In Home Assistant:** The add-on's Configuration tab shows a help text for each.

---

## Repository layout

| Path | What it is |
|------|-----------|
| `server/` | The server (Node/TypeScript): data intake, recorder, all engines (see the [engine index](docs/reference/A-feature-inventory.md#a13-engine-index)), HTTP API, MQTT discovery, announcements and the SSH console |
| `web/` | React dashboard (Vite) |
| `ecoflow_panel/` | Add-on manifest (`config.yaml`), `translations/`, `DOCS.md` (the operator guide, on the Documentation tab), `README.md` (the Info-tab card), `CHANGELOG.md` (+ archive), AppArmor profile |
| `rootfs/` | s6 service runner (`etc/services.d/ecoflow-panel/run`) — the options→env bridge that turns the add-on Configuration into the server's environment |
| `Dockerfile`, `build.yaml`, `repository.yaml` | Container build, digest-pinned per-arch base images, add-on repository manifest |
| `scripts/` | Builds the documents (`build-docs-docx.py`, and `build-docs-pdf.py` for its PDF) and keeps the CHANGELOG small (`roll-changelog.mjs`). CI checks: `check-docs.mjs`, `check-doc-claims.mjs`, `check-mutant-anchors.mjs`, `check-npm-audit.mjs`, `check-no-secrets.py`, `check-release-pr.py`, `validate-addon-config.py`. The tool for the frozen results in `server/test/golden/` (`golden-capture.mts`). The made-up fleet, the server that replays it and the capture tool for the README's pictures (`screenshots/`). The mutation harnesses (`mutate-*.mjs`) and the device probes |
| `docs/` | `guide/`: setup for another home, every option and every Home Assistant entity. `reference/`: the engineering reference, one file per chapter or part, with an index. `history/`: the engineering release log, operations audits, notes on the reference plant and earlier sections of the performance record, all frozen. `PERFORMANCE.md`: the record of the add-on's measured accuracy. `NIGHT_CHARGE_ARBITRAGE_DESIGN.md`: the binding design for writing to devices. `ble-probe-runbook.md` |
| `.github/workflows/` | `ci.yml` (type-checks ×3, server tests + README-claim check, mutant-anchor check, personal-data scan, dependency advisories, add-on config/translation validation, Dockerfile smoke, docs `.docx`+`.pdf`) · `release-pr.yml` (release-PR version check, re-run on a title edit) · `tag-release.yml` (on every push to `main`: tags the version the add-on manifest declares, or fails when it cannot be published) · `images.yml` (tests, multi-arch GHCR publish, GitHub Release) · `release.yml` (manual dispatch) · `codeql.yml` (CodeQL analysis). Every job runs on a pinned runner image (`ubuntu-26.04`; `ubuntu-26.04-arm` for the aarch64 image build and for CodeQL). |

## Development

```bash
cd server && npm install && npm test     # 10,354 tests
cd server && ./node_modules/.bin/tsc --noEmit -p tsconfig.json      # src
cd server && ./node_modules/.bin/tsc --noEmit -p tsconfig.test.json # src + tests
cd web    && npm install && npm run build
```

**How a release is made:**

1. Raise the version in `ecoflow_panel/config.yaml` and add a section at the top of `CHANGELOG.md`.
2. Run `node scripts/roll-changelog.mjs`. It keeps the file small enough for Home Assistant's
   Changelog dialog.
3. Open a pull request titled `Release vX.Y.Z …`. If it has one commit, give that commit the same
   subject: GitHub's squash merge then uses the commit's subject, not the title.

- **Checks on a pull request**
  - `main` is branch-protected.
  - On every pull request CI runs three type checks (server, web, server tests), the test suite, the
    check of the mutant anchors, the secrets scan and the dependency-advisory gate.
  - It also validates the add-on's configuration and translations, makes a test build of the
    Dockerfile, builds the documents (`.docx`+`.pdf`) and runs CodeQL.
  - Every one of them is a required status check on `main`, and so is the release-PR version check
    below.
  - Every engine change also clears an **adversarial multi-agent review** before it can reach the alarm path.
- **Tag and release**
  - Home Assistant offers whatever version `config.yaml` declares on `main` (a lower one too, as a downgrade). For
    that reason `tag-release.yml` runs on **every** push to `main`. When that version is new and above every `vX.Y.Z`
    tag, it creates the tag and dispatches `images.yml`.
  - That workflow runs the test suite, builds the multi-arch GHCR image and cuts a GitHub Release (with the docs
    attached, when their build succeeds). The add-on then updates in place. Full runbook in [reference chapter
    12](docs/reference/12-configuration-deployment-security.md#release--publish-pipeline).

The release-PR check (`release-pr.yml`, `scripts/check-release-pr.py`, the required check *"Release PR declares the
version it names"*) compares the version before and after GitHub's test merge.

- **What fails it:**
  - a version change under any title but `Release v<new>`;
  - a `Release vX` title, or the subject of a single commit, that changes no version or names
    another one (v1.130.0 merged that way and released nothing);
  - a downgrade, a version that is not above the highest tag, or one that is not `X.Y.Z`;
  - a missing CHANGELOG section.
- **After the merge**
  - An admin can merge past the required checks. So `tag-release.yml` looks again after the merge,
    and its run is red in the cases it can see from `main`: a `Release vX` merge that changed no
    version, a reused number, and a version it cannot tag.
  - While `main` declares an older release than the newest one (a revert), every push and dispatch is red until `main`
    moves above it. A bump merged under another subject is still tagged, with a warning.

## Quality & accuracy

This is a life-safety system and is held to that bar.

- **Measured:** [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) records how accurate it is.
- **Compared with independent sources:** Open-Meteo irradiance (GHI), the physics of the array, the
  conservation of energy, and the system's own forecast backtest. At the v1.26.0 review, for
  example, the daily PV matched Open-Meteo to 0–1%. The round-trip efficiency agrees with the
  conversion losses it should show.
- **The pool's capacity:** What the panel reports is the sum of the packs' nameplates, not a
  measurement. Each pack's own battery-management system measures a full-charge capacity below
  nameplate. [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) §4 records it with its date.

**How changes are made.** **Every** change to an engine or the alarm path needs green tests **and**
an adversarial multi-agent review that actively tries to break it. That review has paid off. For the
night charge it found two errors on the unsafe side *before* they shipped: too little bought on
charging nights, and a weekend planned too short.

**Writing to devices** starts as advice only. Enabling the supervised write is an explicit owner
action. `auto` behaves as `supervised`, and any behaviour of its own has to be earned by nights with
real writes in the ledger.

Some guards are so subtle that a harmless-looking change could switch them off without anybody
noticing. For these a **committed mutation harness** proves that the tests would catch exactly that.

- **How it works:** Each harness (`scripts/mutate-*.mjs`) removes a guard from the live source and
  requires that a test fails. The counts are at the top of this page.
- **Anchors:** A harness finds its place in the code by an anchor text. When an anchor stops
  matching, the harness aborts loudly rather than reporting green.
  `scripts/check-mutant-anchors.mjs` checks all anchors in CI, because a harness that has stopped
  running looks just like a clean one.
- **What counts as a kill:** The tests that failed must fail again in their own files, one suite at
  a time. So a failure under parallel load, or in a test known to be flaky at its end, never hides a
  fault that was missed.

**The numbers in this README** are held to the tree by `scripts/check-doc-claims.mjs` in CI: the
harness, mutant and test counts, the size of the reference, the list of workflows and the engine
index.

- **Engine index and counts**
  - Every row of the index names an identifier, and the row's file must declare it in code: as a
    function, class, constant, type or the like. A mention in a comment or a string does not count.
  - The index's sentence with the counts must equal its rows: the total, the threads, the strict
    reading, and how many of those are live or waiting. So must this README's counts per group and
    of write-capable engines. The number of engines promised at the top must be below the index's
    strict reading.
- **Wordings swept**
  - The same check looks for wordings that went out of date before. It reads this README, the
    add-on's README, documentation and configuration, the image labels, the web manifest and every
    guide and reference page.
  - One such wording is an engine count that is neither the index total nor this README's number, an
    approximate one ("~40", "about 40", "40+") or one in words. The other is a sentence that puts
    the engines as a whole on one thread.
- **Limits of the check:** The sweep reads those known wordings, not every possible sentence;
  `scripts/lib/engineIndex.mjs` lists exactly what it reads and what it does not. The
  repository's About description on GitHub sits outside the tree and is updated by hand.

**Known weaknesses in libraries** are caught by `scripts/check-npm-audit.mjs`. It fails on
**high or critical in the production tree** and reports the rest. A waiver must carry a reason
**and an expiry date**, and an expired waiver fails the build.

- **Why a script, when GitHub has alerts of its own:** GitHub's alerts notify, they do not block a
  merge. The script fails the build, enforces waiver expiry, and runs on every PR rather than on
  GitHub's own schedule.
- **It tests itself first:** A clean `npm audit` looks the same as a broken gate. So the script
  first shows that it would fire.

**Silence that looks like health** is the failure this codebase is built against. Examples are a
detector that can never fire, a release that never ran, and a status that nothing can read.

- **An empty field says *which* empty it is**, for example in `blockedReason`, `arm_disposition`,
  `cost_ceiling_basis` or `CushionBasis`.
- **A standing list** in `docs/PERFORMANCE.md` §6 names what is currently inactive or unreachable,
  so that a quiet reading is not mistaken for a healthy one.

## Security

See [`SECURITY.md`](SECURITY.md) for the vulnerability-reporting policy and the security posture. In short:

- an AppArmor profile narrowed to two capabilities and the socket types in use;
- automatic device writes off by default (`NIGHT_CHARGE_MODE: advisory`) and, when enabled, bounded, announced and
  audit-logged;
- every write endpoint behind Ingress, same-origin or token authorization;
- the SSH console (TUI) off by default and refusing every login until a `TUI_PASSWORD` is set. The
  same read-only console at `/console` asks for that login once one is set;
- secrets never logged or echoed: only whether they are set is shown;
- a supply chain held by actions pinned to a SHA, a base image pinned to a digest, a gate for known
  weaknesses in libraries and a CodeQL gate.

## Trademarks

Power is an independent open-source project. It is not affiliated with, endorsed by or
sponsored by EcoFlow. EcoFlow, Smart Home Panel 2 and Delta Pro Ultra are trademarks of their
respective owners and name only the hardware Power works with. The add-on's slug
(`ecoflow_panel`), image name and MQTT topics keep their original names, because renaming them
would break existing installs.

## License

[MIT](LICENSE) © Eric Paschal
