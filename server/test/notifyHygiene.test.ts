import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSocResolveDwellFamily,
  isCellImbalanceResolveDwellFamily,
  notifyLocator,
  notifyDedupId,
  shouldSendResolve,
  moreSevere,
} from '../src/alertMonitor.js';
import { haNotificationId } from '../src/notify.js';
import type { Alert } from '../src/alerts.js';

/* v0.74.0 — notification-hygiene bundle. All three audit items are notify-layer
 * only and provably alarm-firing-neutral; these tests pin the pure pieces. */

function a(over: Partial<Alert> & Pick<Alert, 'id'>): Alert {
  return {
    severity: 'warning',
    category: 'Battery',
    device: 'System',
    title: 'Pack nearly empty',
    detail: '',
    ...over,
  };
}

/* ── item 1: resolve-side dwell family predicate ─────────────────────────── */

test('isSocResolveDwellFamily — matches the soc-low pack family, and the projected runtime (v1.220.1)', () => {
  assert.equal(isSocResolveDwellFamily({ id: 'forecast-runtime-PANEXXX00XXX0001' }), true);
  assert.equal(isSocResolveDwellFamily({ id: 'forecast-soc-dip' }), false);
  assert.equal(isSocResolveDwellFamily({ id: 'soc-low-HD31ZAS-1' }), true);
  assert.equal(isSocResolveDwellFamily({ id: 'soc-low-R3PLUS123-2' }), true);
  // Other families keep immediate resolve — not in scope.
  assert.equal(isSocResolveDwellFamily({ id: 'dpu-err-XXX0015' }), false);
  assert.equal(isSocResolveDwellFamily({ id: 'baseline-ch1_w-SN' }), false);
  assert.equal(isSocResolveDwellFamily({ id: 'cell-imbalance-SN-3' }), false);
  assert.equal(isSocResolveDwellFamily({ id: 'shp2-below-reserve' }), false);
});

test('v0.77.0 — isCellImbalanceResolveDwellFamily matches the vdiff warn/crit family only', () => {
  assert.equal(isCellImbalanceResolveDwellFamily({ id: 'vdiff-warn-Y711XXX00X000014-1' }), true);
  assert.equal(isCellImbalanceResolveDwellFamily({ id: 'vdiff-crit-HD31ZAS-2' }), true);
  // Not the soc-low family (that has its own dwell) and not other families.
  assert.equal(isCellImbalanceResolveDwellFamily({ id: 'soc-low-HD31ZAS-1' }), false);
  assert.equal(isCellImbalanceResolveDwellFamily({ id: 'dpu-err-XXX0015' }), false);
  assert.equal(isCellImbalanceResolveDwellFamily({ id: 'vdiff-something-else' }), false);
  // The two dwell families are disjoint (each gets its own resolve-dwell block).
  assert.equal(
    isSocResolveDwellFamily({ id: 'vdiff-warn-x-1' }) || isCellImbalanceResolveDwellFamily({ id: 'soc-low-x-1' }),
    false,
  );
});

/* ── item 2a: human-facing device locator ────────────────────────────────── */

test('notifyLocator — device + pack render for a per-pack alert', () => {
  assert.equal(notifyLocator(a({ id: 'soc-low-x-1', device: 'RIVER 3 Plus', packNum: 1 })), 'RIVER 3 Plus pack 1');
  assert.equal(notifyLocator(a({ id: 'soc-low-y-2', device: 'Delta 3 Plus', packNum: 2 })), 'Delta 3 Plus pack 2');
});

test('notifyLocator — RIVER 3 Plus and Delta 3 Plus produce DISTINCT locators', () => {
  const river = notifyLocator(a({ id: 'soc-low-r-1', device: 'RIVER 3 Plus', packNum: 1 }));
  const delta = notifyLocator(a({ id: 'soc-low-d-1', device: 'Delta 3 Plus', packNum: 1 }));
  assert.notEqual(river, delta);
});

test('notifyLocator — falls back to Core N when device is generic', () => {
  assert.equal(notifyLocator(a({ id: 'mppt-hot-3', device: 'System', coreNum: 3 })), 'Core 3');
  assert.equal(notifyLocator(a({ id: 'temp-hot-3-2', device: 'System', coreNum: 3, packNum: 2 })), 'Core 3 pack 2');
});

test('notifyLocator — system-wide alerts get an empty locator (clean titles)', () => {
  assert.equal(notifyLocator(a({ id: 'grid-offgrid', device: 'System' })), '');
  assert.equal(notifyLocator(a({ id: 'cloud-session-stale', device: 'EcoFlow Cloud' })), '');
});

/* ── item 2b: per-subject notification identity ──────────────────────────── */

test('notifyDedupId — uses the SN-bearing alert id, so distinct packs are distinct', () => {
  const p1 = notifyDedupId({ id: 'soc-low-HD31ZAS-1' });
  const p2 = notifyDedupId({ id: 'soc-low-X0X0003-1' });
  const p3 = notifyDedupId({ id: 'soc-low-R3PLUS-1' });
  assert.equal(new Set([p1, p2, p3]).size, 3);
});

test('haNotificationId — three packs map to THREE distinct HA cards (was one)', () => {
  const ids = ['soc-low-HD31ZAS-1', 'soc-low-X0X0003-1', 'soc-low-R3PLUS-1'].map((id) =>
    haNotificationId(notifyDedupId({ id }), 'warning'),
  );
  assert.equal(new Set(ids).size, 3, 'each pack must get its own card');
  // Regression guard: the old behaviour collapsed all of them onto this one id.
  assert.ok(ids.every((x) => x !== 'ecoflow_panel_warning'));
});

test('haNotificationId — a Resolved send reuses the fire-side id (updates same card)', () => {
  const fire = haNotificationId(notifyDedupId({ id: 'soc-low-HD31ZAS-1' }), 'warning');
  const resolved = haNotificationId(notifyDedupId({ id: 'soc-low-HD31ZAS-1' }), 'resolved');
  assert.equal(fire, resolved);
});

test('haNotificationId — no dedupId falls back to the legacy per-severity id', () => {
  assert.equal(haNotificationId(undefined, 'warning'), 'ecoflow_panel_warning');
  assert.equal(haNotificationId(undefined, 'critical'), 'ecoflow_panel_critical');
  assert.equal(haNotificationId('', 'info'), 'ecoflow_panel_info');
});

test('haNotificationId — arbitrary ids reduce to HA-safe [a-z0-9_], length-capped', () => {
  const id = haNotificationId('SOC-Low: Pack#1 (Delta 3+) @ 5%!', 'warning');
  assert.match(id, /^ecoflow_panel_[a-z0-9_]+$/);
  assert.ok(id.length <= 'ecoflow_panel_'.length + 96);
  // An all-symbol dedupId must not collapse to a bare prefix.
  assert.equal(haNotificationId('@#$%', 'critical'), 'ecoflow_panel_critical');
});

/* ── v0.80.0 — resolve delivery-integrity gate (shouldSendResolve) ────────── */

test('v0.80.0 — shouldSendResolve: boot-seeded entry (no real push) never emits a phantom resolve', () => {
  // The live 68.9h defect: "Resolved: EcoFlow Cloud session stale" pushed after
  // every daily reboot — boot-seeding set notified=true for alerts merely present
  // at startup, and the resolve gate keyed on notified. pushSent stays false.
  const bootSeeded = { pushSent: false, notifiedSeverity: 'warning' as const, alert: a({ id: 'cloud-session-stale', severity: 'warning' }) };
  assert.equal(shouldSendResolve(bootSeeded, true, 'warning'), false);
  assert.equal(shouldSendResolve({ ...bootSeeded, pushSent: undefined }, true, 'warning'), false);
});

test('v0.80.0 — shouldSendResolve: a pushed fire owes its resolve at the NOTIFIED severity', () => {
  // The live defect: "[Medium] Projected runtime…" and "Backup pool low — 20%"
  // pushed as warnings but downgraded below minSeverity by clear time — the old
  // current-severity gate ate their all-clear and stranded the HA cards.
  const downgradedByClearTime = { pushSent: true, notifiedSeverity: 'warning' as const, alert: a({ id: 'forecast-runtime-X', severity: 'info' }) };
  assert.equal(shouldSendResolve(downgradedByClearTime, true, 'warning'), true, 'notified-at severity governs');
});

test('v0.80.0 — shouldSendResolve: legacy entry without notifiedSeverity falls back to current severity', () => {
  const legacy = { pushSent: true, alert: a({ id: 'x-1', severity: 'warning' }) };
  assert.equal(shouldSendResolve(legacy, true, 'warning'), true);
  const legacyBelow = { pushSent: true, alert: a({ id: 'x-2', severity: 'info' }) };
  assert.equal(shouldSendResolve(legacyBelow, true, 'warning'), false);
});

test('v0.80.0 — shouldSendResolve: policy gates still hold (notifyResolved=false); v1.187.0 — a mute after the push does not', () => {
  // v1.187.0 review — `annunciate` is no longer read: pushSent already excludes every alert that
  // never pushed (the v0.16.4 boot-seeded spare), and an alert muted AFTER its push still owes the
  // card its dismissal. owedResolveAfterMute.test.ts has the cases.
  const t = { pushSent: true, notifiedSeverity: 'warning' as const, alert: a({ id: 'x-3', severity: 'warning', annunciate: false }) };
  assert.equal(shouldSendResolve(t, true, 'warning'), true, 'a pushed card is dismissed even though the alert is muted now');
  assert.equal(shouldSendResolve({ ...t, pushSent: false }, true, 'warning'), false, 'never pushed: nothing to dismiss');
  const t2 = { pushSent: true, notifiedSeverity: 'warning' as const, alert: a({ id: 'x-4', severity: 'warning' }) };
  assert.equal(shouldSendResolve(t2, false, 'warning'), false, 'notifyResolved=false mutes the resolve');
});

test('v0.80.0 — moreSevere ratchets: a notified severity can never regress', () => {
  assert.equal(moreSevere('critical', 'warning'), 'critical');
  assert.equal(moreSevere('warning', 'critical'), 'critical');
  assert.equal(moreSevere('warning', 'info'), 'warning');
  assert.equal(moreSevere('info', 'info'), 'info');
});
