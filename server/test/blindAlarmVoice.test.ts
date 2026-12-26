/**
 * v1.222.0 — WHAT THE VOICE SAYS OF "RESERVE ALARM BLIND" (src/blindAlarmVoice.ts), in both languages.
 *
 * A spoken pass that outlasts its time limit is not played at all, and the first of two passes is measured to hold 345
 * characters. Read from its detail, this alarm's critical ran to 370 and 399 characters for the house panel while no pool
 * percent is held, and further for another panel, whose title names it twice; where its first sentence alone filled the
 * cut, the voice stopped before the one sentence that says whether anything still watches the pool. The Spanish pass read
 * the English title and the English detail in the Spanish voice.
 *
 * So: every state of the ladder, at every form of the age, at every percent, for the house panel and under every length of
 * another panel's name, gives an announcement of at most 345 characters that still says what the ladder reads. Lengths are
 * those of the broadcast's own messages (ttsService.ts), never an estimate. What the alarm's producers hand to this
 * function in each real outage: test/ladderPanelOutage.test.ts and test/ladderStandInOutage.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { buildAlertMessage, buildAlertMessageEs, verbalizeForTts, verbalizeForTtsEs } = await import('../src/ttsService.js');
const { blindAlarmVoice, ageEs } = await import('../src/blindAlarmVoice.js');
const { POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS: ONE_PASS } = await import('../src/poolOut.js');

type Reads = Parameters<typeof blindAlarmVoice>[3];
type Raised = Parameters<typeof blindAlarmVoice>[0];

/** The alarm as its producers raise it (alerts.ts), without its spoken fields. `name`: another panel's; null: the house's. */
const raised = (name: string | null, critical: boolean): Raised => ({
  id: name == null ? 'reserve-alarm-blind' : 'reserve-alarm-blind-PANEXXX00XXX0002',
  severity: critical ? 'critical' : 'warning',
  category: 'Connectivity',
  device: name ?? 'House Panel',
  title: `${name == null ? 'Reserve' : `${name}: reserve`} alarm blind${critical ? ' — off-grid' : ''}`,
  detail: 'the text of the card and the push, which the voice does not read',
});
const say = (name: string | null, critical: boolean, age: string, reads: Reads) => {
  const alert = raised(name, critical);
  const voice = blindAlarmVoice(alert, name, age, reads);
  const level = critical ? 'red' : 'yellow';
  return { ...voice, en: buildAlertMessage(level, [{ ...alert, ...voice }]), es: buildAlertMessageEs(level, [{ ...alert, ...voice }]) };
};
const EVERY_STATE = (pct: number): Reads[] => [
  { state: 'older', pct }, { state: 'unconfirmed', pct }, { state: 'cores', pct }, { state: 'old-cores', pct }, { state: 'online', pct },
  { state: 'kept-cores', pct, cores: 100 }, { state: 'nothing' }, { state: 'off' },
];
/** Every age fmtAge can print of an alarm raised after 15 minutes: minutes to 89, hours to 47, then days. */
const AGES = [
  ...Array.from({ length: 75 }, (_, i) => `${15 + i} min`), ...Array.from({ length: 46 }, (_, i) => `${2 + i} h`), ...[2, 3, 9, 10, 99, 100, 365].map((d) => `${d} d`),
];

test('★★★ the house panel: every state of the ladder is said, in both languages, in these words', () => {
  const table = EVERY_STATE(18).map((reads) => { const v = say(null, true, '62 min', reads); return [reads.state, v.spokenDetail, v.spokenDetailEs]; });
  const EN = 'SHP2 backup-pool telemetry has been unreadable for 62 min. The SoC alarm ladder';
  const ES = 'La reserva lleva 62 minutos sin lectura. La alarma de nivel de carga';
  assert.deepEqual(table, [
    ['older', `${EN} is not following the pool: it holds an older reading, 18%.`, `${ES} no sigue la reserva: conserva una lectura anterior, 18%.`],
    ['unconfirmed', `${EN} reads the panel's last figure, 18%, not confirmed as live.`, `${ES} usa el último dato del panel, 18%, sin confirmar.`],
    ['cores', `${EN} reads the mean of the pool's Cores, 18%.`, `${ES} usa el promedio de sus Cores, 18%.`],
    ['old-cores', `${EN} is not following the pool: it holds an old Core mean, 18%.`, `${ES} no sigue la reserva: conserva un promedio anterior, 18%.`],
    ['online', `${EN} reads the mean of the pool's Cores listed online, 18%.`, `${ES} usa el promedio de sus Cores en línea, 18%.`],
    ['kept-cores', `${EN} reads the panel's last figure, 18%; Cores at 100%.`, `${ES} usa el último dato del panel, 18%; Cores al 100%.`],
    ['nothing', `${EN} is dark: it has no Core to read.`, `${ES} está a ciegas: no tiene ningún Core que leer.`],
    ['off', `${EN} is switched off.`, `${ES} está desactivada.`],
  ]);
  assert.equal(say(null, true, '62 min', { state: 'cores', pct: 18 }).spokenTitleEs, 'Alarma de reserva a ciegas, sin red eléctrica');
  assert.equal(say(null, false, '20 min', { state: 'cores', pct: 18 }).spokenTitleEs, 'Alarma de reserva a ciegas');
});

test('★★★ the house panel: at every age, percent and state the critical and the warning fit one spoken pass, in both languages', () => {
  const most = { critical: { en: 0, es: 0 }, warning: { en: 0, es: 0 } };
  for (const critical of [true, false]) {
    for (const age of AGES) {
      // Every percent at one age, and one of each number of digits at every age: a length is the sum of the two.
      for (const pct of age === '62 min' ? Array.from({ length: 101 }, (_, i) => i) : [0, 9, 18, 99, 100]) {
        for (const reads of EVERY_STATE(pct)) {
          const v = say(null, critical, age, reads);
          const m = most[critical ? 'critical' : 'warning'];
          m.en = Math.max(m.en, v.en.length);
          m.es = Math.max(m.es, v.es.length);
          // The house panel's first wording always fits, in both languages: nothing of it is ever left out. So with a percent
          // held and an age under 48 hours the English one is what v1.220.3 and v1.221.0 spoke where they named the ladder.
          assert.ok(v.spokenDetail.startsWith(`SHP2 backup-pool telemetry has been unreadable for ${age}. The SoC alarm ladder `), v.spokenDetail);
          assert.ok(v.spokenDetailEs.startsWith(`La reserva lleva ${ageEs(age)} sin lectura. La alarma de nivel de carga `), v.spokenDetailEs);
          // Where the ladder does not follow the pool the night can look safer than it is: both languages say it.
          const stale = reads.state === 'older' || reads.state === 'old-cores';
          assert.equal(v.spokenDetail.includes('is not following the pool'), stale, v.spokenDetail);
          assert.equal(v.spokenDetailEs.includes('no sigue la reserva'), stale, v.spokenDetailEs);
        }
      }
    }
  }
  assert.equal(ONE_PASS, 345);
  assert.deepEqual(most, { critical: { en: 341, es: 343 }, warning: { en: 225, es: 207 } }, 'as docs/reference/10-audible-broadcast.md states');
});

test('★★★ another panel: under any name of up to 55 characters, as they are spoken, the critical fits one spoken pass in English, up to 36 in Spanish, and says what the ladder reads; a longer one gets the shortest wording', () => {
  const NAME = 'Smart Home Panel 2 of the detached garage and the workshop behind it, second one on the wall';
  const ladderSaid = (reads: Reads, text: string): boolean => (reads.state === 'nothing' ? /alarm ladder is dark|alarma de nivel(?: de carga)? está a ciegas/ : reads.state === 'off' ? /alarm ladder is switched off|alarma de nivel(?: de carga)? está desactivada/ : new RegExp(`(alarm ladder|alarma de nivel) .*${reads.pct}%`)).test(text);
  const firstTooLong = { en: 999, es: 999 };
  for (let n = 1; n <= NAME.length; n++) {
    const name = NAME.slice(0, n).replace(/ $/, 'x');
    for (const critical of [true, false]) {
      for (const age of ['15 min', '89 min', '2 h', '47 h', '3 d', '365 d']) {
        for (const pct of [0, 18, 100]) {
          for (const reads of EVERY_STATE(pct)) {
            const v = say(name, critical, age, reads);
            const where = `${n} characters, ${age}, ${reads.state}: `;
            assert.ok(ladderSaid(reads, v.spokenDetail), where + v.spokenDetail);
            assert.ok(ladderSaid(reads, v.spokenDetailEs), where + v.spokenDetailEs);
            if (v.en.length > ONE_PASS) firstTooLong.en = Math.min(firstTooLong.en, n);
            if (v.es.length > ONE_PASS) firstTooLong.es = Math.min(firstTooLong.es, n);
          }
        }
      }
    }
  }
  assert.deepEqual(firstTooLong, { en: 56, es: 37 }, 'as docs/reference/10-audible-broadcast.md states');
  // A name is counted as it is SPOKEN: the voice says "SHP2 240V 200A" as "smart panel 240 volts 200 amps", twice in a
  // critical. The Spanish pass reads a name as it is written.
  for (const own of ['SHP2 200A Detached Workshop and Garage Subpanel', 'SHP2 Workshop, 240V 200A Garage Subpanel', 'SHP2 240V 200A Detached Workshop Garage Subpanel', 'Workshop 240V 200A', 'Garage SHP2, 100A']) {
    const fits = { en: verbalizeForTts(own).length < firstTooLong.en, es: own.length < firstTooLong.es };
    for (const age of ['15 min', '89 min', '47 h', '365 d']) {
      for (const reads of EVERY_STATE(100)) {
        const v = say(own, true, age, reads);
        if (fits.en) assert.ok(v.en.length <= ONE_PASS, `${v.en.length}: ${v.en}`);
        if (fits.es) assert.ok(v.es.length <= ONE_PASS, `${v.es.length}: ${v.es}`);
      }
    }
  }
  assert.ok(say('SHP2 240V 200A Detached Workshop Garage Subpanel', true, '89 min', { state: 'older', pct: 100 }).en.length > ONE_PASS, 'control: 48 characters written, more than the limit spoken');
  // The shortest wordings: what is left beside a name that fills the pass by itself.
  const long = say(NAME, true, '62 min', { state: 'old-cores', pct: 18 });
  assert.deepEqual([long.spokenDetail, long.spokenDetailEs], ['Its alarm ladder holds an old Core mean, 18%.', 'Su alarma de nivel conserva un promedio anterior, 18%.']);
});

test('★★★ another panel: the longest and the shortest wording of every state, in both languages', () => {
  const FULL = 'Garage Panel';
  const TIGHT = 'Smart Home Panel 2 of the detached garage and the workshop behind it, second one on the wall';
  // A warning says its title once: the longest wording fits. Under the long name nothing does, and the shortest is said.
  const table = EVERY_STATE(18).map((reads) => {
    const [a, b] = [say(FULL, false, '20 min', reads), say(TIGHT, true, '62 min', reads)];
    return [reads.state, a.spokenDetail, a.spokenDetailEs, b.spokenDetail, b.spokenDetailEs];
  });
  const EN = 'Garage Panel backup-pool telemetry has been unreadable for 20 min. Its SoC alarm ladder';
  const ES = 'Su reserva lleva 20 minutos sin lectura. Su alarma de nivel de carga';
  assert.deepEqual(table, [
    ['older', `${EN} is not following the pool: it holds an older reading, 18%.`, `${ES} no sigue la reserva: conserva una lectura anterior, 18%.`, 'Its alarm ladder holds an older reading, 18%.', 'Su alarma de nivel conserva una lectura anterior, 18%.'],
    ['unconfirmed', `${EN} reads the panel's last figure, 18%, not confirmed as live.`, `${ES} usa el último dato del panel, 18%, sin confirmar.`, 'Its alarm ladder reads 18%, not confirmed as live.', 'Su alarma de nivel usa 18%, sin confirmar.'],
    ['cores', `${EN} reads the mean of its Cores, 18%.`, `${ES} usa el promedio de sus Cores, 18%.`, 'Its alarm ladder reads its Cores, 18%.', 'Su alarma de nivel usa sus Cores, 18%.'],
    ['old-cores', `${EN} is not following the pool: it holds an old Core mean, 18%.`, `${ES} no sigue la reserva: conserva un promedio anterior, 18%.`, 'Its alarm ladder holds an old Core mean, 18%.', 'Su alarma de nivel conserva un promedio anterior, 18%.'],
    ['online', `${EN} reads the mean of its Cores listed online, 18%.`, `${ES} usa el promedio de sus Cores en línea, 18%.`, 'Its alarm ladder reads its Cores online, 18%.', 'Su alarma de nivel usa sus Cores en línea, 18%.'],
    ['kept-cores', `${EN} reads the panel's last figure, 18%; Cores at 100%.`, `${ES} usa el último dato del panel, 18%; Cores al 100%.`, 'Its alarm ladder holds an older reading, 18%.', 'Su alarma de nivel conserva una lectura anterior, 18%.'],
    ['nothing', `${EN} is dark: it has no Core to read.`, `${ES} está a ciegas: no tiene ningún Core que leer.`, 'Its alarm ladder is dark.', 'Su alarma de nivel está a ciegas.'],
    ['off', `${EN} is switched off.`, `${ES} está desactivada.`, 'Its alarm ladder is switched off.', 'Su alarma de nivel está desactivada.'],
  ]);
  assert.equal(say(FULL, true, '62 min', { state: 'nothing' }).spokenTitleEs, 'Garage Panel: alarma de reserva a ciegas, sin red eléctrica');
  assert.equal(say(FULL, false, '20 min', { state: 'nothing' }).spokenTitleEs, 'Garage Panel: alarma de reserva a ciegas');
  // A percent is said as the card prints it: rounded, never cut.
  assert.match(say(FULL, false, '20 min', { state: 'cores', pct: 17.6 }).en, /reads the mean of its Cores, 18 percent\.$/);
});

test('★★★ the wording is the LONGEST that fits: one character less of room moves it to the next, in both languages, a critical\'s and a warning\'s each by its own announcement', () => {
  const name = 'Garage Panel';
  const reads: Reads = { state: 'older', pct: 18 };
  const EN = [
    `${name} backup-pool telemetry has been unreadable for 62 min. Its SoC alarm ladder is not following the pool: it holds an older reading, 18%.`,
    'Its pool has been unreadable for 62 min. Its SoC alarm ladder is not following the pool: it holds an older reading, 18%.',
    'Its pool has been unreadable for 62 min. Its alarm ladder holds an older reading, 18%.',
    'Unreadable for 62 min. Its alarm ladder holds an older reading, 18%.',
    'Its alarm ladder holds an older reading, 18%.',
  ];
  const ES = [
    'Su reserva lleva 62 minutos sin lectura. Su alarma de nivel de carga no sigue la reserva: conserva una lectura anterior, 18%.',
    'Su reserva lleva 62 minutos sin lectura. Su alarma de nivel conserva una lectura anterior, 18%.',
    'Sin lectura desde hace 62 minutos. Su alarma de nivel conserva una lectura anterior, 18%.',
    'Su alarma de nivel conserva una lectura anterior, 18%.',
  ];
  // A critical says its title twice, a warning once: the same wording makes two lengths, and each is held to its own.
  for (const critical of [true, false]) {
    const alert = raised(name, critical);
    const level = critical ? 'red' : 'yellow';
    const spokenTitleEs = `${name}: alarma de reserva a ciegas${critical ? ', sin red eléctrica' : ''}`;
    for (const [i, spokenDetail] of EN.entries()) {
      const whole = buildAlertMessage(level, [{ ...alert, spokenDetail }]).length;
      assert.equal(blindAlarmVoice(alert, name, '62 min', reads, whole).spokenDetail, spokenDetail, `${level}: at exactly its own length`);
      assert.equal(blindAlarmVoice(alert, name, '62 min', reads, whole - 1).spokenDetail, EN[Math.min(i + 1, EN.length - 1)], `${level}: with one character less`);
    }
    for (const [i, spokenDetailEs] of ES.entries()) {
      const whole = buildAlertMessageEs(level, [{ ...alert, spokenTitleEs, spokenDetailEs }]).length;
      assert.equal(blindAlarmVoice(alert, name, '62 min', reads, whole).spokenDetailEs, spokenDetailEs, `${level}: at exactly its own length`);
      assert.equal(blindAlarmVoice(alert, name, '62 min', reads, whole - 1).spokenDetailEs, ES[Math.min(i + 1, ES.length - 1)], `${level}: with one character less`);
    }
  }
});

test("★★★ critical on the Cores' word alone, the alarm is said as the warning the voice takes it for: its title once, no word of the grid being out, the wording a warning's room allows", () => {
  // As alerts.ts raises it there: the card critical, voiceSeverity 'warning', the title without "off-grid". The broadcast
  // hands the voice the alert at the severity of voiceSeverity (broadcast.ts speakableAlerts).
  const NAME = 'Smart Home Panel 2 of the detached garage'; // 41 characters: a warning's first wording fits, a critical's does not
  for (const name of [null, 'Garage Panel', NAME]) {
    for (const age of ['62 min', '2 h', '3 d']) {
      for (const reads of EVERY_STATE(9)) {
        const warning = raised(name, false);
        const card: Raised = { ...warning, severity: 'critical', voiceSeverity: 'warning' };
        const voice = blindAlarmVoice(card, name, age, reads);
        assert.deepEqual(voice, blindAlarmVoice(warning, name, age, reads), `${name}, ${age}, ${reads.state}: the words of the warning`);
        assert.doesNotMatch(voice.spokenTitleEs, /sin red/);
        for (const said of [buildAlertMessage('yellow', [{ ...warning, ...voice }]), buildAlertMessageEs('yellow', [{ ...warning, ...voice }])]) assert.ok(said.length <= ONE_PASS, said);
      }
    }
  }
  const long = blindAlarmVoice({ ...raised(NAME, false), severity: 'critical', voiceSeverity: 'warning' }, NAME, '62 min', { state: 'older', pct: 9 });
  assert.equal(long.spokenDetail, `${NAME} backup-pool telemetry has been unreadable for 62 min. Its SoC alarm ladder is not following the pool: it holds an older reading, 9%.`);
  assert.notEqual(long.spokenDetail, blindAlarmVoice(raised(NAME, true), NAME, '62 min', { state: 'older', pct: 9 }).spokenDetail, 'a critical under that name has room for less');
  // A name so long that not even a warning's first wording fits: it is still measured, and shortened.
  const wall = 'Smart Home Panel 2 of the detached garage and the workshop behind it, second one on the wall';
  const tight = blindAlarmVoice({ ...raised(wall, false), severity: 'critical', voiceSeverity: 'warning' }, wall, '62 min', { state: 'older', pct: 9 });
  assert.equal(tight.spokenDetail, 'Its pool has been unreadable for 62 min. Its SoC alarm ladder is not following the pool: it holds an older reading, 9%.');
  const longest = `${wall}, the one with the grey door`.padEnd(160, ' x'); // a Spanish warning has room under any shorter name
  assert.equal(
    blindAlarmVoice({ ...raised(longest, false), severity: 'critical', voiceSeverity: 'warning' }, longest, '62 min', { state: 'older', pct: 9 }).spokenDetailEs,
    'Su reserva lleva 62 minutos sin lectura. Su alarma de nivel conserva una lectura anterior, 9%.',
  );
});

test('★★ the Spanish pass of this alarm is Spanish: the title, the age and the ladder, with no English word left in it', () => {
  const ENGLISH = /\b(the|its|pool|reads?|reading|telemetry|unreadable|alarm|ladder|blind|off|grid|panel's|figure|minutes?|hours?|days?|percent|mean|following|holds?|dark|reporting|critical|connectivity|state of charge)\b/i;
  for (const critical of [true, false]) {
    for (const age of ['20 min', '2 h', '3 d']) {
      for (const reads of EVERY_STATE(18)) {
        const { es } = say(null, critical, age, reads);
        assert.doesNotMatch(es, ENGLISH, es);
        assert.match(es, critical ? /^Alarma crítica\. Alarma crítica\. Conectividad\. Alarma de reserva a ciegas, sin red eléctrica\. / : /^Alarma de alta prioridad\. Conectividad\. Alarma de reserva a ciegas\. /);
      }
    }
  }
  assert.equal(
    say('Garage Panel', true, '3 d', { state: 'cores', pct: 9 }).es,
    'Alarma crítica. Alarma crítica. Conectividad. Garage Panel: alarma de reserva a ciegas, sin red eléctrica. Su reserva lleva 3 días sin lectura. Su alarma de nivel de carga usa el promedio de sus Cores, 9 por ciento. Confirme en la consola. Repito. Alarma crítica. Alarma crítica. Garage Panel: alarma de reserva a ciegas, sin red eléctrica.',
  );
});

test('★★ an alert that carries no Spanish form is read in Spanish as before: the family\'s title where it has one, and the English detail', () => {
  const plain = { ...raised(null, true), title: 'Some other alarm', detail: 'The detail of another alarm.' };
  const before = buildAlertMessageEs('red', [plain]);
  assert.match(before, /Some other alarm\. The detail of another alarm\./);
  assert.match(buildAlertMessageEs('red', [{ ...plain, spokenDetail: 'Its own spoken form.' }]), /Some other alarm\. Its own spoken form\./);
  // Each of the two fields counts by itself.
  assert.match(buildAlertMessageEs('red', [{ ...plain, spokenTitleEs: 'Otra alarma' }]), /Otra alarma\. The detail of another alarm\./);
  assert.match(buildAlertMessageEs('red', [{ ...plain, spokenDetailEs: 'El detalle, 9%.' }]), /Some other alarm\. El detalle, 9 por ciento\./);
  // And the English pass never reads them.
  assert.equal(buildAlertMessage('red', [{ ...plain, spokenTitleEs: 'Otra alarma', spokenDetailEs: 'El detalle.' }]), buildAlertMessage('red', [plain]));
});

test('★★ an age in Spanish words, as alerts.ts prints it', () => {
  assert.deepEqual(['45s', '1s', '15 min', '1 min', '89 min', '2 h', '1 h', '47 h', '2 d', '1 d', '365 d'].map(ageEs), ['45 segundos', '1 segundo', '15 minutos', '1 minuto', '89 minutos', '2 horas', '1 hora', '47 horas', '2 días', '1 día', '365 días']);
  assert.equal(ageEs('a while'), 'a while', 'an age it does not know is left as it is');
});

test('★★★ the voice reads an age in days as days: "2 d" was read as the letter; a name with a "d" behind a number is no age', () => {
  assert.equal(verbalizeForTts('unreadable for 2 d.'), 'unreadable for 2 days.');
  assert.equal(verbalizeForTts('unreadable for 14 d — the reserve alarms cannot see the pool'), 'unreadable for 14 days, the reserve alarms cannot see the pool');
  assert.equal(verbalizeForTts('dark for 365 d, 3 d of them'), 'dark for 365 days, 3 days of them');
  // What fmtAge (alerts.ts) prints and nothing wider: one space, a small d, nothing word-like behind it. A circuit, a Core
  // and a panel are called what their owner calls them, and the alert that names one is acted on by that name.
  for (const name of ['3d printer', '3D printer', '2d Floor Lights', '2D Floor', 'Barn 2d', 'Apt 4d', 'Unit 4-2D', 'Shop 2-3D saw', 'Bedroom 2D', 'Shop 3 D printer', 'Nave 3 días', "Cote 2 d'eau", 'Bay 3 d2', 'error 0x3d', 'the 3rd slot', '3 degrees', '12 devices', 'step 2do']) {
    assert.equal(verbalizeForTts(name), name);
    assert.equal(verbalizeForTts(`${name} drawing`), `${name} drawing`);
  }
  assert.equal(verbalizeForTts('Zone 2–3d'), 'Zone 2 to 3d', 'a long dash between two numbers is "to", as before');
  // Read twice (an alert's text can pass through more than once) it stays the same.
  assert.equal(verbalizeForTts(verbalizeForTts('unreadable for 2 d.')), 'unreadable for 2 days.');
  assert.equal(verbalizeForTtsEs('lleva 3 días sin lectura'), 'lleva 3 días sin lectura');
});
