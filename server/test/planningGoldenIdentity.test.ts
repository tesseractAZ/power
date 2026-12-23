/**
 * v1.218.0 — the night plan's planning layer and the alarm basis are unchanged by the panel display basis.
 *
 * v1.218.0 builds a display-only solar basis for the forecast cards from the night plan's own derivation
 * (analytics/panelBasisInputs.ts, read as of today, with a no-save flag and two added counts). The night plan
 * drives device writes, and the alarm basis drives the runway alarm, the projected-dip and forecast-runtime alerts
 * and Home Assistant's projected-low sensors: neither may move. Property tests cannot show that (a changed start
 * SoC, bias, ceiling or curve still has "some PV > 0"), so this holds the whole output.
 *
 * test/fixtures/planningGoldenCapture.ts builds, with the clock frozen, in a child process with TZ=America/Phoenix
 * and a reduced environment: per world (dark, mixed, identity, and real — every Core dark past the 30-day window),
 * planningForecast, planningProbabilisticForecast and multiDayForecast {basis: 'planning'}, and the alarm-basis
 * reports forecast, runway, forecastAlerts, clipping, probabilisticForecast and multiDayForecast, with the alert
 * monitor's forecastDayAlerts (of its projected dip, not the words, the fact labels and the clear-sky fact that v1.218.0
 * changed). planningGolden.v12167.json is that capture on v1.216.7 (3d9bbaa9), kept as the
 * SHA-256 of each report's JSON plus its short fields (planningGoldenDigest.ts), so a failure names the report and
 * the field. The current tree must write the same reports, every figure to ten significant digits (the last binary digit
 * is the machine's own). With the panel display basis built first, in every world and in the variants (the panel's reading
 * replayed, offline or old, a Core returned, a second panel), it must write what it writes without it, to the byte.
 * v1.220.0 — the runway and its alerts count the panel's readings where the night plan's checks accept them, so the alarm
 * reports of a world with a dark Core moved on purpose: here they are computed on the Cores' own series (the 'forecast'
 * report), which is still what the night plan, and a plant whose Cores are all read, stand on.
 * Test serials are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestDiff, digestReport, digestWorlds, type WorldDigests } from './fixtures/planningGoldenDigest.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(HERE, '..');
const CAPTURE = resolve(HERE, 'fixtures', 'planningGoldenCapture.ts');
const GOLDEN = resolve(HERE, 'fixtures', 'planningGolden.v12167.json');

function capture(withDisplay = false): Promise<string> {
  return new Promise((res, rej) => {
    execFile(process.execPath, ['--import', 'tsx', CAPTURE], {
      cwd: SERVER,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'America/Phoenix', TMPDIR: process.env.TMPDIR ?? '', TSX_DISABLE_CACHE: process.env.TSX_DISABLE_CACHE ?? '',
        ...(withDisplay ? { CAPTURE_WITH_DISPLAY: '1' } : {}),
      },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) return rej(new Error(`capture failed: ${err.message}\n${stderr}`));
      res(stdout);
    });
  });
}

const golden = (): WorldDigests => JSON.parse(readFileSync(GOLDEN, 'utf8')) as WorldDigests;
type Worlds = Record<string, Record<string, any>>;
let plain: Promise<Worlds> | null = null;
/** The four worlds' reports with no display basis built (one capture for the file). */
const plainCapture = (): Promise<Worlds> => (plain ??= capture().then((t) => JSON.parse(t) as Worlds));

test('★★★ the night plan\'s planning layer and the alarm basis are those of v1.216.7, every figure to ten digits, in the dark, mixed, identity and real worlds', async () => {
  assert.deepEqual(digestDiff(golden(), digestWorlds(await plainCapture())), [], 'a report differs from v1.216.7 (planningGoldenDigest.ts says how to print the figures)');
});

test('★★ the digest fails on a figure moved in its tenth digit, a field gone, added or reordered, and a report or world gone, naming it; not on a last binary digit', async () => {
  const live = await plainCapture();
  const moved = (f: (w: Worlds) => void): string[] => { const w = structuredClone(live); f(w); return digestDiff(golden(), digestWorlds(w)); };
  assert.deepEqual(moved(() => {}), []);
  const pct = live.real.planningForecast.planningHours[7].projectedSocPct;
  assert.match(moved((w) => { w.real.planningForecast.planningHours[7].projectedSocPct = pct + 0.1; }).join(), /^real\.planningForecast\.planningHours: golden "#[0-9a-f]{10}" ≠ live "#[0-9a-f]{10}"$/);
  // A figure moved by 1 part in 10⁹ is a difference; by its last binary digit, as another machine's sum can be, it is not.
  const bias = live.real.planningForecast.planningPvBiasFactor;
  assert.ok(!Number.isInteger(bias) && bias > 1 && bias < 2, `a figure with a fraction (${bias})`);
  assert.equal(moved((w) => { w.real.planningForecast.planningPvBiasFactor = bias * (1 + 1e-9); }).length, 1);
  const lastBit = (w: Worlds): void => { w.real.planningForecast.planningPvBiasFactor = bias + Number.EPSILON; };
  assert.deepEqual(moved(lastBit), []);
  const w1 = structuredClone(live); lastBit(w1);
  assert.equal(digestDiff(digestWorlds(live, true), digestWorlds(w1, true)).length, 1, 'an exact comparison sees it');
  assert.deepEqual(moved((w) => { w.dark.forecast.forecastPvWhNext24 = 1; }), ['dark.forecast.forecastPvWhNext24: golden 0 ≠ live 1']);
  assert.equal(moved((w) => { delete w.mixed.runway.hoursToEmpty; }).length, 1, 'a field gone');
  assert.deepEqual(moved((w) => { w.mixed.runway.added = true; }), ['mixed.runway.added: golden undefined ≠ live true']);
  assert.deepEqual(moved((w) => { const { generatedAt, ...rest } = w.identity.runway; w.identity.runway = { ...rest, generatedAt }; }), ['identity.runway: the JSON differs (field order)']);
  assert.deepEqual(moved((w) => { w.real.forecastAlerts.push({ id: 'x' }); }), ['real.forecastAlerts.0: golden undefined ≠ live {"id":"x"}']);
  assert.deepEqual(moved((w) => { delete w.dark.clipping; }), ['dark.clipping: only in the golden']);
  assert.equal(moved((w) => { delete w.identity; }).length, Object.keys(live.identity).length, 'a world gone');
  // The hash covers the whole report, whatever the fields show.
  assert.notEqual(digestReport({ a: 'x'.repeat(100) }).sha256, digestReport({ a: 'x'.repeat(99) + 'y' }).sha256);
});

test('★★ the golden holds what it claims: the real world is the not-forecast state, the planning layer is on the panel there, and each world reports', async () => {
  // The figures are read from the live capture, which the test above holds to the golden.
  const g = await plainCapture();
  const reports = ['forecast', 'runway', 'forecastAlerts', 'forecastDayAlerts', 'clipping', 'probabilisticForecast', 'multiDayForecast', 'planningForecast', 'planningProbabilisticForecast', 'planningMultiDayForecast'];
  for (const at of [g, golden()]) {
    assert.deepEqual(Object.keys(at), ['dark', 'mixed', 'identity', 'real']);
    for (const w of Object.values(at)) {
      assert.deepEqual(Object.keys(w), reports);
      for (const k of reports) assert.ok(w[k] != null, `${k} captured`);
    }
  }
  assert.equal(g.real.forecast.pvForecastUnavailable, true, 'no Core PV in the forecast window');
  assert.deepEqual(g.real.forecast.solarModelSns, []);
  assert.equal(g.real.planningForecast.planningPvBasis, 'panel');
  assert.equal(g.real.planningForecast.planningVerdict.state, 'pass');
  assert.equal(g.real.runway.unavailable, null, 'a real runway projection');
  assert.equal(g.dark.forecast.pvForecastUnavailable, false, 'the dark world is the restored state');
  assert.equal(g.identity.planningForecast.identity, true);
  assert.equal(g.mixed.planningForecast.planningPvBasis, 'mixed');
  for (const w of ['dark', 'mixed', 'real']) assert.deepEqual(g[w].forecastDayAlerts.map((a: any) => a.id), ['forecast-soc-dip'], `${w}: the projected dip is on`);
});

test('★★★ with the panel solar basis built and counted by the runway first, every night-plan report and every figure on the Cores\' own series is the same to the byte as without it, and that of v1.216.7', async () => {
  const out = JSON.parse(await capture(true)) as { reports: Worlds; display: Record<string, any>; alarm: Record<string, any>; variants: Record<string, any> };
  assert.deepEqual(digestDiff(digestWorlds(await plainCapture(), true), digestWorlds(out.reports, true)), [], 'a report moved with the display basis built');
  assert.deepEqual(digestDiff(golden(), digestWorlds(out.reports)), [], 'a report differs from v1.216.7');
  // The display was built where it should be (the real state) and nowhere else.
  assert.ok(out.display.real != null, 'the real state: built and served');
  assert.equal(out.display.real.forecastTs, out.reports.real.forecast.generatedAt);
  assert.ok(out.display.real.pvWhNext24 > 0);
  for (const w of ['dark', 'mixed', 'identity']) assert.equal(out.display[w], null, `${w}: no panel display basis`);
  // v1.220.0 — and the alarm basis counted it, before the reports above were built, in the two worlds whose check passed (the
  // mixed world has no panel reading of Core 1's slot, so no whole day to check).
  assert.deepEqual(Object.fromEntries(Object.entries(out.alarm).map(([w, a]) => [w, [a.basis, a.why]])),
    { dark: ['panel', null], mixed: ['cores', 'few-days'], identity: ['cores', null], real: ['panel', null] });
  // The variants: the basis built on the real state, then the device map moves on; nothing alarm-facing moves.
  assert.deepEqual(Object.keys(out.variants), ['replayed', 'offline', 'oldReading', 'coreReturned', 'secondPanel']);
  for (const [name, v] of Object.entries(out.variants)) {
    assert.equal(v.builtOn, true, `${name}: the basis was built first`);
    assert.deepEqual(digestDiff(digestWorlds({ [name]: v.plain }, true), digestWorlds({ [name]: v.withDisplay }, true)), [], `${name}: the reports are the same with the display built`);
  }
  // Not fresh: the last basis is still served beside the forecast; a Core back or a second panel: none.
  for (const name of ['replayed', 'offline', 'oldReading']) assert.equal(out.variants[name].served, true, name);
  for (const name of ['coreReturned', 'secondPanel']) assert.equal(out.variants[name].served, false, name);
  // v1.220.0 — the alarm basis stands on all of them but the second panel, whose Cores its checks do not cover.
  for (const name of ['replayed', 'offline', 'oldReading', 'coreReturned']) assert.equal(out.variants[name].alarm.basis, 'panel', name);
  assert.equal(out.variants.secondPanel.alarm.why, 'other-panel');
});
