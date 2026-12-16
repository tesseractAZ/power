/**
 * v1.216.7 — the header LIVE pill's tooltip (web/src/freshness.ts LINK_PILL_TITLE) states the rule
 * linkState applies.
 *
 * Live on 2026-12-15 the pill read LIVE with the tooltip "every panel/Core reading is under 3 minutes
 * old" while the three wired Cores had sent nothing for ~62 days: homeDevices leaves out a Core the
 * EcoFlow cloud lists offline, so LIVE meant only that the panel's reading was fresh. The state was
 * right; the sentence was not. These tests hold the sentence to the rule in both states.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LINK_PILL_TITLE, linkState, homeDevices } from '../../web/src/freshness.js';

type Any = any;
const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

const NOW = Date.UTC(2026, 11, 16, 3, 12);
const S = 1000, DAY = 86_400_000;
const C = ['TESTSN0000000001', 'TESTSN0000000002', 'TESTSN0000000005'];
const dpu = (sn: string, at: number, online: boolean): Any => ({
  sn, deviceName: sn, online, lastUpdated: at, ...(at > 0 ? { lastTelemetryAtMs: at } : {}), projection: { kind: 'dpu' },
});
const darkCore = (sn: string): Any => ({ sn, deviceName: sn, online: false, lastUpdated: NOW - 62 * DAY, productName: 'DELTA Pro Ultra' });
const panel = (at: number): Any => ({
  sn: 'TESTSN0000000009', deviceName: 'SHP2', online: true, lastUpdated: at, lastTelemetryAtMs: at,
  projection: { kind: 'shp2', sources: C.map((sn, i) => ({ slot: i + 1, sn, isConnected: true })) },
});
const devs = (...ds: Any[]) => Object.fromEntries(ds.map((d) => [d.sn, d]));

test('★★★ the tooltip no longer claims every Core reading is fresh', () => {
  assert.ok(!LINK_PILL_TITLE.includes('every panel/Core reading'));
  assert.equal(
    LINK_PILL_TITLE,
    'LIVE = linked to the server, and the latest reading from each panel and from each online Core wired to a panel ' +
      '(every online Core, before a panel has listed its slots) is under 3 minutes old. ' +
      'A Core the EcoFlow cloud lists offline, or one the add-on has no reading of at all, is not part of this check. ' +
      'STALE = linked, but one of those readings is older than that or has not arrived since the add-on started; figures on screen may be out of date. ' +
      'LINKING = (re)connecting. OFFLINE = no link to the server.',
  );
});

test('★★★ Cores dark for 62 days, panel fresh: the pill is LIVE, and the tooltip says offline Cores are outside the check', () => {
  const d = devs(panel(NOW - 42 * S), darkCore(C[0]), darkCore(C[1]), darkCore(C[2]));
  assert.equal(linkState('open', d, NOW), 'live');
  assert.deepEqual(homeDevices(d).map((x: Any) => x.sn), ['TESTSN0000000009'], 'the panel alone is checked');
  assert.match(LINK_PILL_TITLE, /A Core the EcoFlow cloud lists offline[^.]*is not part of this check\./);
});

test('★★ v1.216.7 (review): a panel not read since the add-on started turns the pill STALE; a Core with no reading at all is outside the check', () => {
  // A Core's projection is written only with its telemetry stamp and is not restored from disk, so after a restart a
  // Core not yet read has no projection: it is outside the check. A panel is in the set by identity (productName)
  // before its first quota, with no reading yet: STALE, as the tooltip's STALE sentence says.
  const unreadPanel: Any = { sn: 'TESTSN0000000009', deviceName: 'SHP2', online: true, lastUpdated: NOW - S, productName: 'Smart Home Panel 2' };
  const d = devs(unreadPanel, dpu(C[0], NOW - S, true), dpu(C[1], NOW - S, true), dpu(C[2], NOW - S, true));
  assert.ok(homeDevices(d).some((x: Any) => x.sn === 'TESTSN0000000009'), 'the panel is in the set before its first quota');
  assert.equal(linkState('open', d, NOW), 'stale');
  assert.match(LINK_PILL_TITLE, /or has not arrived since the add-on started/);
  // An online Core with no reading at all (no projection): left out, so the pill stays LIVE, as the tooltip's exclusion says.
  const none: Any = { sn: C[1], deviceName: C[1], online: true, lastUpdated: NOW - S };
  const e = devs(panel(NOW - 42 * S), dpu(C[0], NOW - S, true), none, dpu(C[2], NOW - S, true));
  assert.equal(linkState('open', e, NOW), 'live');
  assert.ok(!homeDevices(e).some((x: Any) => x.sn === C[1]));
  assert.match(LINK_PILL_TITLE, /or one the add-on has no reading of at all, is not part of this check\./);
  assert.ok(!LINK_PILL_TITLE.includes('no telemetry since the add-on started, is not part'), 'the old sentence contradicted the STALE rule');
});

test('★★ Cores reporting: an online wired Core with an old reading turns the pill STALE, as the tooltip says', () => {
  const fresh = devs(panel(NOW - 42 * S), dpu(C[0], NOW - S, true), dpu(C[1], NOW - S, true), dpu(C[2], NOW - S, true));
  assert.equal(linkState('open', fresh, NOW), 'live');
  const oneOld = devs(panel(NOW - 42 * S), dpu(C[0], NOW - S, true), dpu(C[1], NOW - 4 * 60 * S, true), dpu(C[2], NOW - S, true));
  assert.equal(linkState('open', oneOld, NOW), 'stale');
  assert.match(LINK_PILL_TITLE, /from each online Core wired to a panel/);
  assert.match(LINK_PILL_TITLE, /STALE = linked, but one of those readings is older than that/);
});

test('the header renders the rule text', () => {
  const app = src('web/src/App.tsx');
  assert.ok(app.includes('title={LINK_PILL_TITLE}'));
  assert.ok(!app.includes('every panel/Core reading'));
});
