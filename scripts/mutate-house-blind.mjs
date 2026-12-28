#!/usr/bin/env node
/**
 * mutate-house-blind.mjs — committed harness for v1.197.1: the PINNED house panel with no
 * projection raises the house's reserve-alarm-blind.
 *
 * A house panel the cloud had not returned a body for since the restart was flagged (housePanel)
 * but unprojected: findShp2 resolved it to nothing and secondaryPanels left it out, so the dark-panel
 * alarm (darkPanelBlindSince) reached only the other panels and the house pool had no reserve-blind
 * alarm at all. Now pinnedDarkHousePanel finds it, the house block raises its own reserve-alarm-blind
 * from darkPanelBlindSince (the earlier of the carried onset and the first listing: the cold-boot
 * grace is RESERVE_BLIND_AFTER_MS from that listing), on its own pool's grid verdict, and the pending
 * rule counts it as raised (darkPanelBlindRaised). Mutants H-i..vi.
 *
 * The hand-over: at a panel's first projection, a pool still unknown keeps the onset its dark alarm
 * read (SnapshotStore.applyBackupPoolGraceHold), so the alarm is not withdrawn (a "Resolved" push)
 * and back 15 minutes later; the first listing is stamped on the store's clock, the clock those
 * onsets are kept on. Mutants K-i..v.
 *
 * Review of v1.197.1 (houseReserveBlindCarry.test.ts, houseReserveBlindMonitor.test.ts):
 *  - P: the onset of a panel dark since a COLD boot is saved (SnapshotStore.darkListedOnsets): a
 *    second restart while it stays dark carried nothing, so the critical was absent 15 min (the boot
 *    orphan sweep pushed "Resolved"), then a warning until 60 min after the new listing. Its first
 *    projection rewrites the file. Mutants P-i..vii.
 *  - Q: a one-panel plant keeps its pin while its panel is off the device lists (resolveHousePanel's
 *    `mapped`): dark, it became a secondary panel and its alarm moved between `reserve-alarm-blind`
 *    and `reserve-alarm-blind-<serial>`, a "Resolved" push and a new critical at each move. Q-i..iv.
 *  - S: the house alarm names its panel (sourceSn), so the evidence gate holds a vanish while that
 *    panel has no fresh data (a dark pinned panel leaving the account on a two-panel plant). S-i.
 *  - R: the monitor awaits the HA refresh before building its connectivity context: a first quota
 *    landing during that await dropped the standing alarm for one pass. R-i.
 *
 * v1.224.0 — THE ONSET ACROSS A RESTART (blindOnsetAcrossRestart.test.ts): a panel listed offline keeps its last percent, so
 * its outage was on no file, and an onset on file left it at the panel's next body, a reading of the pool or not. The onset
 * of every outage is saved, from the poll that shows it, and only a READING of the pool takes it off. Mutants T-i..xviii.
 *
 * v1.224.0 — "ALL CLEAR" OVER AN UNREAD POOL (allClearPoolUnread.test.ts, maintenanceOwedAllClear.test.ts): between the end of
 * the telemetry alarm and the start of this one the speakers said that all stations report normal, the pool unread for 79
 * minutes. The words are held back and owed at each of the four places that can say them. Mutants U-i..xviii.
 *
 * Re-pointed in v1.197.1: mutate-restart-leftovers.mjs D-iii (now a pin MISSING from the
 * account, which has no reserve-blind alarm), mutate-v1187-4.mjs C-i (the carried onset dropped
 * from the hand-over's minimum); after the review, mutate-v1187-4.mjs C-xxiii and
 * mutate-multi-panel.mjs (the resolveHousePanel call, now with the device map).
 *
 * Not mutated: the alert's words and facts (shared with the projected house panel and pinned there:
 * reserveBlindFailover.test.ts; the hand-over test compares the two field for field); `device:
 * blindHouse.deviceName` (the same object as shp2 whenever shp2 is defined).
 *
 *   MUTATE_CONCURRENCY=2 node scripts/mutate-house-blind.mjs [--only <id prefix>]
 *
 * ★ Anchor-asserted (each anchor matches exactly once); every mutant must TYPECHECK (one that does
 *   not is reported INVALID and fails the run); each mutant names the test files that must kill it,
 *   and only those run for it; the unmutated tree must typecheck and pass them first.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const AL = resolve(SERVER, 'src/alerts.ts');
const SN = resolve(SERVER, 'src/snapshot.ts');
const AM = resolve(SERVER, 'src/alertMonitor.ts');
const SM = resolve(SERVER, 'src/shp2Membership.ts');
const BC = resolve(SERVER, 'src/broadcast.ts');

const T_HOUSE = 'test/houseReserveBlindDark.test.ts';
const T_POOL = 'test/poolUnknownCarry.test.ts';
const T_MULTI = 'test/multiPanel.test.ts';
const T_FAILOVER = 'test/reserveBlindFailover.test.ts';
const T_CARRY = 'test/houseReserveBlindCarry.test.ts';
const T_MON = 'test/houseReserveBlindMonitor.test.ts';
const T_RESTART = 'test/blindOnsetAcrossRestart.test.ts';
const T_CLEAR = 'test/allClearPoolUnread.test.ts';
const T_OWED = 'test/maintenanceOwedAllClear.test.ts';

const MUTANTS = [
  /* ── H: the pinned dark house panel's own alarm ── */
  {
    id: 'H-i. ★★★ the pinned dark house panel raises nothing (v1.197.0)',
    file: AL, tests: [T_HOUSE, T_POOL],
    find: '  const darkHouse = shp2 ? undefined : pinnedDarkHousePanel(devices);',
    to: '  const darkHouse = (false as boolean) ? pinnedDarkHousePanel(devices) : undefined; /* MUTANT */',
    why: 'The house pool is dark after a restart and the only alert is the grid-offgrid info: nothing says the reserve alarm cannot see it.',
  },
  {
    id: 'H-ii. ★★★ blind since its lastUpdated (0: never updated)',
    file: AL, tests: [T_HOUSE],
    find: '      blindSinceMs = connectivity?.panelFirstListedBySn?.get(darkHouse.sn) ?? null;',
    to: '      blindSinceMs = darkHouse.lastUpdated ?? null; /* MUTANT */',
    why: 'A cold boot with the house panel not projected yet raises an off-grid critical "unreadable for 20,000 d" at the first evaluation: no boot grace.',
  },
  {
    id: 'H-iv. ★★ the plant grid verdict, not the house pool\'s own',
    file: AL, tests: [T_HOUSE],
    find: '    const poolGridNow = darkHouse && poolGrid ? poolGrid(darkHouse.sn) : housePoolGrid;',
    to: '    const poolGridNow = housePoolGrid; /* MUTANT */',
    why: 'On a two-panel plant the garage panel\'s grid import holds the dark house pool\'s alarm at a warning: it never escalates off-grid.',
  },
  {
    id: 'H-v. ★★ a pin MISSING from the account counts as the dark house panel',
    file: AL, tests: [T_HOUSE],
    find: "    if (d.housePanel === true) return d.projection?.kind === 'shp2' ? undefined : d;",
    to: "    if (d.housePanel === true || d.housePanelMissing != null) return d.projection?.kind === 'shp2' ? undefined : d; /* MUTANT */",
    why: 'A panel off the account (shp2-multi-panel critical) raises a second alarm for the same cause, and the pending rule lets it go.',
  },
  {
    id: 'H-vi. ★★★ the pending rule leaves the pinned dark house panel out (v1.197.0)',
    file: AL, tests: [T_HOUSE, T_POOL],
    find: '  for (const panel of house ? [...secondaryPanels(devices), house] : secondaryPanels(devices)) {', // v1.224.0 — re-pointed
    to: '  for (const panel of secondaryPanels(devices)) { /* MUTANT */',
    why: 'The alarm stands but the alert set stays unsettled for as long as the house panel is dark: the alert and the rule drift apart.',
  },
  {
    id: 'H-vii. ★ the monitor keys the first listings by PROJECTED panel',
    file: AM, tests: [T_HOUSE],
    find: '      panelFirstListedBySn: new Map(shp2Panels(snap.devices).sns.map((sn) => [sn, store.firstListedAt(sn)] as const)),',
    to: '      panelFirstListedBySn: new Map(allShp2s(snap.devices).map((p) => [p.sn, store.firstListedAt(p.sn)] as const)), /* MUTANT */',
    why: 'In production the dark house panel has no listing: on a cold boot (nothing carried) its alarm never stands.',
  },

  /* ── K: the hand-over at the first projection ── */
  {
    id: 'K-i. ★★★ the clock restarts at the first projection',
    file: SN, tests: [T_HOUSE],
    find: '        const listed = firstProjection ? this.firstListedAtBySn.get(sn) : undefined;',
    to: '        const listed = firstProjection && (false as boolean) ? this.firstListedAtBySn.get(sn) : undefined; /* MUTANT */',
    why: 'A house panel dark 70 min reports a pool still unknown: its critical is withdrawn (a "Resolved" push), back as a warning 15 min later.',
  },
  {
    id: 'K-ii. ★★ every projection takes the first listing',
    file: SN, tests: [T_HOUSE, T_POOL],
    find: '        const listed = firstProjection ? this.firstListedAtBySn.get(sn) : undefined;',
    to: '        const listed = firstProjection || (true as boolean) ? this.firstListedAtBySn.get(sn) : undefined; /* MUTANT */',
    why: 'A pool that goes unknown hours after the boot is blind since the boot: an off-grid critical at once.',
  },
  {
    id: 'K-iii. ★★ no projection counts as the first',
    file: SN, tests: [T_HOUSE],
    find: '    const firstProjection = !this.poolTrioSource.has(sn);',
    to: '    const firstProjection = this.poolTrioSource.has(sn); /* MUTANT */',
    why: 'As K-i at the hand-over, and as K-ii on every later projection.',
  },
  {
    id: 'K-iv. ★★ the onset may be later than now',
    file: SN, tests: [T_HOUSE, T_POOL, T_FAILOVER],
    find: '        this.backupPoolUnknownSinceBySn.set(sn, Math.min(carried ?? Infinity, listed ?? Infinity, nowMs));',
    to: '        this.backupPoolUnknownSinceBySn.set(sn, Math.min(carried ?? Infinity, listed ?? Infinity)); /* MUTANT */',
    why: 'A pool that goes unknown later in the process has an onset of Infinity: its reserve-blind alarm never stands.',
  },
  {
    id: 'K-v. ★ the first listing on the wall clock, the onsets on the store\'s',
    file: SN, tests: [T_POOL, T_MULTI],
    find: '    const listedAtMs = this.now();',
    to: '    const listedAtMs = now; /* MUTANT */',
    why: 'Under an injected clock (every pool-unknown test) a first projection reads blind since the wall-clock listing, months off.',
  },

  /* ── P: the onset of a panel dark since a cold boot is saved ── */
  {
    id: 'P-i. ★★★ a panel listed and never projected is not saved (v1.197.1 before the review)',
    file: SN, tests: [T_CARRY, T_MON],
    find: '    for (const [sn, darkMs] of this.darkListedOnsets()) {', // v1.224.0 — re-pointed
    to: '    for (const [sn, darkMs] of new Map<string, number>()) { /* MUTANT */',
    why: 'A house panel dark since a cold boot, critical, restarts dark: absent 15 min (the boot sweep pushes "Resolved"), then a warning until 60 min after the new listing.',
  },
  {
    id: 'P-ii. ★★ the poll loop\'s refresh does not count them',
    file: SN, tests: [T_CARRY, T_MON],
    find: '      || this.darkListedOnsets().size > 0)) this.writePoolUnknown();',
    to: '      || (false as boolean))) this.writePoolUnknown(); /* MUTANT */',
    why: 'As P-i whenever no pool is read unknown in the process: nothing triggers the save.',
  },
  {
    id: 'P-iii. ★★★ a reading of the pool leaves the saved onset on file',
    file: SN, tests: [T_CARRY, T_RESTART],
    // v1.224.0 — re-pointed: the pool being READ takes it off the file, not the first projection.
    find: '    if (this.poolUnknownDarkOnFile.delete(sn) || carried) this.writePoolUnknown();',
    to: '    if (carried) this.writePoolUnknown(); /* MUTANT */',
    why: 'A panel slow to report at boot reads its pool, restarts dark within the hour: "blind since" the old listing, critical early.',
  },
  {
    id: 'P-iv. ★★ saved from a process whose file is untrusted',
    file: SN, tests: [T_POOL],
    find: '    if (this.poolUnknownUntrusted) return out;',
    to: '    if ((false as boolean) && this.poolUnknownUntrusted) return out; /* MUTANT */',
    why: 'A read-only /data remounted while the process runs: the untrusted process writes onsets the next one carries.',
  },
  {
    id: 'P-v. ★★ saved as blind since now',
    file: SN, tests: [T_CARRY],
    find: '      out[sn] = { sinceMs: darkMs, lastSeenMs: Math.max(darkMs, nowMs) };', // v1.224.0 — re-pointed
    to: '      out[sn] = { sinceMs: nowMs, lastSeenMs: Math.max(darkMs, nowMs) }; /* MUTANT */',
    why: 'The next process carries a few seconds of blindness: absent 15 min, a warning until 60 min, as before.',
  },
  {
    id: 'P-vi. ★ a carried entry overwritten by this process\'s later listing',
    file: SN, tests: [T_CARRY],
    find: '      if (out[sn] != null) continue;',
    to: '      if ((false as boolean) && out[sn] != null) continue; /* MUTANT */',
    why: 'A third restart while dark carries the second process\'s listing: the onset moves later at every restart.',
  },
  {
    id: 'P-vii. ★ a panel that answers saved too',
    file: SN, tests: [T_CARRY, T_RESTART],
    // v1.224.0 — re-pointed: such a panel is saved while it is dark (section T), and only then.
    find: '(!d.online || this.absentFromList.has(sn) || nowMs - d.lastUpdated > POOL_NO_BODY_DARK_MS);',
    to: '(!d.online || (true as boolean)); /* MUTANT */',
    why: 'A panel whose pool reads is on file as unknown since its listing: a restart within the hour raises a false critical.',
  },

  /* ── Q: a one-panel plant keeps its pin while its panel is off the device lists ── */
  {
    id: 'Q-i. ★★★ an empty census flags no panel (v1.197.1 before the review)',
    file: SM, tests: [T_CARRY],
    find: "    return { sn: pinnedSn != null && mapped.length === 1 && mapped[0] === pinnedSn ? pinnedSn : null, pin: pinnedSn, state: 'none' };",
    to: "    return { sn: mapped.length < 0 ? pinnedSn : null, pin: pinnedSn, state: 'none' }; /* MUTANT */",
    why: 'A one-panel plant\'s dark panel off three lists becomes a secondary panel: reserve-alarm-blind-<serial> replaces the house alarm, a "Resolved" and a new critical.',
  },
  {
    id: 'Q-ii. ★★ the pin keeps the role beside another mapped panel',
    file: SM, tests: [T_CARRY],
    find: "    return { sn: pinnedSn != null && mapped.length === 1 && mapped[0] === pinnedSn ? pinnedSn : null, pin: pinnedSn, state: 'none' };",
    to: "    return { sn: pinnedSn != null && mapped.includes(pinnedSn) ? pinnedSn : null, pin: pinnedSn, state: 'none' }; /* MUTANT */",
    why: 'Two panels both off the lists: one is flagged, and the two-panels-none-pinned write block and critical are lifted.',
  },
  {
    id: 'Q-iii. ★★ the store does not pass the device map',
    file: SN, tests: [T_CARRY],
    find: '    const r = resolveHousePanel(census, this.housePanelPin, this.pinCandidateLists >= FIRST_PIN_LISTS, shp2Panels(this.snap.devices).sns);',
    to: '    const r = resolveHousePanel(census, this.housePanelPin, this.pinCandidateLists >= FIRST_PIN_LISTS); /* MUTANT */',
    why: 'As Q-i, through the store.',
  },
  {
    id: 'Q-iv. ★ the store passes the pin as the device map',
    file: SN, tests: [T_CARRY],
    find: '    const r = resolveHousePanel(census, this.housePanelPin, this.pinCandidateLists >= FIRST_PIN_LISTS, shp2Panels(this.snap.devices).sns);',
    to: "    const r = resolveHousePanel(census, this.housePanelPin, this.pinCandidateLists >= FIRST_PIN_LISTS, [this.housePanelPin ?? '']); /* MUTANT */",
    why: 'As Q-ii, through the store.',
  },

  /* ── S: the house alarm names its panel ── */
  {
    id: 'S-i. ★★ the house alarm names no serial (v1.197.1 before the review)',
    file: AL, tests: [T_CARRY, T_MON],
    find: '        sourceSn: blindHouse.sn,',
    to: '        /* MUTANT: no sourceSn */',
    why: 'A dark pinned panel leaving the account on a two-panel plant pushes "Resolved: Reserve alarm blind" while the pool is still unread.',
  },

  /* ── R: the context and computeAlerts read one state of the store ── */
  {
    id: 'R-i. ★★★ an await between the connectivity context and computeAlerts (v1.197.1 before the review)',
    file: AM, tests: [T_MON],
    find: '    const grid = liveGridBackstop(snap.devices);\n',
    to: '    if (gridPresenceEntityId()) await haStateCache.refreshIfStale(); /* MUTANT */\n    const grid = liveGridBackstop(snap.devices);\n',
    why: 'A first quota landing during the HA refresh drops the standing alarm for one pass: "Resolved", then the alarm again.',
  },

  /* ── T: v1.224.0 — an outage in which the pool never READS unknown, across a restart ── */
  {
    id: 'T-i. ★★★ a panel listed offline with its last percent is not saved (v1.223.0)',
    file: SN, tests: [T_RESTART],
    find: '        const dark = d.lastUpdated > 0 && (',
    to: '        const dark = (false as boolean) && d.lastUpdated > 0 && ( /* MUTANT */',
    why: 'Restarted 57 minutes into a panel outage off-grid, the critical push comes 58 minutes late.',
  },
  {
    id: 'T-ii. ★★ a panel the device list has dropped is not saved',
    file: SN, tests: [T_RESTART],
    find: ' || this.absentFromList.has(sn) || nowMs',
    to: ' || (false as boolean) /* MUTANT */ || nowMs',
    why: 'Its flag is frozen as online: the restart that follows counts the outage from the list that shows it again.',
  },
  {
    id: 'T-iii. ★★ a panel listed online that brings no body is not saved',
    file: SN, tests: [T_RESTART],
    find: 'nowMs - d.lastUpdated > POOL_NO_BODY_DARK_MS);',
    to: '(false as boolean)); /* MUTANT */',
    why: 'Its quota fails for half an hour, the add-on restarts: the alarm counts from the restart.',
  },
  {
    id: 'T-iv. ★★★ a panel whose first body in this process is being applied is dark since 1970',
    file: SN, tests: [T_RESTART],
    find: '        const dark = d.lastUpdated > 0 && (',
    to: '        const dark = (true as boolean) && ( /* MUTANT */',
    why: 'An onset more than a year old is refused by the next process: every outage after it is carried by none.',
  },
  {
    id: 'T-v. ★★★ the onset on file is dropped when the panel answers',
    file: SN, tests: [T_RESTART],
    find: '        sinceMs = this.poolUnknownDarkOnFile.get(sn) ?? (dark ? panelSilentSinceMs(d) ?? undefined : undefined);',
    to: '        sinceMs = dark ? panelSilentSinceMs(d) ?? undefined : undefined; /* MUTANT */',
    why: 'The panel comes back with the body of before the outage, the add-on restarts: a critical that stands is off the list.',
  },
  {
    id: 'T-vi. ★★ an outage is on file from the next poll only',
    file: SN, tests: [T_RESTART],
    find: '    if (panelGone) this.writePoolUnknown();\n',
    to: '    /* MUTANT */\n',
    why: 'The add-on stops in the outage\'s first minute and is down for forty: they do not count.',
  },
  {
    id: 'T-vii. ★ as T-vi, for a panel the list drops',
    file: SN, tests: [T_RESTART],
    find: '      if (d.projection?.kind === \'shp2\') panelGone = true;\n',
    to: '      /* MUTANT */\n',
    why: 'As T-vi.',
  },
  {
    id: 'T-viii. ★★★ a percent on show retires the onset (v1.223.0)',
    file: SN, tests: [T_RESTART],
    find: '      this.backupPoolUnknownSinceBySn.delete(sn);\n      // v1.225.0',
    to: '      this.backupPoolUnknownSinceBySn.delete(sn);\n      this.poolUnknownOnDisk.delete(sn); this.poolUnknownDarkOnFile.delete(sn); /* MUTANT */\n      // v1.225.0',
    why: 'The body of before the outage, served again after a restart, ends an alarm though the pool is still unread.',
  },
  {
    id: 'T-ix. ★★ a pool that read unknown and shows a percent again leaves no onset',
    file: SN, tests: [T_RESTART],
    find: '      if (ownMs != null) this.poolUnknownDarkOnFile.set(',
    to: '      if ((false as boolean) && ownMs != null) this.poolUnknownDarkOnFile.set( /* MUTANT */',
    why: 'An older body served again is no reading: the alarm stands, and the restart loses it.',
  },
  {
    id: 'T-x. ★★ that onset takes the place of the outage before it',
    file: SN, tests: [T_RESTART],
    find: 'this.poolUnknownDarkOnFile.set(sn, Math.min(ownMs, this.poolUnknownDarkOnFile.get(sn) ?? ownMs));',
    to: 'this.poolUnknownDarkOnFile.set(sn, ownMs); /* MUTANT */',
    why: 'Forty minutes offline, then bodies without a figure: the next process counts from the first of those.',
  },
  {
    id: 'T-xi. ★★★ a panel back without a pool figure is on file since its first such body',
    file: SN, tests: [T_RESTART],
    find: '      const sinceMs = Math.min(ownMs, this.poolUnknownDarkOnFile.get(sn) ?? ownMs);',
    to: '      const sinceMs = ownMs; /* MUTANT */',
    why: 'Seventy minutes offline, critical; three such bodies and a restart: the critical is a warning again, 15 minutes later.',
  },
  {
    id: 'T-xii. ★★★ a reading retires nothing',
    file: SN, tests: [T_RESTART],
    find: '        if (!late) this.poolReadAgain(sn, cur.poolRead.atMs, latched); // v1.224.0\n',
    to: '        /* MUTANT */\n',
    why: 'An outage that is over is carried by the next restart within the hour: a false critical.',
  },
  {
    id: 'T-xiii. ★ a single new body among replayed ones retires it',
    file: SN, tests: [T_RESTART],
    find: 'this.poolReadAgain(sn, cur.poolRead.atMs, latched); // v1.224.0',
    to: 'this.poolReadAgain(sn, cur.poolRead.atMs, false); /* MUTANT */',
    why: 'It ends no standing alarm; the restart that follows does.',
  },
  {
    id: 'T-xiv. ★★ an older body, served again, retires it',
    file: SN, tests: [T_RESTART],
    find: '    if (onsetMs != null && atMs <= onsetMs && onsetMs <= this.now()) return;\n',
    to: '    /* MUTANT */\n',
    why: 'It was read before the onset: the alarm stands, and the restart loses it.',
  },
  {
    id: 'T-xv. ★★★ the house alarm of a panel that answers ignores the carried onset',
    file: AL, tests: [T_RESTART],
    find: 'standingReserveBlindSince(connectivity?.held, blindHouse, carriedBlindSince(blindHouse.sn, connectivity, blindSinceMs), now)',
    to: 'standingReserveBlindSince(connectivity?.held, blindHouse, blindSinceMs, now) /* MUTANT */',
    why: 'The body of before the outage served again after the restart: listed online with a percent, no alarm.',
  },
  {
    id: 'T-xvi. ★★★ as T-xv, for a second panel',
    file: AL, tests: [T_RESTART],
    find: 'standingReserveBlindSince(connectivity?.held, panel, carriedBlindSince(panel.sn, connectivity, blindSinceMs), now)',
    to: 'standingReserveBlindSince(connectivity?.held, panel, blindSinceMs, now) /* MUTANT */',
    why: 'As T-xv.',
  },
  {
    id: 'T-xvii. ★★ the pending rule does not count the alarm of a panel that answers',
    file: AL, tests: [T_POOL],
    find: 'panel.projection?.kind === \'shp2\' ? carriedBlindSince(panel.sn, connectivity, null) :',
    to: 'panel.projection?.kind === \'shp2\' ? null /* MUTANT */ :',
    why: 'The alarm stands, but the alert set stays unsettled for as long as the cloud serves the old body.',
  },
  {
    id: 'T-xviii. ★★ as T-xvii, for the house panel only',
    file: AL, tests: [T_POOL],
    find: '  const house = pinnedDarkHousePanel(devices) ?? findShp2(devices);',
    to: '  const house = pinnedDarkHousePanel(devices); /* MUTANT */',
    why: 'As T-xvii.',
  },

  /* ── U: v1.224.0 — "All clear" while the pool is not being read ── */
  {
    id: 'U-i. ★★★ the tick\'s own green says "All clear" over an unread pool (v1.223.0)',
    file: BC, tests: [T_CLEAR, T_OWED],
    find: "    if (level === 'green' && unread.length > 0) {\n",
    to: "    if ((false as boolean) && level === 'green' && unread.length > 0) { /* MUTANT */\n",
    why: '"All clear. All stations report normal." with the pool unread for 79 minutes.',
  },
  {
    id: 'U-ii. ★★★ …and holds it back for good',
    file: BC, tests: [T_CLEAR, T_OWED],
    find: "      oweShelvedAllClear(false, unread, 'green adopted silently');\n",
    to: '      /* MUTANT */\n',
    why: 'The last words in the house stay a critical that is over.',
  },
  {
    id: 'U-iii. ★★★ the owed all-clear does not wait for the reading',
    file: BC, tests: [T_CLEAR, T_OWED],
    find: 'shelved: shelvedCriticalStands(alerts) || unread.length > 0,',
    to: 'shelved: shelvedCriticalStands(alerts), /* MUTANT */',
    why: 'Said three minutes later, the pool unread as before.',
  },
  {
    id: 'U-iv. ★★ over a critical in its silent minutes it is dropped (v1.223.0)',
    file: BC, tests: [T_OWED],
    find: "      oweShelvedAllClear(shelvedCriticalStands(alerts), unread, 'green adopted silently');\n",
    to: "      oweShelvedAllClear(shelvedCriticalStands(alerts), [], 'green adopted silently'); /* MUTANT */\n",
    why: 'The telemetry alarm ends inside its hold and is never heard; the red before it is never called over.',
  },
  {
    id: 'U-v. ★★ the spoken retry says it over an unread pool',
    file: BC, tests: [T_OWED],
    find: "want === 'green' && (allClearSpeechBlocked(alerts) || unread.length > 0);",
    to: "want === 'green' && allClearSpeechBlocked(alerts); /* MUTANT */",
    why: 'As U-i, ninety seconds after a render that failed.',
  },
  {
    id: 'U-vi. ★★ …or drops it',
    file: BC, tests: [T_OWED],
    find: "oweShelvedAllClear(shelvedCriticalStands(alerts), unread, 'the all-clear\\'s spoken retry gated');",
    to: "oweShelvedAllClear(shelvedCriticalStands(alerts), [], 'the all-clear\\'s spoken retry gated'); /* MUTANT */",
    why: 'The tone was heard, its words never.',
  },
  {
    id: 'U-vii. ★★ the storm gate\'s re-present says it over an unread pool',
    file: BC, tests: [T_OWED],
    find: "          : held.level === 'green' && unread.length > 0 ? poolsUnreadWords(unread) : null; // v1.224.0\n",
    to: '          : null; /* MUTANT */\n',
    why: 'As U-i, two minutes after a red that ended late.',
  },
  {
    id: 'U-viii. ★★ …or drops it',
    file: BC, tests: [T_OWED],
    find: 'oweShelvedAllClear(shelvedCriticalStands(alerts), unread, `the ${deferredName(held)} gated`);',
    to: 'oweShelvedAllClear(shelvedCriticalStands(alerts), [], `the ${deferredName(held)} gated`); /* MUTANT */',
    why: 'The red stays the last words.',
  },
  {
    id: 'U-ix. ★★ the deferred retry says it over an unread pool',
    file: BC, tests: [T_OWED],
    find: "      if (w.action === 'replay' && unread.length > 0) return {",
    to: "      if ((false as boolean) && w.action === 'replay' && unread.length > 0) return { /* MUTANT */",
    why: 'As U-i, after a speaker that failed.',
  },
  {
    id: 'U-x. ★★ …or drops it',
    file: BC, tests: [T_OWED],
    find: 'oweShelvedAllClear(w.shelvedGate === true, w.unread ?? [], ',
    to: 'oweShelvedAllClear(w.shelvedGate === true, [], /* MUTANT */ ',
    why: 'Nobody heard it.',
  },
  {
    id: 'U-xi. ★★ one the quiet hours drop is owed',
    file: BC, tests: [T_OWED],
    find: '    const unread = inQuiet() ? [] : pools;\n',
    to: '    const unread = pools; /* MUTANT */\n',
    why: 'A night\'s green, whose red nobody heard, is said in the morning.',
  },
  {
    id: 'U-xii. ★★ a pool whose alarm is switched off by hand holds every all-clear back',
    file: BC, tests: [T_OWED],
    find: '  const off = raw.filter((a) => !speakable.some((s) => s.id === a.id));\n',
    to: '  const off = raw.filter(() => (false as boolean)); /* MUTANT */\n',
    why: 'A second panel dark for good and silenced by hand: no all-clear is said again.',
  },
  {
    id: 'U-xiii. ★★ an alarm that may be spoken lets the all-clear through as if it were switched off',
    file: BC, tests: [T_OWED],
    find: '  const off = raw.filter((a) => !speakable.some((s) => s.id === a.id));\n',
    to: '  const off = raw; void speakable; /* MUTANT */\n',
    why: 'The telemetry alarm in its silent minutes drops the all-clear that was owed.',
  },
  {
    id: 'U-xiv. ★ one panel\'s alarm answers for another\'s pool',
    file: BC, tests: [T_OWED],
    find: "(a.id.startsWith('reserve-alarm-blind') && a.sourceSn === p.sn)",
    to: "a.id.startsWith('reserve-alarm-blind') /* MUTANT */",
    why: 'The garage panel\'s alarm is switched off: "All clear" over the house pool, unread.',
  },
  {
    id: 'U-xv. ★★ five minutes are fifteen',
    file: BC, tests: [T_CLEAR],
    find: 'export const ALL_CLEAR_POOL_READ_MS = 5 * 60_000;',
    to: 'export const ALL_CLEAR_POOL_READ_MS = 15 * 60_000; /* MUTANT */',
    why: 'Said ten minutes into an outage no alarm tells of yet.',
  },
  {
    id: 'U-xvi. ★★★ any body of the panel is a reading of its pool',
    file: SN, tests: [T_CLEAR],
    find: 'const atMs = this.snap.devices[sn]?.poolRead?.atMs;\n        return atMs == null ||',
    to: 'const atMs = this.snap.devices[sn]?.lastQuotaAtMs; /* MUTANT */\n        return atMs == null ||',
    why: 'Bodies without a pool figure, or the body of before the outage: the case this is for.',
  },
  {
    id: 'U-xvii. ★★ a pool not read since the restart is not unread',
    file: SN, tests: [T_CLEAR],
    find: 'return atMs == null || Math.abs(nowMs - atMs) > forMs;',
    to: 'return atMs != null && Math.abs(nowMs - atMs) > forMs; /* MUTANT */',
    why: 'The cloud serves the old body after a restart: "All clear" of the alarm of before it.',
  },
  {
    id: 'U-xviii. ★★ a panel that has left the account holds every all-clear back',
    file: SN, tests: [T_CLEAR],
    find: '    return this.accountPanels()\n      .filter((sn) => {',
    to: '    return shp2Panels(this.snap.devices).sns /* MUTANT */\n      .filter((sn) => {',
    why: 'The device map never forgets a device: no all-clear until the next restart.',
  },
  {
    id: 'U-xx. ★ a reading stamped ahead of the clock is one of now',
    file: SN, tests: [T_CLEAR],
    find: 'return atMs == null || Math.abs(nowMs - atMs) > forMs;',
    to: 'return atMs == null || nowMs - atMs > forMs; /* MUTANT */',
    why: 'The host clock set back an hour in an outage: "All clear" over a pool nobody has read since.',
  },
  {
    id: 'U-xxi. ★★★ v1.225.0 — a pool is being read while the cloud serves older answers of its panel',
    file: SN, tests: [T_CLEAR],
    find: '        if (this.snap.devices[sn]?.shownBodySinceMs != null) return true;\n',
    to: '        /* MUTANT */\n',
    why: 'One false 30 % over a pool at 13 %, and the last true answer again: "All clear" three minutes later.',
  },
  {
    id: 'U-xix. ★★ the check reads the store again, beside the set the tick decides on',
    file: BC, tests: ['test/broadcastBootHoldLog.test.ts'],
    find: '    const unread = unreadPools(raw, alerts);',
    to: '    const unread = unreadPools((store.get().alerts ?? []) as Alert[], alerts); /* MUTANT */',
    why: 'One decision from two readings: an alert published between them is judged as one whose priority is switched off by hand.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-house-blind', mutants: MUTANTS, subset: [], root: REPO, perMutantTests: true, typecheck: true, fullSuite: false });
