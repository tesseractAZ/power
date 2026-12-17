/**
 * v1.217.0 — the night plan's planning layer and the alarm basis are unchanged by the panel display basis.
 *
 * v1.217.0 builds a display-only solar basis for the forecast cards from the night plan's own derivation
 * (analytics/panelBasisInputs.ts, read as of today, with a no-save flag and two added counts). The night plan
 * drives device writes, and the alarm basis drives the runway alarm, the projected-dip and forecast-runtime alerts
 * and Home Assistant's projected-low sensors: neither may move. Property tests cannot show that (a changed start
 * SoC, bias, ceiling or curve still has "some PV > 0"), so this holds the whole output to the byte.
 *
 * test/fixtures/planningGoldenCapture.ts builds, with the clock frozen, in a child process with TZ=America/Phoenix
 * and a reduced environment: per world (dark, mixed, identity, and real — every Core dark past the 30-day window),
 * planningForecast, planningProbabilisticForecast and multiDayForecast {basis: 'planning'}, and the alarm-basis
 * reports forecast, runway, forecastAlerts, probabilisticForecast and multiDayForecast. planningGolden.v12167.json
 * is that capture on v1.216.7 (3d9bbaa9), taken before any v1.217.0 source change; the current tree must write the
 * same to the byte — and the same again with the panel display basis built first in every world, and in the
 * variants (the panel's reading replayed, offline or old, a Core returned, a second panel) with and without it.
 * Test serials are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** The first line at which two texts differ, with both sides. */
function firstLineDiff(a: string, b: string): string | null {
  const al = a.split('\n');
  const bl = b.split('\n');
  for (let i = 0; i < Math.max(al.length, bl.length); i++) {
    if (al[i] !== bl[i]) return `line ${i + 1}: golden ${JSON.stringify(al[i])} ≠ live ${JSON.stringify(bl[i])}`;
  }
  return null;
}

test('★★★ the night plan\'s planning layer and the alarm basis are byte-identical to v1.216.7 in the dark, mixed, identity and real worlds', async () => {
  const golden = readFileSync(GOLDEN, 'utf8');
  const live = await capture();
  assert.equal(firstLineDiff(golden, live), null, 'the capture differs from v1.216.7');
  assert.equal(live, golden);
});

test('★★ the golden holds what it claims: the real world is the not-forecast state, the planning layer is on the panel there, and each world reports', () => {
  const g = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, Record<string, any>>;
  assert.deepEqual(Object.keys(g), ['dark', 'mixed', 'identity', 'real']);
  for (const w of Object.values(g)) {
    for (const k of ['forecast', 'runway', 'forecastAlerts', 'probabilisticForecast', 'multiDayForecast', 'planningForecast', 'planningProbabilisticForecast', 'planningMultiDayForecast']) {
      assert.ok(w[k] != null, `${k} captured`);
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
});

test('★★★ with the forecast cards\' panel display basis built first, every alarm and night-plan report is still byte-identical to v1.216.7', async () => {
  const golden = readFileSync(GOLDEN, 'utf8');
  const out = JSON.parse(await capture(true)) as { reports: unknown; display: Record<string, any>; variants: Record<string, any> };
  const live = JSON.stringify(out.reports, null, 1) + '\n';
  assert.equal(firstLineDiff(golden, live), null, 'a report moved with the display basis built');
  assert.equal(live, golden);
  // The display was built where it should be (the real state) and nowhere else.
  assert.ok(out.display.real != null, 'the real state: built and served');
  assert.equal(out.display.real.forecastTs, (out.reports as any).real.forecast.generatedAt);
  assert.ok(out.display.real.pvWhNext24 > 0);
  for (const w of ['dark', 'mixed', 'identity']) assert.equal(out.display[w], null, `${w}: no panel display basis`);
  // The variants: the basis built on the real state, then the device map moves on; nothing alarm-facing moves.
  assert.deepEqual(Object.keys(out.variants), ['replayed', 'offline', 'oldReading', 'coreReturned', 'secondPanel']);
  for (const [name, v] of Object.entries(out.variants)) {
    assert.equal(v.builtOn, true, `${name}: the basis was built first`);
    assert.deepEqual(v.withDisplay, v.plain, `${name}: the reports are the same with the display built`);
  }
  // Not fresh: the last basis is still served beside the forecast; a Core back or a second panel: none.
  for (const name of ['replayed', 'offline', 'oldReading']) assert.equal(out.variants[name].served, true, name);
  for (const name of ['coreReturned', 'secondPanel']) assert.equal(out.variants[name].served, false, name);
});
