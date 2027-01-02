## 11. User Interfaces: Web Dashboard & SSH TUI

The ecoflow-panel add-on exposes the same underlying fleet telemetry through **two independent front ends**, each aimed at a different consumption context:

| UI | Transport | Where it runs | Auth posture |
|---|---|---|---|
| **React web dashboard (PWA)** | WebSocket `/ws` + REST `/api/*` | Browser at `:8787` or via HA Ingress sidebar | Same-origin; writes need ingress/same-origin/token |
| **Control-room TUI** | SSH `:2323` **and** browser xterm.js at `/console` | `ssh` client, or browser | SSH: password login with `TUI_USERNAME` / `TUI_PASSWORD`, every login refused until a password is set; browser: LAN-trust by default, opt-in login card via `TUI_PASSWORD` (§11 2.3) |

Both read the **same `FleetSnapshot`** the server pushes over `/ws` on every snapshot change, plus the same analytics REST endpoints. This document is a features-and-navigation reference for each surface.

The server that backs both is a single Fastify instance (`server/src/index.ts`) listening on port **8787** (web + REST + WS), with the SSH listener on **2323** (`SSH_PORT`) while `SSH_ENABLED` is on. Both ports are declared in the add-on `config.yaml`:

```yaml
ports:
  8787/tcp: 8787         # Web dashboard + REST API + WebSocket
  2323/tcp: 2323         # SSH "control-room" TUI (off by default; password login — every login refused until a Console Password is set)
ingress: true
ingress_port: 8787
panel_icon: mdi:home-battery
panel_title: Power
```

---

### The shared data spine: `/ws` snapshot + `/api/*` analytics

Every UI follows the same two-tier data model:

1. **Live snapshot over WebSocket** — the server sends a JSON frame `{ type: 'snapshot', serverNowMs, data: FleetSnapshot }` when the socket opens and again on every snapshot change (each MQTT message, poll result or alert update). This is event-driven, not a fixed 1 Hz tick.
   - **One body for all clients:** The body is serialized once per change and shared by every client; `serverNowMs` is stamped per send (v1.176.0).
   - **Refresh without a change**
     - Since v1.217.0 the body is also rebuilt and sent to every open socket when no frame has gone to them all for 30 s (`server/src/wsFrameCache.ts`, `WS_FRAME_MAX_AGE_MS`, checked every 5 s). The frame a connecting client is sent goes to it alone and does not count.
     - The server's verdicts in the body (a panel's `readbackFresh` and its 5-minute window, the backup-timer gate) are judged when it is built. So in an outage that changes nothing in the store they had stayed at their last value. The refresh emits no store change.
   - **What the snapshot carries:** `FleetSnapshot` carries `devices` (per-device projections: DPU packs, SHP2 backup pool, generic small devices), `grid`, `alerts`, `generatedAt`, and beside them `housePanel` (which panel is the house panel, v1.185.0), `maintenance` (the Cores a maintenance window holds, v1.197.0) and `criticals` (the critical alarms and equipment faults that stand without `annunciate: false`, each with since when and when it was acknowledged, v1.230.0). This is the source of truth for all live tiles.
2. **On-demand analytics over REST** — heavier computed views (forecast, runway, degradation, self-consumption, per-circuit history, etc.) are fetched from `/api/*` endpoints on mount and/or a refresh interval. These are cached server-side and never streamed on the WS hot path.

The REST endpoints the web dashboard calls. The Lovelace card family that also consumed several of
them was removed in v1.47.0 (§3 below). The dashboard seeds from the `/ws` connect-time frame, not
from `/api/snapshot`.

| Endpoint | Consumed by | Payload |
|---|---|---|
| `/api/runway` | RunwayCard | reserve-runway projection |
| `/api/summary/today` | TodaySummary, SolarPanel | day energy totals |
| `/api/forecast` | ForecastCard, ForecastDetail, SolarResponseCard, RunwayCard (its solar basis, v1.216.7) | day-ahead forecast |
| `/api/degradation`, `/api/round-trip-efficiency` | DegradationCard | capacity-fade report, RTE |
| `/api/curtailment` | CurtailmentCard | curtailment diagnostics |
| `/api/history`, `/api/circuit/history` | Sparkline/TrendChart, SolarPanel, CircuitModal | recorder time-series |
| `/api/alerts/history` (`?days=`, `?since=`, `?all=1`), `/api/alerts/outcome` | AlertsPanel, AlertOutcomeButtons | a window of the cleared-alert log (slim rows, newest first), outcome tagging |
| `/api/alert-settings`, `/api/chimes`, `/api/chime-config`, `/api/broadcast/config`, `/api/alert-preview` | Alert Console | alarm-audio administration |
| `/api/night-charge/status`, `/api/night-charge/cancel` | NightChargeCard (Strategy tab) | tonight's plan; cancel (write) |
| `/api/db-export` | DbExportButton (Strategy tab) | database-copy age; export (write) |
| `/api/house-panel` | HousePanelPin (Dashboard) | pin the house panel (write) |
| `/api/grid-veto/clear` | GridVetoClear (Dashboard) | clear a stale grid veto (write) |
| `/api/criticals/ack` | CriticalBanner (above every tab) | acknowledge a critical alarm or an equipment fault (write) |
| `/api/maintenance`, `/api/maintenance/end` | MaintenanceControl (each DpuCard) | start / end a Core's maintenance window (write) |
| `/api/self-consumption`, `/api/thermal-events`, `/api/equipment-health`, `/api/shade-report`, `/api/soiling-decomposition`, `/api/string-mismatch`, `/api/ev-window-prediction`, `/api/charge-curve`, `/api/internal-resistance`, `/api/forecast-skill`, `/api/ambient-thermal-forecast`, `/api/confidence`, `/api/nws-alerts`, `/api/incidents`, `/api/weather/ensemble` | AdvancedInsightsCard | predictive/analytics detail |
| `/api/device/refresh-cloud/<sn>`, `/api/device/refresh-cloud-cooldown` | RefreshCloudButton (Shp2Card) | cloud-presence refresh: sends the panel the reserve that is meant to be set once more (write); the dialog names it |
| `/api/site` | `useSite` (SolarPanel, EnergyFlow, DegradationCard, ForecastDetail, SolarResponseCard), `useSiteTimeZone` (the Strategy tab's timeline, AlertsPanel, MaintenanceControl, CriticalBanner) | site time zone, PV strings per Core, bench-spare flags, solar assumptions |

`/api/snapshot`, `/api/clipping`, `/api/forecast/probabilistic`, `/api/dispatch-plan`, `/api/notify/status`
and `/api/notify/test` remain on the server with no front-end consumer (Appendix A.7).

---

### 1. Web Dashboard (React PWA)

The web app is a Vite/React SPA served from the add-on's `:8787` root. Source lives in `web/src/`. The entry `App.tsx` renders a thin `NormalApp` that owns the WebSocket subscription and all derived views.

**Styling — Tailwind CSS 4 (v1.187.7).** Utilities come from Tailwind CSS 4 through the `@tailwindcss/vite` plugin; there is no `tailwind.config.js`, PostCSS config or Autoprefixer (Lightning CSS adds vendor prefixes in the build). `web/src/index.css` is the whole configuration:

- `@import 'tailwindcss' source(none)` with explicit `@source` globs (`../index.html`, `./**/*.{ts,tsx}`), the v3 `content` list, so only the app's own markup is scanned.
- `@theme inline reference` maps each colour token to the runtime theme's `R G B` triple (`bg-panel` → `rgb(var(--color-panel))`; §1.10). `inline` embeds the value in the utility and `reference` emits no Tailwind variable, because the `--color-*` names are already the triples. An opacity modifier (`bg-panel/40`) compiles to `color-mix(in oklab, rgb(var(--color-panel)) 40%, transparent)`, the same colour at that alpha. `--font-sans` / `--font-mono` likewise wrap the theme's font variables, and `amber-700`, the one default-palette colour in use, is pinned to v3's `#b45309`.
- Tailwind 4 behaviour that would have changed the rendering is set back to v3's: text-size line heights are absolute (`text-xs` → `1rem`; v4's ratios are inherited as ratios, so a `text-[10px]` badge in a `text-xs` row would lose 2.7px of line); `hover:` matches on every device (`@custom-variant hover (&:hover)`; v4 limits it to `(hover: hover)`); preflight keeps v3's default border colour (`#e5e7eb`), the pointer cursor on buttons, and the browser's padding on `td`, `th` and `option` (v4 zeroes every element's padding).
- The hand-written classes (`.card`, `.card-title`, `.takeaway`, `.kv*`, `.badge*`, `.bar`) and the High Contrast chrome sit in `@layer utilities` after the generated utilities, the cascade they had under v3: they win against a utility of equal specificity (`badge text-[9px]` stays 10px; `card border-bad/45` keeps the card's border) and lose to a `hover:` or `disabled:` one. v3 also emitted responsive variants after them; no element combines the two.
- `space-y-*` puts the gap on the earlier sibling at zero specificity in v4 (v3: on the later one, overriding its own margins). The overview digest, whose `SectionHeader` carries `mb-3`, uses `*:not-first:mt-4` to keep its 16px gap; no other `space-y` container has a child with its own vertical margin.

Browser floor: Safari 16.4, Chrome 111, Firefox 128 (cascade layers, `@property`, `color-mix()`). Without `color-mix()` every opacity-modified colour is invalid at computed-value time (fills vanish, borders fall back to the text colour); without cascade layers (before Safari 15.4 / Chrome 99) no Tailwind rule applies.

#### 1.1 Connection & rendering model

- **`useSnapshot()`** (`web/src/useSnapshot.ts`) opens a single WebSocket to `wsUrl()` and stores the latest `FleetSnapshot`. On close it reconnects with exponential backoff: `Math.min(15000, 500 * 2 ** retry)` ms, resetting on open. It exposes `conn` as `'connecting' | 'open' | 'closed'`, and (since **v1.176.0**) `clockOffsetMs`, the browser-minus-server clock offset: every frame carries `serverNowMs`, stamped by the server at SEND time, and the offset is the minimum sample since the socket opened (`nextClockOffset`), so a transport backlog shows as age rather than being absorbed as skew.
- **Header age and link pill** (since **v1.176.0**, pure logic in `web/src/freshness.ts`, run by `server/test/dashboardFreshness.test.ts`). "updated N ago" is the age of the OLDEST home reading on the server's clock (browser now − `clockOffsetMs`), re-rendered by a 5 s ticker.
  - **Which readings count**
    - Home = every Smart Home Panel (by projection, or by `productName` before its first quota) plus the ONLINE SHP2-connected Cores (every online DPU on a cold boot).
    - A reading's time is the device's `lastTelemetryAtMs`, a server clock moved only when telemetry content lands (REST quota or MQTT delta; not a `/status` flip, a failed poll or an empty payload; carried through the `/device/list` rebuild).
    - It is capped at `contentStaleSinceMs` for a panel replaying a cloud shadow, and at the first arrival of the reading on screen (`shownBodySinceMs`, v1.225.0) for one whose cloud goes back to old ones. A device with no telemetry since the add-on started counts as never reported.
  - **What the pill reads:** The pill reads **live** only when the socket is open AND the oldest reading is under `TELEMETRY_STALE_MS` (3 min, the alarm engine's "Telemetry stale" threshold), **stale** when open but older, **linking** while connecting, **offline** with no socket.
  - **The pill's tooltip** (`LINK_PILL_TITLE`, v1.216.7) names that set: each panel, and each online Core wired to a panel. It says a Core the EcoFlow cloud lists offline, or one the add-on has no reading of at all (no projection), is not part of the check. It also says that a reading that has not arrived since the add-on started turns the pill stale. It had said every panel/Core reading.
  - **Stale by the server's verdict**
    - Since v1.217.0 the pill also reads **stale** once the server has counted a panel's reading not fresh (`readbackFresh` false) for 30 s or more (`panelVerdictStale`, `PANEL_VERDICT_GRACE_MS`, one frame interval).
    - The onset is the earliest the wire fields support: the panel's offline flip (`onlineChangedAtMs`), the frozen payload's first sighting since the add-on started (`contentStaleSinceMs`; the replay latch sets minutes later), the arrival of the reading on screen plus the 5-minute window (`shownBodySinceMs`), or its last quota plus that window; with none known it counts as long ago.
    - A flip younger than 30 s is not counted, so a 6 s offline blip does not flap the pill; a server that sends no verdict leaves the age rule alone. The tooltip names the three causes.
  - **What the header showed before:** The pill had read LIVE above a panel the server counted not fresh, for as long as that panel's last reading stayed under 3 minutes old. Before v1.176.0 the header printed `snapshot.generatedAt` (bumped by every poll FAILURE) and the pill was the socket's readyState alone — open, and green, through the 2026-09-22 03:17–03:28 cloud outage.
- **`api.ts`** builds every URL *relative to the directory the SPA was loaded from* so the same bundle works both on direct LAN (`/api/snapshot`) and under HA Ingress (`/api/hassio_ingress/<token>/api/snapshot`). `apiUrl('api/...')` prepends `baseDir()`; `wsUrl()` swaps `http→ws`/`https→wss` and appends `<baseDir>ws`.
- **Memoization** — `App.tsx` memoizes every derived view keyed on `snapshot` identity, so the ~1 Hz push only re-renders cards whose data actually changed; tab/theme toggles reuse stable references and skip re-render.
- **Code splitting** — the Dashboard is the eagerly-loaded landing page. Every other tab, plus `TrendChart`/`ForecastCard`/`AdvancedInsightsCard` (which pull in the ~540 kB recharts vendor chunk), is `React.lazy`-loaded so the entry bundle stays lean and first paint is fast.

#### 1.2 Tab navigation

The header renders a **5-tab pill** (reduced from 7 in v0.85.0). The tab set (`App.tsx` `tab` state):

| Tab label | Internal id | Component | What it shows |
|---|---|---|---|
| **Dashboard** | `dashboard` | inline in `App.tsx` | Landing overview (default) |
| **Solar** | `solar` | `pages/SolarPanel.tsx` | PV production + forecast + diagnostics |
| **Battery** | `thermal` | `pages/ThermalPanel.tsx` | Thermal + per-pack vitals + degradation |
| **Strategy** | `strategy` | `pages/StrategyPanel.tsx` | SHP2 dispatch config + circuit priority |
| **Alerts** | `alerts` | `pages/AlertsPanel.tsx` | Active/Learned/Cleared alerts + settings |

The **Alerts** tab carries a numeric badge: the `critical + high + medium` count of *threshold* alerts plus, since v1.182.0, every *learned* alert at Critical priority (other learned alerts are not counted). The badge colour follows the highest present ISA priority (bad → high → warn; a learned Critical colours it bad). It is computed by `alertBadge()` in `web/src/alertPriority.ts`.

Note the id/label mismatch: the **Battery** tab uses internal id `thermal` (historically the thermal panel). The former standalone "Predictive Insights" and "Alert Console" tabs were dissolved in v0.85.0 — predictive sections were relocated into their home pages, and the Alert Console became a sub-view of the Alerts page.

#### 1.3 Dashboard tab (landing page)

Above every tab, under the header: **CriticalBanner** (`components/CriticalBanner.tsx`, v1.230.0), one red block for each critical alarm or fault in the equipment that stands and nobody has acknowledged, with what it is, since when and an **Acknowledge** button (`POST /api/criticals/ack`, write-auth); once acknowledged it is one quiet line for as long as the alarm stands.

- **What the button does:** The button ends the reminders of a fault in the equipment; it mutes nothing and ends no alarm (chapter 10, section 2.7).
- **Alarms without a block**
  - An alarm that is not announced has no block. That is one of a bench spare or of a Core off the panel, and one a maintenance window holds (an overheating pack, a cell at the over-voltage line and a confirmed pack defect are announced from there too).
  - It is also a cell spread held silent while the pack balances or at either end of its charge, and the telemetry-blind alarm for the at most 5 minutes its first rebuild of the connection is tried.
- **Cores offline in the cloud:** One that is read from a Core itself leaves the page while that Core is offline in the EcoFlow cloud, for it cannot be judged then: an empty page says nothing about that Core's own faults.

Rendered inline in `App.tsx`. Top-to-bottom:

- **GridVetoClear** (`components/GridVetoClear.tsx`, v1.184.0): the "Grid is back — clear" button. It appears only while the top-level `grid.vetoClearable` is set, so it shows even with no projected panel, and it posts `/api/grid-veto/clear` (write-auth).
  - **What its sentence says:** Since v1.217.0 its sentence (`gridVetoText`, `cards/shp2CardModel.ts`) says that the declared grid is not counted, because a panel's last grid reading was not Grid OK and no fresh reading has replaced it.
  - **What it leaves open:** It makes no claim about the grid itself, which another panel or a measured flow can still show present, and it adds the server's reason only where that marks the reading "(last reading…". It had read "Off-grid from the panel's last reading".
- **HousePanelPin** (`components/HousePanelPin.tsx`, v1.185.0): appears while `snapshot.housePanel` is ambiguous or missing, and pins the panel night charge writes to with `POST /api/house-panel` (write-auth).

- **RunwayCard** (`cards/RunwayCard.tsx`) — reserve-runway headline, fetches `/api/runway` through `usePolled` (v1.176.0): a failed refresh keeps the last projection, and once it has missed 2.5 polls (`pollStale`) the header shows a `StaleNote` ("stale · as of `<time>`", naming the day when it is not today). `CurtailmentCard` follows the same pattern.
  - **No crossing in the horizon**
    - Since **v1.177.0** its wording comes from the pure `cards/runwayText.ts` (run by `server/test/runwayCardText.test.ts`). With no reserve crossing in the horizon the headline is "reserve holds N h", labelled with the projection's lowest point (`troughKwh`/`troughAtMs`) and its margin over the floor.
    - It says "forecast PV keeps up with the load" only when the pool never falls below its current level, and is neutral (not green) when that margin is under `TROUGH_TIGHT_FRAC` (15%) of full.
    - A lowest point on the horizon's last instant (`troughAtHorizonEnd`: `troughAtMs` = `generatedAt` + `horizonHours` × 1 h, within 1 s) is where the projection stops, not a turning point, and reads "falls to ≈ X kWh by `<time>`, the end of the N-hour window" (v1.216.7).
  - **At the reserve floor:** With the pool at or under the floor the headline is "at reserve floor", and any hours in the text beside it are the next crossing after a modelled recharge on solar, not the time left.
  - **The grid note**
    - The grid note (`gridNote`) is shown only while `grid.backstopping` — the resolver's verdict, which HA's `runway_projection_islanded_only` and the runway alarm's audible gate also use.
    - A grid merely reported `present` at the reserve floor, which the resolver distrusts, gets no "not a live countdown" note — and says "grid is supplying the house" only when `grid.importLive`, else "grid available as backup" (v1.186.3 wording; both followed by "these are outage projections (if the grid goes down), not a live countdown").
  - **Load model and captions:** The header names the load model in use ("typical load", or "last-hour load" when `loadModelDegraded`) and the solar basis (`runwayBasisHeader`); "Recent load" is captioned by `recentLoadBasis`; the PV tile's load says it excludes predicted EV (the Solar tab's forecast load says it includes it).
  - **Why no solar is counted**
    - The runway counts the next-24-h solar only of the panel-wired Cores the add-on has read since it started (a Core dark since then keeps its projection and is still counted). Since v1.216.7 the card also polls `/api/forecast` (every 5 min) to say why it counts none (`runwayPvNotEvaluated`).
    - With no PV forecast at all (`pvForecastUnavailable`) the header reads "…, no solar (not forecast)" and the "24h forecast PV" tile "—" with the not-evaluated caption.
    - With a forecast (restored from the offline Cores' own records) but no Core in the alarm-basis solar model (`solarModelSns` empty while the panel lists connected Cores) it reads "…, no solar counted (no panel-wired Core read since the add-on started)" and the tile "—" / "none counted · no panel-wired Core read since the add-on started".
  - **Beside the panel display basis:** Since v1.218.0, beside a forecast that shows the panel display basis (`forecastText.displaySolarReason` null while `solarNotForecastReason` is 'cores'), it reads the "no solar counted" wording, not "not forecast": the forecast card shows solar there. A runway that counted solar (`forecastPvUsedKwh` > 0), or a basis poll that is stale (`pollStale`), gets neither label.
  - **Solar basis since v1.220.0**
    - Since v1.220.0 the runway carries `alarmSolar` and answers for itself, the forecast poll only for an older server. On the panel's readings the header ends "forecast PV from the panel's readings" ("… and the Cores' records" where some are in the basis).
    - The tooltip and the drain line name them (with the Cores' own records, the slots counted, and the day, where they apply). With no panel-wired Core read and the readings not counted it is "no solar counted" with the reason (`whyText`). With a Core counted, the reason follows (`server/test/alarmSolarText.test.ts`).
  - **The drain line**
    - A line under the tiles (`runwayDrainCaption`) names the drain the tiles leave out. It is the horizon's load "at 94% inverter efficiency", plus the fixed Core overhead (`overheadW`; 270 W at the defaults for three Cores) and its kWh over the horizon, which the panel's load does not include.
    - The efficiency is the payload's `drainEfficiency`, 0.94 at the defaults. It is null where the drain is not `overheadW` + load ÷ η, and the loss is then named without a figure. With no solar counted it says why and that the projection assumes none.
  - **The "Backup now" tile:** Since **v1.187.19** the "Backup now" tile's "of N full" caption comes from `fullCaption`: on a measured basis it adds "measured X% of nameplate", "last measured" when a Core's held ratio was used, "lowest measured" for the lowest-known fallback, and nothing on the nameplate basis or from a server without the field; its tooltip (`fullTitle`) follows the same basis (measured capacity vs the panel's nameplate).
- **EnergyFlow** (`cards/EnergyFlow.tsx`) — animated SVG power-flow diagram; reads `snapshot.devices` + `snapshot.grid`, no fetch. Since **v1.175.0** every number comes from the pure `cards/energyFlowModel.ts` (run by `server/test/energyFlowModel.test.ts`).
  - **Two cadences** drive it: the panel's figures (`homeGridWatts`, house load, channels) arrive in one frame every ~60 s; the Cores' `acIn`/`acOut` every ~10 s. Attribution uses the fresher meter first.
  - **The edges**
    - Edges: Solar → Batteries `pv`; Grid → Batteries `gridToCoresW` = the Cores' draw; Grid → Loads `gridToHouseW`, drawn below the battery node; Batteries → Loads `coresToHouseW`.
    - The Cores' draw is `acIn` over the Cores drawn in the Batteries node when the connection table exists, and `grid.importWatts`, which fails safe to 0, when it does not. So a bench spare's wall charge is never drawn as grid.
    - The Cores deliver only when their inverters report `acOut` ≥ 5 W.
    - Cores idle → the grid carries the whole house (`gridState` is also active when the Cores deliver nothing while the house draws and the grid is present: the minute before the panel's next frame shows the main rising — an inference drawn only on the Cores' own meters, below).
  - **Cores metered at the panel**
    - Since **v1.188.1** a connected Core with no reading of its own (cloud-offline, or listed without a projection) is metered at the panel while the panel's reading is live. Its source slot's `sourceWatts` (negative = delivering into the panel, positive = charging from it) joins the Cores' `acOut` and `acIn`.
    - Its slot's net output joins the Batteries node's battery net, and its slot's battery percentage joins the SoC average.
    - The Batteries title then counts it ("3 via panel", or "2 DPU, 1 via panel") and the subtitle reads "out" / "in" rather than "discharging" / "charging", since a slot meters the Core's AC exchange, which carries its PV as well as its packs.
    - A Core that reports keeps its own (faster) meter and its slot is not read.
  - **A frozen Core meter:** A Core listed online whose own meter the server judges frozen (its slot's `dpuFrozen`, `shp2Membership.ts` `isSourceDpuFrozen`: content unchanged for 5 min — a quota fetch that keeps failing, or the cloud replaying its cached body) has no reading of its own either: its figures are left out and its slot is read.
  - **The house-on-grid inference**
    - The house-on-grid inference needs at least one Core reporting on its own meter and a figure for every connected Core; otherwise every figure is from the panel's one frame and the measured main is drawn (live 2026-10-16: every Core offline, main 0 W, slots delivering 3.4 kW, and the card had drawn the 3.39 kW house as grid import).
    - With the Cores delivering nothing but not seen idle that way, Grid → Loads is the measured main less the Cores' draw, never the whole house.
  - **A panel frame behind**
    - A panel's frame is **behind** the Cores when a Core reporting on its own meter disagrees with its slot (`sourceWatts` against its `acIn − acOut`) by more than max(150 W, 20 %).
    - The dark Cores' slot flows on that panel are then a frame old and are left out until the next frame (their percentage and their place in the node stay). The house-on-grid inference then reads the reporting Cores, as at the 09-21 hand-over. Each panel's frame is judged alone.
  - **Sums into Loads:** Cores the only source → their edge is the house load. Both → `coresToHouseW = min(acOut, load)`, `gridToHouseW = load − coresToHouseW`. The two edges into Loads sum to the node, except while a connected Core's delivery is unmeasured (that share is not drawn); edges under 5 W are not drawn.
  - **The Grid node** shows `homeGridWatts` unless it differs from the sum of its edges by more than max(500 W, 10%) — then the main is a frame behind and the node shows its edges.
  - **The Loads node**
    - The Loads node is the SHP2 channel sum. It is NULL ("—") when the panel is silent (every channel `watts: null`: "panel not reporting") or frozen ("panel data stale"). Frozen means offline, `contentStaleSinceMs` set, or, since v1.179.0, `grid.panelFresh === false`.
    - Since v1.188.1 it also means any panel whose `readbackFresh` is false, the server's per-panel verdict that also covers a second panel. The server already zeroes such a panel's grid reading. The subtitle counts `pairedCircuits`, not channels. A frozen or silent panel's slots are never read.
  - **Solar and Batteries nodes:** The Solar node is the Cores' own PV meters: "—" ("Cores not reporting") when no connected Core has a reading of its own, "N of M Cores" when some lack one. The Solar and Batteries nodes are not balanced against the house: PV is DC-side, the house AC-side, and conversion losses are not drawn.
  - **The energy bridge's verdicts**
    - Since the v1.188.1 review the server sends the energy bridge's verdicts on each connected slot (`ownReading`, `pvMeasuredW`), so the card counts each Core as Home Assistant's Fleet PV and Battery Net do. The Cores on their own meters are the ones the sensors count at their own reading.
    - A Core the cloud lists offline whose stream still arrives is one; a Core the bridge still meters at its slot is not.
    - A slot whose PV the bridge reads as measured (the panel's PV field checked and trusted, the sun up) adds that PV to the Solar node and takes it out of the battery net.
    - The battery net then reads "charging" / "discharging" when every slot drawn via the panel is measured.
    - Before, with every Core dark by day and the field trusted, the card read "Solar —" and "▼ 1.50 kW out" beside a Fleet PV of 6 kW and a Battery Net charging 4.5 kW.
  - **Grid not known:** Since v1.217.0, with no grid flow to draw, the badge reads "grid not known" and the Grid node "not known" / "—" (`gridState` `unknown`) where the panel card's grid line reads "Grid: not known" (`gridLineView`, below), in place of "off-grid" and "islanded"; a server that sends neither `presenceUnknown` nor `entityAbsent` keeps the old words.
- **TodaySummary** (`cards/TodaySummary.tsx`) — today's energy totals from `/api/summary/today` through `usePolled`.
  - **The day it covers:** The response carries `dayEndMs` (v1.176.0: the midnight that ends its day; since v1.191.0 the site's, from `siteTime.ts` `siteNextDayStartOf`, exact across daylight-saving changes); a payload whose day is over is dropped rather than shown under "since 12:00 AM" (`dayWindowExpired`, server-clock now estimated as `untilMs` + time since it arrived). The Solar tab's Today tile applies the same rule.
  - **Time zone**
    - The payload also carries `siteTimeZone` (v1.191.1), the zone the server computed the day in, and the "since" time is written in it. This is done by `cards/todayText.ts` `sinceLabel`, through `siteTime.ts` `fmtLocaleIn`, which keeps the browser's own locale text, so a browser in the site zone reads what it always did.
    - It was the browser's zone, and a browser elsewhere read "since 03:00 AM" over the site's day. Without a zone (an older server) no time is shown.
  - **Dark Cores:** While a home Core is dark the endpoint counts the energy the energy bridge booked for it from its panel slot (the figures Home Assistant's Energy counters add) in place of its own samples, which the recorder does not write then (chapter 7, the energy bridge: the Today card); the payload's `fleet.bridged` names that share.
  - **Notes on Solar and AC**
    - Each figure with a panel-metered part says so under it (`cards/todayText.ts` `todayNotes`). Solar produced reads "via panel". It reads "via panel · lower bound" when the bridged daylight windows are all on the inferred basis (the Core's output plus the rise in its charge level, short of its own draw).
    - It reads "via panel · partly a lower bound" when some are (`todaySolarInferred`, by `windows.inferred`). An inferred window that booked 0 Wh counts, as the true Solar there can exceed 0 by up to the Cores' draw. AC output "via panel".
  - **Battery tile:** Since v1.216.7 the battery tile (`todayBatteryTile`) shows the net as a magnitude with its direction in words (a net under 0.5 Wh is "no net flow") and names its basis (`todayBatteryBasis`): with no bridged share it is "Batteries (net)" from the Cores' own pack readings, captioned "charged", "discharged" or "no net flow".
  - **Battery tile, AC side**
    - When the day's solar, AC output and battery charge and discharge are all the bridge's, the tile is the AC side at the panel's battery slots, Solar + AC input − AC output. That includes the Cores' charging loss and standby draw.
    - It is labelled "Into batteries (AC, net)" ("via panel · incl. loss and standby"), "Out of batteries (AC, net)" ("via panel · packs supplied more") or "Batteries (AC, net)".
  - **Battery tile, solar inferred**
    - With any bridged daylight window on the inferred basis, a net in or out is captioned "via panel · solar inferred" or "via panel · solar partly inferred" and its tooltip is not called measured.
    - The tooltip gives the bounds: the packs stored at most this and at least this less the Cores' loss and draw; out, supplied at least this and at most this plus it.
    - They hold give or take the 1 % steps of the state-of-charge readings and the error in the packs' capacity figure. No net flow keeps "no net flow · via panel" with a tooltip that says the Solar is inferred, without bounds.
  - **Battery tile, both bases:** With both it is "Batteries (net)" captioned "net in", "net out" or "no net flow" with "· partly AC side, via panel".
  - **AC input and panel load**
    - Off the pack basis an AC input tile (`todayAcInTile`) shows `fleet.bridged.acInWh`, the AC energy into the Cores at their panel slots.
    - On the AC basis, with the panel load and the home series each covering at least 99 % of the day, the Panel load tile says "X not from the Cores" (`todayPanelLoadNote`: the load less the AC output) when that difference is at least max(250 Wh, 1 % of the load), beyond the meters' own non-closure.
  - **Nights and coverage**
    - Solar is not marked for a bridged span that is all night (the bridge books no solar with the sun down).
    - The "% measured" caption counts the slot meter's coverage of the bridged spans (on 2026-10-19, every Core dark, it read 25 %: the panel measured and the three Cores not). The Solar tab's Today tile appends the same Solar note to its "% measured".
    - A day with every Core on its own meter reads as before.
- **Shp2Card**: one card per Smart Home Panel (v1.185.0), with the house panel (`findHousePanel`) first and then any other panel. Each shows backup %, panel load, sources and the `RefreshCloudButton`.
  - **Charge limit**
    - Since v1.190.1 the backup-pool readouts come from the pure `cards/shp2ChargeText.ts` (run by `server/test/shp2ChargeLabel.test.ts`).
    - `chargeWattPower` is shown as "Charge limit (per battery)" with the connected fleet's envelope beside it ("× 3 connected = 21.60 kW", `connectedSlotCount`: the slots with `isConnected` and a serial), because it is the panel's configured AC charge-rate limit for each connected battery (7.2 kW, equal to every slot's `ratePower`), not a live power and not the pool's.
    - It had read "Charge power 7.20 kW" against measured night charges of 18.1 kW into three Cores.
  - **Backup timers**
    - The two backup timers ("Remain (disch, panel's estimate)", "Charge time") are shown only while the server's per-panel `backupTimers` verdict says they apply (`panelForClient`, from `backupTimerGate`: the gate `/api/ha-state` publishes `backup_charge_minutes` / `backup_discharge_minutes` through), so the card and the sensors agree; a server that sends no verdict shows "—".
    - Before, "Charge time" was gated on `chargeWattPower > 50`, a configured limit that says nothing about direction, and showed a time to full during a drain.
    - Since v1.216.7 the discharge timer is labelled as the panel's own figure (`DISCHARGE_TIMER_LABEL`; it read "Remain (disch, vendor)"), and its tooltip says it is not the add-on's projection, which counts the packs' measured capacity where one is known and the Cores' standby draw and inverter loss, and that whether the panel counts to its reserve or to empty is not known here.
  - **Nameplate energy rows**
    - The pool's energy rows are labelled as the panel's nameplate figures (`cards/shp2PoolText.ts`, run by `server/test/shp2PoolText.test.ts`): "Nameplate capacity (full)" (`backupFullCapWh`) and "Stored now (nameplate)" (`backupRemainWh`).
    - Their tooltip says that the % is a share of the packs' BMS full-charge capacity, so these kWh read high when the packs hold less than nameplate. It also says that the Off-grid runway card counts the packs' measured capacity where one is known.
    - Each slot's DPU detail reads "Remain (est, nameplate)" (the slot's % × its `fullCap`) and "Nameplate capacity".
    - A slot whose Core is listed offline (`dpuStale`) keeps its "DPU telemetry stale · battery still counted" badge, whose tooltip (`SLOT_STALE_BANNER_TITLE`) says the pool capacity on the card is the panel's nameplate figure, not a measured one (it said the SHP2 measures it directly).
  - **Sparklines and measured peak:** The "Backup % (1h)" sparkline spans at least 10 percentage points, and each slot's "Contribution (1h) · via SHP2" sparkline plots the slot's `src{n}_w` negated, so output draws upward (`charts/sparklineModel.ts`, below). No measured peak is shown on the card: the recorder holds the figures, but no per-charge summary exists to read them from.
  - **The card's one model:** Since v1.217.0 every string, dim flag, tile state and sparkline-or-note on the card comes from one pure model, `cards/shp2CardModel.ts` `shp2CardView(d, serverNowMs)` (run by `server/test/shp2CardStaleCue.test.ts`), and the card only lays it out; `App.tsx` passes the server clock to every panel card.
  - **Stale chip and banner**
    - While the server does not count the panel's reading fresh, a **stale** chip sits beside the online badge and a banner names the cause in the server's order, with the age of the reading on the server clock.
    - The verdict is `panelReadingFresh`: its `readbackFresh`, which the Core cards, the Battery tab and the Energy flow card read. The first cause is "last known offline in the EcoFlow cloud" with the last reading received.
  - **Cause: cloud replay**
    - "cloud replay detected" comes with the first repeated reading aged from `contentStaleSinceMs`, the frozen body's first sighting since the add-on started, not from the replayed copy's arrival. While the cloud goes back to old ones it is aged from `shownBodySinceMs`, the first arrival of the reading on the card (v1.225.0).
    - It is worded "… or earlier" (a restart during a replay re-stamps that sighting; a second body that froze in turn keeps it).
  - **Cause: no new reading**
    - "last known online in the EcoFlow cloud" with no new reading inside the 5-minute window (that age is read on the later of the server clock and the last quota plus 5 minutes, so a frame built just past the window, read on a 5 s tick still short of it, does not say "4m ago" beside "for more than 5 minutes").
    - "Last known" because a panel's `online` flag is the last status received: it stops changing while the device list cannot be fetched and while the list leaves the panel out.
  - **What stays on screen**
    - The banner's second line, on screen and not only in its tooltip (a touch display has no hover), says exactly what is blanked and what is kept (`PANEL_STALE_TAIL`).
    - The state figures (backup %, reserve, the nameplate kWh rows of the pool and of each slot, each slot's state of charge and temperature) stay, dimmed (`opacity-60`).
    - Backup %, reserve, slot state of charge and slot temperature carry the tooltip that each is the panel's latest reading on hand (`PANEL_STATE_STALE_TITLE`); each nameplate kWh row's tooltip opens with that sentence before its nameplate basis, and the pool's "Stored now (nameplate)" reads "Stored (nameplate)".
  - **What is blanked:** This panel's measured power readings (circuit, paired-circuit and slot watts) and both backup timers read "—"; circuit tiles lose their green and their load bar; the last-hour sparklines (backup %, panel load, each paired circuit, each slot's detail) give way to the note "panel reading not fresh". The charge limit and each slot's rated power are configured figures and stay.
  - **Slot badge and timer verdict:** A slot whose Core is listed offline reads "DPU telemetry stale · counted in the panel's last reading" (`SLOT_STALE_BADGE_LAST`) in place of "battery still counted". `backupTimerText` takes the panel's verdict as a required argument, so the card no longer shows a frozen discharge estimate while Home Assistant publishes both timer sensors as unknown (`publishReadiness` `panelLive`).
  - **Grid line: not known**
    - The grid line (`gridLineView`) reads "Grid: not known" when the server counts no grid only because presence is unknown (`presenceUnknown`).
    - It reads the same when the only evidence of absence is a panel's last reading not Grid OK (the declared-grid veto, its detail "last panel grid reading was not Grid OK").
    - Its tooltip is then the server's reason only when that reason marks the panel's reading "\(last reading…", a declared grid vetoed, and otherwise `GRID_LAST_READING_TITLE`. With no declaration the resolver's reason is its fallback "off-grid (no grid declared, no import)" or "grid entity reports not present (or unknown)".
    - For a panel last known online whose quota fetches fail it says what the panel "reports", present-tense verdicts a last reading cannot support.
  - **Grid line: off-grid**
    - "Off-grid (islanded)" needs a fresh panel reading not Grid OK or the grid entity reporting off (`entityAbsent`, a display-only flag `snapshotForClient` adds beside `liveGridBackstop`). `resolveGridBackstop` and Home Assistant's `off_grid` are unchanged. A server without that flag shows "No grid counted".
    - Its undeclared "off-grid (…)" reason, and a veto it does not mark as a last reading, give way to `GRID_COUNTED_ABSENT_TITLE`, true whenever the server counts no grid.
    - While the reading is not fresh, the islanded and standby lines replace their "running on battery + PV" / "battery/PV covering" detail with "panel reading not fresh".
  - **The circuit pop-up**
    - The circuit pop-up (`CircuitModal`, required prop `panelFresh`) then reads "Now" as "—" and adds one muted line: Peak, Average, Today and the charts are recorded history and hold no reading newer than the panel's last one received.
    - The card keeps only which tile opened it and looks the circuit up in each new view (`selectedCircuit`), so an open pop-up's "Now" is the current reading's figure, not the one from when it was opened.
  - **Two panels, accepted gaps**
    - Two panels: each card keys on its own panel's verdict; the Energy flow card freezes when any panel is not fresh. Accepted gaps: from 3 to 5 minutes after the panel's last quota the recorder no longer writes its rows (`heldSamples.ts` `RECORD_FRESH_MS`) while the server still counts the reading fresh.
    - So the last-hour sparklines can end up to about 5 minutes short of now with no cue. The recorder also writes a panel's rows while its last reading is under 3 minutes old whether or not the cloud lists it online.
    - So the pop-up's history is described as holding no reading newer than the last one received, not as ending at the last fresh one.
- **DpuCard** per Delta Pro Ultra — with a `viaShp2` fallback so a DPU with no reading of its own since the add-on started still shows the state the SHP2 reports over its wired link (battery %, metered power, and the last hour of both; the slot's temperature, hardware link and error code are on the panel card).
  - **A Core going offline:** A DPU that goes offline in the cloud while the add-on runs keeps its own last readings on the card instead; only the offline badge says so.
  - **Which slot is read**
    - Since v1.216.7 (`cards/cardText.ts`, run by `server/test/dpuCardPanelFallback.test.ts`), the slot is the listing `coreSlotFallbacks` picks.
    - First comes a Core in a connected slot at the listing `connectedSourceListings` picks: an online panel whose reading is fresh, then any online panel, then the house panel, then the lower serial, as the Battery tab reads it.
    - Only then comes a Core no panel lists as connected, at a slot that lists it unconnected, a panel with a fresh reading first. Before, the last panel listing a Core had won.
  - **Header note and headline**
    - With no direct projection but a panel slot, the header note reads "no direct telemetry · using SHP2 link" while that panel's reading is fresh (`dpuLinkNote`, `slotReadingFresh`, set from `batteryPanelModel.panelReadingFresh`; it read "direct WiFi down", a cause the add-on does not know) and "no direct telemetry · SHP2 reading not fresh" while it is not.
    - Then the headline state of charge reads "—" with a title (`dpuHeadlineSoc`), the slot row reads "Slot power · via SHP2" "—", and the two slot sparklines say "panel reading not fresh" (`slotSparkNote`) in place of the slot's recorded hour.
  - **The slot power row**
    - The telemetry grid gains one row with the slot's metered power (`slotFlowRow`) while the Core's own fields stay "—".
    - The row reads "Slot output · via SHP2" while the Core delivers into the panel, "Slot input · via SHP2" while the panel charges it, and "Slot power · via SHP2" at "—" without a reading. The pack line reads "Pack detail needs direct Core telemetry" (`packDetailMissing`).
    - The panel card blanks its own slot power and slot sparklines on the same verdict (v1.217.0, `shp2CardModel.slotView`).
  - **Sparklines**
    - The two sparklines (`charts/sparklineModel.ts` `dpuSparkSpecs`, run by `server/test/sparklineModel.test.ts`) are the Core's own `soc` and `total_out`, or without direct telemetry the slot's `src{n}_pct` and `src{n}_w`, the latter negated so output plots upward (the panel reports a delivering slot as negative).
    - Every sparkline is drawn on a time axis (a change-driven series is not evenly spaced), and a percent series spans at least `PERCENT_MIN_SPAN` (10) percentage points, centred on its data and kept inside 0–100.
  - **Maintenance window**
    - v1.197.0 — under its header stands the Core's maintenance window (`components/MaintenanceControl.tsx`).
    - **Shelve this Core's alarms…** opens the choice of 30 minutes, 1, 2 (the default) or 4 hours, an optional note (80 characters) and the list of what still sounds. **Confirm** posts `POST /api/maintenance`.
    - While a window is in force (the snapshot's `maintenance`), an amber strip reads `MAINTENANCE — alarms shelved until HH:MM (time left) · N held (C critical)` with **End now** (`POST /api/maintenance/end`, after a confirmation). An error from either call is shown under it.
- **ForecastCard** (lazy) — 24 h day-ahead forecast, `/api/forecast`. Its times (the projected-low tile, the chart's axis and tooltip) are written in the payload's `siteTimeZone` (v1.191.1, `siteTime.ts` `fmtLocaleIn`), not the browser's zone; without a zone none is shown.
  - **The restored display basis:** Its figures come from `cards/cardText.ts` `forecastView` (v1.195.0). A RESTORED display basis applies while connected home Cores are offline in the cloud and their own records restore them (`restoredCoreCount` > 0: offline Cores with a recorded PV history). The solar tile, the projected-low tile, the Outlook and the chart's solar area and SoC line then show it (`forecastPvWhNext24Display`, `hoursDisplay`, `minProjectedSocDisplay`: each offline Core's own recorded production).
  - **Badge and alarm-basis line**
    - A badge on the restored basis reads "Solar restored from N offline Cores' records". At a restart, while a Core the device list reports online has not sent its first reading (`homeBasisPending`), it reads "Solar from N Cores' records (first reading pending)".
    - Such a Core is restored from its records too, but it is not offline. Under the tiles stands the line "Runway alarm basis (panel-wired Cores the add-on has read since it started): X kWh solar, low Y%" (v1.218.0).
    - It read "reporting Cores only", while the alarm counts every panel-wired Core read since the start, reporting now or not. The chart has a dashed "Alarm-basis SoC" line. Before, with every Core dark, it read 0 kWh, a 0% low and "Tight": the alarm basis, with no Core reporting.
  - **What stays on alarm basis:** The runway alarm, the projected-dip and forecast-runtime alerts, the calendar's dip event and Home Assistant's projected-low sensors stay on the alarm basis. With no Core restored (every Core reporting, when the two bases are equal, or offline Cores with no PV history) the view is the alarm basis, as it is for a payload from an older server.
  - **No PV history**
    - With no PV history at all (`pvForecastUnavailable`) no restored badge is shown and, since v1.216.7 (`cards/forecastText.ts` `solarNotForecastReason`, run by `server/test/forecastSolarBasisText.test.ts`), solar is not forecast.
    - The solar tile reads "—" with "not evaluated · Cores not reporting" (the panel lists connected Cores and none feeds the alarm-basis model) or "not evaluated · no data yet". The badge reads "solar not forecast" in place of "cloud-aware" / "history only", and the chart draws no Solar series.
    - The caption reads "Solar not forecast — no Core PV history (Cores not reporting)" (or "Solar not forecast — no PV history") with the SoC integrated forward with no solar.
  - **Caption with solar forecast:** While solar is forecast the caption names the "equipment-tuned GHI response model" only when an hour shown is modelled (`anyModelledHour`), and otherwise the typical-day production scaled by the Open-Meteo cloud forecast.
  - **Times of SoC and low**
    - Each projected SoC is the state at the end of a one-hour step from the build, so the chart (`cards/forecastChart.ts` `forecastChartRows`) draws it at the hour's stamp plus `socShiftMs` (`generatedAt` + 1 h − the first hour's stamp, in (0, 1 h]; 0 for a payload without a build time), while solar and load stay on the stamp.
    - The projected-low tile and the tooltip print one decimal (`fmtProjectedSoc`); the tile's time is that shifted instant with weekday and minute (`lowAtLabel`), "at `<time>`", or "by `<time>` · end of the N-h window" for a low on the window's last hour and "by `<time>`" for a 0% low (`projectedLowTiming`, `projectedLowSub`).
    - The x-axis ticks fall on whole hours of the site zone, every 3 h between the first and the last (`charts/axisFormat.ts` `wholeHourTicks`, run by `server/test/axisTicks.test.ts`).
  - **Panel display basis (v1.218.0).** It applies while no home Core PV is in the window and no Core is counted (`solarNotForecastReason` 'cores'). A payload whose `panelSolar` was walked on this very forecast (`forecastTs` = `generatedAt`, the same hours; `forecastText.panelSolarShown`) is then shown instead of "Solar not forecast".
  - **Panel basis: figures, badges**
    - `forecastView` takes the solar tile, the typical day, the projected low, the Outlook and the chart's solar area and SoC line from that payload (`ForecastView.panel`). The badge reads "cloud-aware" (or "history only"), and a second badge reads "Solar from N days of the panel's readings" (`panelSolarBadge`: "1 day").
    - The second badge adds "… and the Cores' own records" when a slot's Core's own records stand in it, and "· readings from k of m slots" when a connected slot gave none.
    - It adds "· as of Dec 14" once the basis was last built on a day before the forecast's own (`basisDaysOld`).
  - **Panel basis: alarm line, caption**
    - The alarm-basis line and the dashed "Alarm-basis SoC" line are shown beside it (`ForecastView.alarmBeside`, as on the restored basis).
    - The caption names the panel's readings: a response fitted on them for the hours it covers and, for the others, their typical day, scaled by the cloud forecast where it covers the hour. With no fitted hour it is that typical day alone, and with no weather it is unscaled.
    - The caption also says the dashed line is the runway alarm's, which counts solar only from the panel-wired Cores the add-on has read since it started, of which there are none.
  - **When strings are as before:** `displaySolarReason` is null then; `solarNotForecastReason` keeps its meaning (no Core PV). With no `panelSolar` (an older server, null, another build, other hours), a Core counted, PV history in the window or the restored basis, every string is as before (`server/test/panelSolarText.test.ts`).
  - **The alarm basis (v1.220.0).**
  - While `alarmSolar.basis` is `panel` the payload's own figures are the panel's solar and the runway alarm counts them: the card shows the one series, with the same badge (`countedPanelBadge`) and caption, which then says "The runway alarm counts this solar" or, with a slot left out, that the figures shown are those of the slots counted and why (`leftOutText`), and no alarm-basis line.
  - The "Forecast basis: N of M home Cores reporting" badge is not shown.
  - **While that solar is not counted:** While it is not, the alarm-basis line ends with the reason (`whyText`), or, with no such line, a line of its own gives it; a forecast marked `homeBasisPending`, or one whose `alarmSolar.basis` is `panel`, is asked for again after a minute.
  - **Reserve kept for an outage:** The Reserve floor tile ("kept for an outage"), the dashed reserve line, the Outlook and the colour of the projected low go by the reserve kept for an outage, not by the panel's reading, which a charge of the add-on's raises for its window (v1.227.0).
- **Two TrendCharts** (lazy, recharts) — "Backup pool & panel load (24h)" and "DPU output & PV (24h)" (drawn only while a Core is online), each pulling `/api/history` per series over a 24 h / 60 s-bucket window.
  - **Gaps in a series**
    - The series are merged onto one timeline by `charts/trendMerge.ts` (v1.188.1, run by `server/test/trendMergeGaps.test.ts`): a series' last value is carried only between two of its own points no more than `trendGapMs(bucket)` apart (10 min, or two buckets) and for at most that long after its newest point.
    - Inside a longer gap it is null, a null row is placed just inside the gap, and the Areas draw nulls as breaks (no `connectNulls`). A device with no rows (offline in the EcoFlow cloud, so the recorder wrote nothing) therefore shows a break, not its last reading painted flat.
  - **Window edge and ticks**
    - Since v1.216.7 each series is fetched from one gap (`trendGapMs`) before the window, and `clipSeriesToWindow` carries the last point before the window onto its start when the series' first point inside the window is no further than that gap from it, then drops the earlier points, so a series restated every few minutes (Backup %) starts at the window's edge.
    - A window of 6 h or more is ticked on whole hours of the browser's zone, every 3 h (`wholeHourTicks`).
- **Other devices** grid — `SmallDeviceCard` for anything that isn't the SHP2 or a DPU (UPS, EVSE, etc.), online-first.
- **Overview digest** — a compact `AdvancedInsightsCard` filtered to `['model-fit', 'self-consumption', 'incidents']`: model-fit R² trust scorecard, 7-day self-consumption, and clustered incidents.
  - **When the tiles are drawn:** The incidents block is **empty-by-design on a healthy fleet** and then simply doesn't render; the other two are drawn as soon as their report is there. Since v1.216.7 the tiles come from `cards/insightsText.ts` (run by `server/test/insightsDigestText.test.ts`).
  - **Self-consumption**
    - In Self-consumption, these figures are integrated from the Cores' own telemetry: PV gen, PV to battery (it read "To battery"), Bat discharge and Direct use. They carry "partial · N of M Cores reporting" while the server flags its coverage partial (`homeDpusCoveragePartial`).
    - They read "—" / "not evaluated · Cores not reporting" when, besides, no Core reports and nothing was integrated. Either caption names the panel listing no connected Cores where that is the case.
    - Load, Grid import and Solar fraction (captioned "load not from grid") are the panel's meters and keep their readings. The "PV to battery" tooltip says the split takes off the grid import beyond the load, from the panel's grid reading or, without a trusted one, the Cores' own AC input.
  - **Model-fit:** A null model-fit R² shows "—" with its reason: "not evaluated · Cores not reporting" while the panel lists Cores and none reports, otherwise "no pack has a fade fit", "under 5 scored days, or no spread" or "no pack has a temperature fit".

#### 1.4 Solar tab (`SolarPanel.tsx`)

Live PV surface. Summary tiles ("Producing now" split HV/LV, HV/LV channel counts), a **FlowDiagram** of DPUs → arrays → panels, per-DPU `DpuSolarCard`s, an area PV history chart, one area per online Core and not stacked (recharts `AreaChart` over merged `/api/history` series).

- **Strings and start of day:** Each Core's strings come from `/api/site` (`PV_STRINGS`, with an override per panel slot or Core name; `siteFacts.ts` `stringsFor`); until it answers, and with the option unset, every panel-bound Core has a 10-panel high-voltage and a 4-panel low-voltage string of 400 W. "Today" (the history query and the Today tile) starts at the site's midnight.
- **Tiles with no Core reporting**
  - The tiles, chart and flow built from the Cores' own telemetry say when they were not evaluated (`pages/solarPanelText.ts`, v1.216.7, run by `server/test/solarDisplayTruth.test.ts`).
  - While no Core with a solar array reports directly (`equippedOnline` 0: the array Cores online with a projection), "Producing now" shows the panel's live slot PV when it serves one (`panelPvNow`). That is the Energy flow's Solar figure while no Core is drawn on its own meter.
  - It is captioned "via panel" (with "· N of M Cores" when it covers fewer) and "· no HV / LV split". Otherwise "Producing now" reads "—" / "not evaluated · Cores not reporting". "Peak today" is not evaluated (the tab fetches no history of the panel's slot PV).
- **Tiles with some Cores reporting**
  - With some array Cores reporting, "Producing now" is their sum and adds "· N of M Cores".
  - "Peak today" adds "· N of M Cores" when N, the array Cores with a point in the peak's bucket of the last good `pv_total` history read (`peakReadOf`, stored with the peak; `peakOfRead` leaves out a bench spare), is under M, whether or not every array Core reports now.
  - Before any read, or after a read that summed no array Core, it reads "—" with no caption, and a read that found no PV reads "no peak yet".
- **Production chart and flow**
  - A line says the production chart is drawn from each Core's own PV readings (and, when the day's solar has a part read at the panel, that the Today total includes the panel's readings), and the chart itself is drawn only while some Core is online with a projection (an online bench spare's series still draws).
  - A flow diagram with no row drawn says each row needs a Core's own PV telemetry.
- **Takeaway and channel captions:** And the "Solar forecast & diagnostics" takeaway says a section missing below was not evaluated, not a clean result. The HV / LV channel captions count the array Cores without direct telemetry as "N Cores not reporting" (they said "N offline").

Then the diagnostic cards:

- **SolarResponseCard** — forecast-vs-actual response (`/api/forecast`). Since v1.216.7 (`cards/solarResponseText.ts`) its header gives the fit's own PV span ("N days of PV", `solarModel.historyDays`), not the forecast's `historyDays` (the longer of the PV and load histories); with no array Core reporting, the empty state reads "Not evaluated · Cores not reporting — the response is fitted from each Core's own PV output paired with sunlight data." and the preliminary caveat says no new pairs are being added.
- **CurtailmentCard** — clipping/curtailment (`/api/curtailment`).
  - **Live state**
    - Since v1.216.7 (`cards/curtailmentText.ts` `curtailmentView`) the live state (the badge, the "SoC …, PV …, load …" line, the active body) is not evaluated in two cases. They are the server's stub (`inactiveReason` `no-home-dpus` or `no-shp2`), and while no array Core reports (the tab passes its count).
    - A neutral "not evaluated" badge and a not-evaluated caption then stand in place of the live line, where a green "not curtailing" stood over zeros.
  - **Totals and histogram:** The totals (Today lost, Past 7d lost, Hours seen) and the hour-of-day histogram are withheld together ("—", not evaluated) on the stub or when `basisComplete` is false; otherwise they stay while no Core reports, marked "recorded hours only · Cores not reporting". The badge is green or amber only when both are evaluated.
- **ForecastDetail** — the deep day-ahead breakdown (`/api/forecast`).
  - **Info popover**
    - Its info popover (`cards/cardText.ts` `forecastInfoText`, v1.216.7) names the equipment-tuned response model only for the hours the Source column marks "model" (on the restored basis, the model "refitted with the restored Cores' own recorded production").
    - Every other hour's PV is "based on your typical-day production" (every hour also carries the forecast's PV bias correction), scaled by the cloud forecast where it covers the hour, and with no weather on hand there is no cloud scaling.
  - **Site time:** Its hourly projection rows carry the site hour in the payload's `siteTimeZone` (v1.191.1, `cards/forecastText.ts` `tsHourIn`), the hour the learned response table's rows and the server's own forecast text use; it read the browser's clock. Without a zone the row label is "—". The projected-low tile and the runtime note label the low through `lowAtLabel` (v1.216.7: weekday, hour and minute in the same zone); without a zone they name no time.
  - **Restored basis:** Its tiles, runtime note and hourly rows read `forecastView` as the ForecastCard does (v1.195.0). On the restored basis it carries the same badge, the alarm-basis line under the runtime note, and an "Alarm-basis SoC" column in the hourly table. Each row's "model" / "typical" source badge is then the restored model's (`hoursDisplay[].modelled`), not the alarm model's, which with every Core dark reads "typical" in every hour.
  - **Projected low and runtime note**
    - Since v1.216.7 it shares the dashboard card's rules (`cards/forecastText.ts`): the projected low in one decimal at its shifted instant with weekday and minute, "by …" for a last-hour or 0% low.
    - The runtime note (`forecastRuntimeNote`) leads "With no solar counted" while solar is not forecast and names no cause otherwise (v1.218.0; it read "Consumption outpaces solar"). It names the end of the window for a last-hour low.
    - The hourly table's SoC header names the instant its values apply to (`projectedSocHeader`, "Proj. SoC (hour + N min)").
  - **No PV forecast**
    - With no PV forecast the badge reads "solar not forecast" (else "cloud-aware" / "typical-day fallback"), and the takeaway says solar is not forecast and the load is projected with no solar.
    - The solar and typical-solar tiles carry the not-evaluated caption, and the hour rows print no PV figure and their Source badge reads "none".
    - The learned-model takeaway with no fitted pair, and the orientation and soiling lines where nothing was inferred, lead "Not evaluated · Cores not reporting" (or "Not evaluated · no data yet").
    - The line in place of the coefficient table says there is no response model and no typical-day curve to fall back to.
  - **Panel display basis**
    - On the panel display basis (v1.218.0, above) the card shows its figures with the "Solar from N days of the panel's readings" badge, the alarm-basis line and the "Alarm-basis SoC" column. Each hour's Source badge is the panel basis's own flag.
    - The info popover says the solar is rebuilt from the panel's readings of each slot's solar over the last 30 days. Once the day the basis was last built is an earlier one, it says over the 30 days before that day, named.
    - The days used passed the add-on's checks, among them a 7-day energy balance and a daily solar total. The solar is also rebuilt from a slot's Core's own records where they stand in it.
  - **The popover also says:** That the response model below is fitted on the connected Cores' own PV, none of it in the window. That the fitted hours can read low when the response was fitted in part on hours that miss a slot (`panelWords`). And that the runway alarm counts none of it (v1.220.0: that it counts this solar, on the alarm basis).
  - **Learned-model card**
    - The learned-model card stays the Cores' own fit: its not-fitted takeaway, the line in place of the coefficient table, and the orientation and soiling lines name the Cores' own PV.
    - The takeaway and the line in place of the table also say what the forecast above uses (`panelForecastSentence`: a response fitted on the panel's readings for the hours marked "model" only when one is; the typical-day production of the panel's readings, scaled by the cloud forecast only with weather; and a slot's Core's own records where they stand in the basis).
- **AdvancedInsightsCard** filtered to `['forecast-skill', 'weather-ensemble', 'equipment-health', 'shade', 'soiling-decomposition', 'string-mismatch']`. Ambient-thermal is on the Battery tab.

Producing/idle/no-sun/fault status labels classify each array.

#### 1.5 Battery tab (`ThermalPanel.tsx`, internal `thermal`)

Fleet thermal + per-pack detail. A **SummaryStrip** (Avg SoC, Avg SoH, capacity, hottest pack, worst cell spread, cells balancing).

- **Pack detail and color bands:** A selectable per-pack **PackDetail** pane exposing every BMS reading: SoC, runtime, representative/cell-max/cell-min/board/shunt/MOS-max temps, pack voltage, open-circuit voltage, cell mean, plus **per-cell temperature and voltage sensor grids** (32 cells). Color banding thresholds are labeled inline (SoC `<25% / 25–50% / ≥50%`; SoH `<75% / 75–85% / 85–95% / ≥95%`; cell imbalance `≤5 / ≤20 / ≤50 / >50 mV`).
- **Summary tiles**
  - Since v1.216.7 the tab's display decisions are pure (`pages/batteryPanelModel.ts`, run by `server/test/batteryTabTruth.test.ts`).
  - The capacity tile reads "Nameplate capacity" when its figure is the panel's `backupFullCapWh` (its tooltip: the add-on's pool figures use the packs' measured full-charge capacity where one is known), "Capacity" for the reporting packs' summed full-charge capacity without one, and "—" with neither.
  - With no pack reporting, Avg SoH, Hottest pack, Worst cell spread and Cells balancing show "—" with "not evaluated · Cores not reporting" (or "not evaluated · no data yet" while Cores report).
- **Fleet pack matrix**
  - In the **Fleet pack matrix** a cloud-offline Core that a panel lists in a connected slot is headed "cloud offline" and "via SHP2 · slot N · X%" under an amber dot, undimmed.
  - The listing panel's name stands in place of SHP2 when it is not the house panel, and the slot's state of charge is shown while that panel's reading is fresh. An offline Core no panel lists reads "offline".
  - The column's tooltip says the Core is offline in the cloud and, where its pack cells are drawn (a projection kept from earlier in this run), that the dimmed cells show the latest pack telemetry received from it.
- **SHP2 battery temps**
  - The **SHP2 EMS battery temps** tiles are the house panel's own readings. They are dimmed with a "stale" chip only when that panel's reading is not fresh (`panelReadingFresh`: the server's `readbackFresh`; the panel card flags the same verdict since v1.217.0).
  - A slot whose Core is offline in the cloud (`dpuStale`) adds the note "Core offline in cloud · panel reading" (its tooltip: the battery is still wired and counted in the panel's pool). They had gone stale with the Core's cloud flag.
- **Temperature tile colors**
  - Since v1.219.0 a tile whose slot holds no Core listed online, or one whose readings have not changed for 5 minutes (`dpuFrozen`) or carry no pack temperature, takes the cell band's warm, hot and critical colors at the 90, 99 and 117 °F lines of the panel-slot temperature alarm (`slotTempPlate`, on the whole °C).
  - Any other tile, and any reading under 90 °F, keeps the cell band. A line under the tiles gives the three lines and when they apply.
- **Cards below:** Below: **DegradationCard** (`/api/degradation` + `/api/round-trip-efficiency`) and an `AdvancedInsightsCard` filtered to `['ambient-thermal', 'thermal-events', 'internal-resistance', 'charge-curve']` (equipment-health is on the Solar tab). With no home Core reporting (v1.216.7), the "Battery projection & diagnostics" takeaway says the cards read the listed packs' recorded telemetry, or that they were not evaluated when no pack is listed.
- **DegradationCard and internal resistance**
  - The DegradationCard (`cards/degradationText.ts`) captions an empty round-trip window and a missing fleet capacity "not evaluated · Cores not reporting" (a window with data keeps its figure), and with no pack listed its projection tiles and takeaway say not evaluated and the line in place of the pack table reads "No battery packs reporting: no Core reports its own telemetry.".
  - The internal-resistance section's "No usable V/A history yet." reads "not evaluated · Cores not reporting" when its report lists no device or the panel lists Cores and none reports (`irNoHistoryText`).

#### 1.6 Strategy tab (`StrategyPanel.tsx`)

SHP2 dispatch strategy of the house panel (`findHousePanel`, v1.185.0), read from its projection only while that panel is online; otherwise the tab shows the NightChargeCard (v1.231.0: a charge that is armed or under way, and its Cancel, do not end with the panel's connection), a "SHP2 not available" card and the predictive strip. With the panel online, top to bottom:

- **NightChargeCard** — titled "Night-charge plan" (the plan is for the tariff's next cheap window): the plan from `/api/night-charge/status`, with the cancel button in every shape the card takes (§15.9), and a read-only section for the winter mid-day charge computed in preview (`middayShadow`, `middayShadowPreview`).
  - **An armed daytime charge**
    - With `ARB_COST_WINDOW` on `super_off_peak` (v1.228.0) an armed daytime charge is in the banner by its name ("Tuesday 10am–3pm charge armed: to ~90%, ~12.1 kWh expected — reserve → 50% at 10:00.") with its Cancel, the night left without a charge is said first (`standDownLead`), and an evening that keeps tonight's charge says why in that section.
    - Its clock times (the window, the cancel deadline, the mid-day preview) are written in the payload's `siteTimeZone`.
  - **The readiness line:** Since v1.216.7 (`cards/nightChargeText.ts`, run by `server/test/nightChargeWriteNote.test.ts`) a line under the title gives the readiness gate's reasons in the server's own words ("Write readiness blocked: …", or "Write readiness learning: …" while the gate is learning, `readinessReasonText`) whenever the gate is not READY and the payload carries reasons.
  - **The write-mode note**
    - In supervised and auto mode the write-mode note (`writeModeNote`) names the mode the actuator runs. That is "Auto write mode, in effect supervised (write readiness not met)", or "(no write-readiness verdict)", until the gate's `writeReady` (`effectiveWriteMode`, equal to the server's `effectiveActuationMode` on the same two inputs).
    - The note also names every panel write a charge night may make. One is the reserve, raised to the night's target only when it reads under it (one bounded value, re-sent if it does not read back, the prior reserve restored afterwards).
    - And, only on a night a force-charge rides and once the reserve reads the target, the panel's force-charge ceiling (restored afterwards) and Charge Now on the panel's connected slots in its backup pool, switched off by the window close at the latest. It had described the reserve write alone.
    - In advisory mode the note still says the add-on never charges the battery itself.
  - **The banner after a write:** The banner says "raised" and "restored" only once the panel has read the value back; until then the reserve write "has not read back" and the restore was "sent" (v1.228.1). A charge whose write never went, or was never confirmed, is said in place of the plan's figure (`neverHeldLead`, v1.227.0).
- The predictive strip — `AdvancedInsightsCard` filtered to `['ev-window', 'nws']` (EV-charging window prediction + NWS weather alerts).
- A **Maintenance** block (v1.135.0) with `DbExportButton`: the published database copy and its age (`/api/db-export`).
- The live SHP2 state: tiles for mid-priority discharge floor SoC, backup reserve SoC (+enabled), solar backup reserve SoC, and raw SHP2 mode codes (smart-backup mode, backup mode, overload mode).
  - **Circuits and time task:** A **circuit-priority ranking** (`PriorityRow` per paired circuit, ranked). A **charge time-task** panel (task type, repeat mode, charge ceiling/floor SoC, charge watts) with a **DayTimeline** of charge windows and a "now" marker on the site clock (`useSiteTimeZone`; hidden until the zone is known).
  - **The caption under the timeline** (`pages/strategyText.ts` `scheduleCaption`, v1.216.7) lists "Active windows" only while the task is enabled and its time-range gate is on (`scheduleActing`), and otherwise "Configured windows" with what stops them ("task disabled", "time-range gate disabled"), the timeline then drawn dimmed; it had called the windows active on the gate alone.

#### 1.7 Alerts tab (`AlertsPanel.tsx`)

Uses a `SubNav` pill (`components/SubNav.tsx`) with four sub-views:

| Sub-view | Content |
|---|---|
| **Active** | Live threshold alerts, grouped, with `SubjectBoxes` breakdown and a low/medium/high/critical count tile row. |
| **Learned** | Model-driven detections (`source === 'learned'`): "Anomalies" (peer comparison & self-baseline) and "Forecasts" (runtime/degradation/day-ahead), each rendering the detection's statistical `facts`. Marked as *not* fixed-threshold rules. |
| **Cleared** | Cleared-alert history from `/api/alerts/history`: a window of the ledger (the last 7 days unless the operator picks 30 or 90 days, or All), newest first, each row the fields the table renders (`ClearedHistoryRow`, mirrored from the server's `clearedHistory.ts`; the view's pure parts in `pages/clearedHistoryModel.ts`, tested beside the server module in `server/test/clearedHistoryWeb.test.ts`). More below the table. |
| **Alert Settings** | Hosts the **Alert Console** panel (see below). |

**More on Cleared:**

- **Refresh and worsened rows:** The 30 s refresh re-fetches the current window only, and the caption gives the rows listed against the ledger's total. A row whose episode grew worse than its first reading says when and in what words under its own (`peakLine`: "Reached Critical 9h ago: …", from the row's `peakAs`, v1.227.0).
- **Page size and filter:** `CLEARED_PAGE_ROWS` (200) rows render before a "Show more" button. A `ClearedFilter` sub-nav keeps All / Critical+High.

The Learned view's header carries a `PredictiveBadge`; no row does. An Active row with `annunciate: false` carries a muted badge: **silenced**, or (v1.197.0) **shelved — maintenance until HH:MM** (site-local) when a maintenance window holds it (`shelvedUntilMs`). The three buttons under an Active row, Real, False and Failed (`AlertOutcomeButtons`), record a verdict for the learning loop (chapter 9): they acknowledge nothing, which is the red block's button (section 1.3), and mute nothing.

#### 1.8 Alert Console (`pages/AlertConsolePanel.tsx`)

The unified alarm-audio administration surface (v0.19.0), hosted inside the Alerts → Settings sub-view. It manages **three independent state objects**, each bound to its own endpoint and replaced wholesale on its own PUT (never merged, so one section can't clobber another):

- **`settings`** ← `GET/PUT /api/alert-settings` — per-ISA-priority on/off switches (with a Critical-silence confirmation dialog).
- **`data`** ← `GET/PUT /api/chimes` + `/api/chime-config` — tone-level assignments, uploaded `.wav` tone library, built-in tones.
- **`bcastCfg`** ← `GET/PUT /api/broadcast/config` — the broadcast master (audible on/off, override-vs-env-baseline; the answer names the volume, which is not set here, v1.57.0).

**LAYOUT — one block per alert category (v1.60.0).** The page was previously organised by FUNCTION, which scattered a single severity's enable switch, tone and spoken preview across three separate cards. It is now:

1. **Global, above** — broadcast master (enable, override-vs-env-baseline disclosure, warns when off) and the Critical-silenced banner. **v1.61.0 removed the global preview-target toggle**: it was a MODE — set it to speakers once, forget, then press Preview on another card and get an unintended house-wide broadcast. Each category now carries its own **▶ In browser** and **▶ On speakers** buttons, so the click names its destination.
2. **One card per rung**, in `data.levels` order (critical → high → medium → low → clear), each carrying that category's badge/label/ISA/response/description, enable switch, tone `<select>` + tone preview, spoken `Preview ▶` + status, and the resulting "Will announce: …" text.
3. **Global, below** — the uploaded tone library (upload/list/delete, with the "in use:" cross-reference). **v1.61.0 removed the built-in tone audition grid**; the built-ins remain in every category's tone `<optgroup>`, and are auditioned in place with that category's **▶ Preview tone** button. One fewer place tones live.

**The 4-vs-5 asymmetry is explicit, not smoothed over.** Tone assignment is per **rung** (five, `clear` included; driven by `data.levels`).

- **The enable switch** is per **priority** (four; driven by `ALARM_PRIORITY_ORDER` and `settings.priorityEnabled`); there is no `priorityEnabled.clear`, so the all-clear card has no enable switch and says why.
- **The spoken preview** is per **rung** since v1.186.4: `POST /api/alert-preview` accepts `clear`, which speaks the recovery broadcast's words (`ALL_CLEAR_MESSAGE`, shared with `buildAlertMessage('green')`) over the all-clear tone, marked as a preview (`ALL_CLEAR_PREVIEW_MESSAGE`) so it is never the real recovery's exact audio. A priority card whose settings failed to load still withholds the spoken preview.
- **Tone button:** The per-card tone button is labelled **▶ Tone in browser** (v1.186.4): it plays the bare tone in the browser only; the speakers hear a tone through **▶ On speakers** (tone + spoken message).

Tone choices per rung are the rung klaxon (`KLAXON_FILE` in `web/src/alarmLevels.ts`, mirroring the server's `KLAXON_FOR_LEVEL`, served from `audio/<file>.wav`; the mirror is pinned by `test/alarmLevelWebMirror.test.ts`), a named built-in tone, or an uploaded custom tone — each previewable in-browser via a HEAD precheck that distinguishes a missing file from an autoplay block. A bad/deleted tone falls back to the rung klaxon **server-side** — an alarm is never silenced by a missing file.

**Error placement.** Page-level failures (upload, delete, broadcast master, library preview) render in the header. A failure that belongs to one category — a failed enable-toggle PUT, a failed tone assignment, a missing tone file — renders on that category's card, next to the control that raised it.

**Category colours (v1.187.8).** Each category card is framed in its rung's colour (critical red, high orange, medium amber, low blue, all-clear green — `ACCENT_BY_TOKEN.ring`), the Critical-silenced banner is framed and tinted red, and the Critical-silence dialog is framed red.

- **Until v1.187.8** none of these rendered: `index.css` emits its hand-written `.card` class (`bg-panel border-line p-4 …`) after Tailwind's generated utilities, so at equal specificity `.card`'s seam colour and panel face overrode a `border-bad/45` or `bg-bad/10` on the same element, and every one of these cards drew the neutral seam on the panel face in both themes.
- **The important modifier:** The colour utilities on a `.card` now carry Tailwind's `!` (important) modifier, which wins regardless of order; `.card` itself is unchanged, and so is every card without one. The same rule holds for any utility that sets something `.card` sets — border colour, background, padding, radius, shadow, position: on a `.card` it needs `!`.

#### 1.9 Glossary tooltips

`web/src/glossary.ts` defines a `GLOSSARY` map (`def('soc|state of charge', '…')`, ~150 terms across battery/power-flow/MPPT/forecast domains) and `installGlossaryTooltips()`, mounted once in `App.tsx`. Rather than hand-adding `title=` to every label, a `MutationObserver` walks the DOM, finds **text-only leaf elements** (non-SVG) whose normalized text matches a glossary key, and sets their `title`. New pages/components are covered automatically. Rescans are throttled to at most one per `RESCAN_THROTTLE_MS = 1000` (trailing-guaranteed), so the ~30 childList mutations/sec from the live re-render don't thrash it. `normalize()` drops a trailing `· …` or `( …)` and lowercases before lookup.

#### 1.10 Themes

`web/src/theme.ts` + `ThemeToggle`. Two themes, switched via a header pill and persisted to `localStorage`:

- **Default** — "Light industrial HMI / control-room palette".
- **High Contrast** — "High-contrast dark palette — deep navy + cyan + amber accents" (lazy-loads its Google Fonts on first selection).

The palette itself lives in CSS variables under `[data-theme="..."]` selectors in `index.css`; `applyTheme` sets the attribute. Tailwind's colour utilities read the same triples (`@theme inline reference`, §1 intro). recharts needs literal color strings (Tailwind classes can't reach it), so `UI`/`CHART`/`HUES`/`SERIES_PALETTE` are **Proxies** that resolve the current theme's CSS variable (a space-separated `R G B` triple → hex) on every access, so charts re-color on theme toggle through React's normal re-render.

#### 1.11 PWA + Ingress

- **Manifest** (`web/public/manifest.webmanifest`) — `name: "Power"`, `display: standalone`, `theme_color: #0b1014`, single maskable SVG icon. Plus `apple-mobile-web-app-capable` meta so it installs to the iOS home screen as "Power" (`apple-mobile-web-app-title`).
- **Service worker** (`web/public/sw.js`, cache `ecoflow-panel-v0.11.2`) — **never** caches `/api/*` or `/ws` (matched anywhere in the path so it works under ingress too); the HTML document is **network-first** (so a redeploy's new content-hashed bundles are always found — fixes the Safari white-screen after redeploy); content-hashed JS/CSS/img/fonts are **stale-while-revalidate** (immutable). Registered with a relative path so it resolves under both LAN and ingress.
- **HA Ingress** — `config.yaml` sets `ingress: true`, `ingress_port: 8787`. The Supervisor reverse-proxies the panel into HA's session as a sidebar item titled **Power** (icon `mdi:home-battery`). Because `api.ts` builds all URLs relative to `baseDir()`, the SPA, its WS, and its service worker all work behind the `/api/hassio_ingress/<token>/` prefix without change. Direct LAN access on `:8787` still works simultaneously.

---

### 2. Control-room TUI (SSH + browser)

A SCADA/power-plant-styled terminal UI. The per-session render/input state machine (`server/src/console/session.ts`, class `TuiSession`) is **transport-agnostic** and is driven by two front ends that share it plus the same refreshed data caches (`dataProvider.ts` — energy totals, day-ahead forecast, degradation):

- **SSH** (`console/server.ts`) on **:2323** — the `ssh2` library inside the Node process, behind a plain `node:net` server that owns TCP.
  - **How sockets are handled:** That server applies the connection caps, TCP keep-alive, the idle reclaim and the login grace, then hands each socket to ssh2 (`injectSocket`). Because ssh2 reports a connection only after the client's version line, sockets are paired with connections by peer address and port.
  - **Login:** Logins are password only, against `TUI_USERNAME` / `TUI_PASSWORD` (`verifyConsoleCredentials`, the login card's constant-time compare); the session opens already authenticated (`preAuthenticated`), enters the alt-screen buffer and renders at 1 Hz.
  - **Terminal size and input**
    - One terminal per connection: the pty request gives the initial size (80×24 without one) and `window-change` resizes it through the `naws` event the browser console uses.
    - The session holds both to 60–200 columns × 16–80 rows whatever the request's 32-bit cols and rows say, since the renderer allocates a line per row on every 1 Hz frame. Exec, subsystems (sftp) and port forwarding are refused.
    - `parseInput()` turns the terminal's bytes into `InputEvent`s (arrows via CSI/SS3, CR/LF, Ctrl-C, Tab, Backspace/DEL, printable ASCII), holding back an incomplete trailing sequence; it strips no telnet IAC any more.
  - **Host key**
    - The ed25519 host key is generated on first start at `/data/ssh_host_ed25519_key` (0600, written through a rename). A generated key that does not parse back is discarded and another generated, up to 8, because ssh2 1.17.0 drops a leading zero byte from 1 public key in 256.
    - The key is reused afterwards and replaced with a warning if it does not parse. Its SHA256 fingerprint is on the startup log line at every start.
  - **Connection log:** Accept and teardown are logged, teardown with the session duration and the remaining active count.
- **Browser web terminal** (`console/wsConsole.ts`) at **`/console`** on `:8787` — serves a self-contained xterm.js page over a WebSocket (`/console/ws`), vendoring `xterm.js`/`xterm.css` from `node_modules` (no CDN). Suitable for an HA `panel_iframe` at `http://<host>:8787/console`.

#### 2.1 How to connect

```
ssh -p 2323 <user>@<host>       # <user> is TUI_USERNAME (operator when empty)
```

Gated by `SSH_ENABLED` (bare-env default on; the SHIPPED add-on options default is `SSH_ENABLED: false` — enable it in the add-on configuration). The deprecated `TELNET_ENABLED` / `TELNET_PORT` aliases were removed in v1.191.6; `resolveSshConfig` (`config.ts`) reads the `SSH_*` options only. Host defaults to `::` (`SSH_HOST`), port to `2323` (`SSH_PORT`), the host key to `/data/ssh_host_ed25519_key` (`SSH_HOST_KEY`); the run script exports all four. The first connection shows the host key fingerprint, which is on the add-on's startup log line. The browser variant needs no client — open `/console`.

With no `TUI_PASSWORD` the SSH console **refuses every login**, and the log says why once per connection — an SSH port that admits anyone would only look safer than the telnet port it replaced — while the browser console opens straight in: read-only telemetry meant for a trusted LAN.

- **Password and origin check:** Setting `TUI_PASSWORD` is the login on both (§2.3). The `/console/ws` upgrade rejects a cross-origin `Origin`, accepting same-origin, LAN, and missing-Origin.
- **Remote access:** The blanket `*.ui.nabu.casa` match was **removed in v1.47.3** as a CSWSH hole — a wildcard would let any HA Cloud tenant pass a gate that is not same-origin-protected. Remote access is via HA ingress (auth-gated) or an exact-match `TUI_TRUSTED_ORIGINS` entry.

#### 2.2 Hardening (DoS guards)

Both transports cap concurrency and reap idle sessions so a LAN flood can't spawn unbounded 1 Hz render timers on the single-threaded event loop:

- SSH: `MAX_SSH_CONNS = 16` and `MAX_SSH_CONNS_PER_IP = 4` (over-cap connections get a banner and close; a refused socket is destroyed after `REFUSE_LINGER_MS = 1 s` unless the peer closes first), `SSH_IDLE_TIMEOUT_MS = 5 min` of nothing RECEIVED (the 1 Hz redraw never keeps a dead peer alive), `SSH_KEEPALIVE_MS = 60 s` TCP keep-alive on every connection, and `SSH_AUTH_GRACE_MS = 2 min` for a connection that has not logged in (a client sending keep-alives cannot park at the password prompt). Inbound buffer capped at 4096 bytes.
- WS console: parity `MAX_WS_SESSIONS` / `WS_IDLE_TIMEOUT_MS` + `maxPayload`-bounded frames, with no cap per address. The page sends a ping every 60 s, which counts as activity once the session is past the login: a page left open stays connected, one left at the sign-on screen is closed after 5 minutes and connects again.

#### 2.3 Operator login (v1.46.0)

When a console password is configured (`TUI_PASSWORD` option, non-empty), the SSH transport checks it at the protocol
level (password authentication; the `none` method is told to try a password) and every `/console` session starts at a
sign-on screen (`console/login.ts`; the SSH transport never draws it).

- **The sign-on screen**
  - Since v1.191.5 the screen is a framed **SIGN ON** panel in the manner of a 1980s business terminal: dot-leader
    labels (`User ID`, `Password`) beside a fixed three-row box per field.
  - The panel is placed by its own fixed width (52 columns, narrower only on a narrower terminal), so typing never moves
    it; a value too long for its box shows its tail, and a rejected attempt is reported on a line below the panel.
  - On a terminal of 26 rows or more the POWER banner, in the console brand's pseudo-LCD lettering, sits above it with
    the subtitle **PLANT STATUS SYSTEM** (v1.191.6).
- **Username and input:** `TUI_USERNAME` defaults to `operator` when left empty. The card's input state machine lives in
  the transport-agnostic session driver: printable keys type into the active field (password echoes masked), backspace
  edits, TAB switches fields, ENTER advances username → password → verify.
- **Comparison and attempt limits**
  - Credential comparison is constant-time on both paths (`verifyConsoleCredentials`: fixed-length buffers through
    `timingSafeEqual`, both compares always evaluated, so neither content nor length nor which field was wrong leaks).
  - Brute-force is bounded twice: three failed attempts end the connection, and a per-address sliding-window throttle
    (10 failures per 10 minutes from one address) refuses that address's logins outright while saturated, the right
    password included (verifying it would hand the address an oracle); a login that succeeds clears its address.
- **Which address is counted**
  - Both transports count under the peer's socket address — the SSH server its connection's, the browser card the raw
    `remoteAddress` (never a forwarded header a client could choose) — and an IPv4 peer of the dual-stack listener
    (`::ffff:a.b.c.d`) shares the plain address's window, so one host spends one budget over either transport.
  - Browser sessions that arrive through Home Assistant Ingress all reach the add-on from the Supervisor's address
    (`isSupervisorSource`, `auth.ts`), so they share one window among themselves, which no LAN host's failures can
    saturate. At most `AUTH_THROTTLE_MAX_PEERS = 4096` addresses are kept; beyond that the oldest entry is dropped.
- **Until 1.190.0** the window was one for every connection (v1.46.0), so ten failures from one LAN host
  refused every other host's correct password for the rest of the ten minutes.
- **Logging, keys, no password:** Usernames are never logged. `q` does not quit at the card (it is a legitimate
  credential character); `Ctrl-C` always disconnects. With no password configured the browser session opens straight
  into the console — its login layer is opt-in, LAN-level access control — and the SSH console refuses every login.

#### 2.4 The console (`console/plant/`)

v1.46.0 consolidates the TUI to a **single interface**: the v0.9.13 mode
chooser and the legacy Summary console (`console/screens.ts`) are removed, so
every connection lands in the same SCADA-style console, there is one theme to
maintain, and the full terminal is spent on the console itself.

Every screen is a body above the footer hotkey legend (`plant/index.ts`
`renderPlant`).

- **Status header and alarm banner:** The CONSOLE screen opens with the status
  header (the station label, the site date and time, `UP` uptime, `MODE` —
  ISLANDED / GRID IMPORT / GRID STANDBY — and the `OPR` seat) and the alarm
  banner: the highest-priority active alarm (4-tier ISA-18.2/IEC-62682 priority,
  ties in list order) stamped with the snapshot time, and a count per priority.
- **The station label** reads `POWER · SITE 01 · GRID-TIED
  PLANT` while the grid resolver sees a grid and `OFF-GRID PLANT` while islanded
  (`plant/console.ts`, v1.191.0; it read OFF-GRID PLANT on every plant).
- **Changing screens:** `PLANT_SCREENS` (`plant/types.ts`), selected with digits **1–6**; **TAB**
  cycles to the next screen. `Q`/`Ctrl-C` disconnects.

| Key | Id | Label | Content |
|---|---|---|---|
| 1 | `console` | CONSOLE | Bridge view: mimic power-flow diagram (PV→BATTERY┐├BUS├LOADS └GRID), banded gauges, headline tag rows (BUS.MAIN.V/HZ, PV.ARRAY.P, BATT.SOC, BATT.P.NET, GRID.HOME.P, GRID.AC.P, LD.PANEL.P). |
| 2 | `gen` | GEN | Per-DPU "generator" detail — `←/→` selects DPU, `↑/↓` selects pack (pack count is per-DPU, 1–5). |
| 3 | `bus` | BUS | Bus/interconnect detail. |
| 4 | `pv` | PV | Solar array detail. |
| 5 | `alm` | ALARM | Scrollable alarm list (`↑/↓` scroll). Nothing can be acknowledged here: the web page does that. |
| 6 | `trd` | TRENDS | Recorder-backed trend view (uses the `Recorder`). |

The grid state resolver (`gridState.liveGridBackstop`) drives the console's ACTIVE / AVAILABLE / OFF-GRID grid annunciation.

Every time of day the console prints is on the site clock (`siteTime.ts`): the status header, the alarm banner, the alarm rows and the 1 Hz liveness clock in the ALARM LIST and MAIN BUS dividers (v1.191.1; the two dividers read the host's clock, so with the site zone not the host's they disagreed with the console's other stamps).

The console's PV and battery figures (PV.ARRAY.P, BATT.P.NET, the headline PV figure and the
mimic's PV and BATT columns) are the HA sensors' Fleet PV and Battery Net exactly as both
publishers compute them (v1.188.1, `PlantData.flow`, `plant/types.ts` `plantFlow`):
`aggregateFleetFlow`'s online sums handed to `Recorder.bridgedFleetFlow`, which counts each home
Core at its own reading or, dark, at its panel slot.

- **Unknown sensors, offline Cores:** While the sensors read unknown, the console shows "—". With
  every Core cloud-offline the Cores-only sum is 0 W: the console read "BATT.P.NET 0 W IDLE"
  beside a 3.4 kW drain through the panel (2026-10-16).
- **The RUN line's timers:** The RUN line's two timers take the bridge's verdicts from the same
  computation (`PlantFlow.verdicts`, `backupTimerGate`), as `/api/ha-state` does, so by day with
  a trusted panel PV field it shows the time to full beside a BATT.P.NET charge, not the time to
  empty.

GEN, PV and TRENDS read the Cores themselves.

- **While a Core is offline** in the EcoFlow cloud, GEN keeps its last
  readings of this run with their quality marked bad (with no Core read since the start it says
  "No Delta Pro Ultras online."). PV and TRENDS leave it out, so with every Core offline PV shows
  no data and no forecast, and TRENDS only the panel's two tags.
- **CONSOLE and BUS** go on from the panel; on CONSOLE only BUS.MAIN.V and
  GRID.AC.P count the Cores listed online alone (with none, "—" and 0 W), and every tag that
  counts the Cores is marked bad while one is offline.

#### 2.5 Large-format graphics (v1.46.0)

Two pure primitive modules feed the screens; both emit plain strings (callers
colorize whole segments, and visible width equals `.length` before styling):

- **`console/bigfont.ts`** — a 5-row pseudo-LCD block font (digits, `%`, `kW`,
  `.`, `:`, `-`, `+`, `/`, `h`). `bigText(s)` returns 5 equal-width rows;
  `bigTextWidth(s)` sizes without rendering.
- **`console/gauges.ts`** — `hbar` (eighth-block horizontal bar, width×8-step
  resolution), `vscale` (eighth-height column chart), `braille` (2×4-dot
  braille sparkline — 4 vertical levels per half-column), `tile` (3-row
  ISA-annunciator window), `fracLabel`. All total: NaN/Infinity/degenerate
  ranges clamp rather than throw.

Screen usage — every placement is width/height-adaptive and degrades to the
pre-v1.46.0 rendering when the terminal is too small (80×24 stays clean):
CONSOLE gains a big-digit headline band (fleet SoC / PV kW / LOAD kW) at
≥ 96×32 plus an always-on full-width POOL `hbar` gauge; TRENDS strips are
full-width `braille` sparklines; ALARM gains a 7-window annunciator header
(BATTERY SOLAR THERMAL SHP2 GRID COMMS SYSTEM — lit red for Critical or High, yellow
for Medium or Low, dark-but-visible otherwise, ISA-style); GEN pack rows gain `hbar`
SoC bars.

#### 2.6 Rendering internals

`TuiSession.draw()` builds a frame body (`HIDE_CURSOR + CURSOR_HOME`, per-line `CLEAR_EOL`, trailing `CLEAR_BELOW`), computes a 32-bit **FNV-1a hash** of it, and **skips the write entirely** when the body is byte-identical to the previous frame (zero bandwidth, zero flicker). Frames are wrapped in synchronized-output escapes (`BEGIN_SYNC`/`END_SYNC`, terminal mode 2026) so supporting terminals flip atomically. Draws are serialized (`drawing`/`drawPending`) so a resize + 1 Hz tick can't interleave. Size is clamped to 60–200 cols × 16–80 rows. On disconnect the session restores the user's primary screen buffer (`?1049l`) so their terminal returns to what was there before.

---

### 3. HACS Lovelace cards (moved)

The note on the removed HACS Lovelace cards is frozen, unedited, in
[operations-audits.md](../history/operations-audits.md#3-hacs-lovelace-cards--removed-v1470).

