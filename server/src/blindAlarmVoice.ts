/**
 * v1.222.0 — WHAT THE VOICE SAYS OF "RESERVE ALARM BLIND", in both languages (alerts.ts, both producers).
 *
 * The broadcast reads an alert's title, then its spoken form (Alert.spokenDetail) or, with none, the first 200 characters
 * of its detail (ttsService.ts shortenDetail); a critical says its title twice around that. A spoken pass that outlasts
 * its time limit is not played at all (audioRenderer.ts), and the first of two passes is measured to hold 345 characters
 * at a 20 s limit (poolOut.ts POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS). This alarm's detail is written for the push and the
 * card. Read from it, the house panel's critical ran to 370 and 399 characters while no pool percent is held, and
 * another panel's, whose title and lead name that panel three times, to 402 under a name of twelve characters. Where the
 * lead alone filled the cut, the voice stopped before the one sentence that says whether anything still watches the pool.
 *
 * So every state of the alarm has a spoken form: how long the pool has been unread, and what the SoC alarm ladder (the
 * audible "Backup pool at N percent") is doing meanwhile. It is the first of a few wordings, longest first, whose whole
 * announcement fits one pass: the room left beside another panel's title depends on that panel's name. The announcement
 * is built with the broadcast's own function and measured, not estimated. While a percent of the panel is held and the age
 * is under 48 hours, the house panel's English announcement is the one v1.220.3 and v1.221.0 speak, wherever that named the
 * ladder; with none held it is shorter than theirs. The Spanish pass says the same two things in Spanish: it read the
 * English title and the English detail in the Spanish voice.
 */
import { buildAlertMessage, buildAlertMessageEs } from './ttsService.js';
import { POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS } from './poolOut.js';
import type { Alert } from './alerts.js';

/**
 * What the SoC alarm ladder of the unread pool reads. The voice gets whole percents and no comparison.
 *   older        the panel's kept figure, which is not live;
 *   unconfirmed  the panel's figure from a first new body, not confirmed yet;
 *   cores        the mean of the pool's Cores, each heard on its own stream, below the kept figure (ladderFeed.ts);
 *   old-cores    a mean of them that is not one of now: the last such mean, held while the Cores are not all heard; or, with no
 *                percent of the panel held, the mean of those listed online while none of them brings anything new;
 *   kept-cores   the panel's kept figure, with the pool's Cores (`cores`) read at or above it;
 *   online       no percent of the panel is held: the mean of its Cores listed online;
 *   nothing      no percent of the panel is held and there is no such mean. That says nothing of the Cores: they may be
 *                heard on their streams while the list calls them offline, or their pool may not be known;
 *   off          the ladder is switched off (BATTERY_SOC_ALARM_ENABLED): it reads nothing at all.
 */
export type BlindLadderReads =
  | { state: 'older' | 'unconfirmed' | 'cores' | 'old-cores' | 'online'; pct: number }
  | { state: 'kept-cores'; pct: number; cores: number }
  | { state: 'nothing' }
  | { state: 'off' };

const whole = (pct: number): string => `${pct.toFixed(0)}%`;

/** The ladder's sentence and its short form. `house`: the house panel's ladder; false: another panel's. */
function ladderEn(house: boolean, r: BlindLadderReads): readonly [string, string] {
  const its = house ? 'The' : 'Its';
  const long = `${its} SoC alarm ladder`;
  const short = `${its} alarm ladder`;
  switch (r.state) {
    case 'older': return [`${long} is not following the pool: it holds an older reading, ${whole(r.pct)}.`, `${short} holds an older reading, ${whole(r.pct)}.`];
    case 'unconfirmed': return [`${long} reads the panel's last figure, ${whole(r.pct)}, not confirmed as live.`, `${short} reads ${whole(r.pct)}, not confirmed as live.`];
    case 'cores': return [`${long} reads the mean of ${house ? "the pool's Cores" : 'its Cores'}, ${whole(r.pct)}.`, `${short} reads its Cores, ${whole(r.pct)}.`];
    case 'old-cores': return [`${long} is not following the pool: it holds an old Core mean, ${whole(r.pct)}.`, `${short} holds an old Core mean, ${whole(r.pct)}.`];
    // Its short form is that of an older reading, which the kept figure is: that the Cores stand no lower is left out.
    case 'kept-cores': return [`${long} reads the panel's last figure, ${whole(r.pct)}; Cores at ${whole(r.cores)}.`, `${short} holds an older reading, ${whole(r.pct)}.`];
    case 'online': return [`${long} reads the mean of ${house ? "the pool's" : 'its'} Cores listed online, ${whole(r.pct)}.`, `${short} reads its Cores online, ${whole(r.pct)}.`];
    case 'nothing': return [`${long} is dark: it has no Core to read.`, `${short} is dark.`];
    case 'off': return [`${long} is switched off.`, `${short} is switched off.`];
  }
}

/** The same in Spanish. "Nivel de carga" is what the product calls the state of charge; "alarma de carga" alone is the
 *  charging, or the load on a circuit. "Sus Cores" are the pool's, which need not be every Core that is online. */
function ladderEs(house: boolean, r: BlindLadderReads): readonly [string, string] {
  const l = house ? 'La alarma de nivel de carga' : 'Su alarma de nivel de carga';
  const s = house ? 'La alarma de nivel' : 'Su alarma de nivel';
  switch (r.state) {
    case 'older': return [`${l} no sigue la reserva: conserva una lectura anterior, ${whole(r.pct)}.`, `${s} conserva una lectura anterior, ${whole(r.pct)}.`];
    case 'unconfirmed': return [`${l} usa el último dato del panel, ${whole(r.pct)}, sin confirmar.`, `${s} usa ${whole(r.pct)}, sin confirmar.`];
    case 'cores': return [`${l} usa el promedio de sus Cores, ${whole(r.pct)}.`, `${s} usa sus Cores, ${whole(r.pct)}.`];
    case 'old-cores': return [`${l} no sigue la reserva: conserva un promedio anterior, ${whole(r.pct)}.`, `${s} conserva un promedio anterior, ${whole(r.pct)}.`];
    case 'kept-cores': return [`${l} usa el último dato del panel, ${whole(r.pct)}; Cores al ${whole(r.cores)}.`, `${s} conserva una lectura anterior, ${whole(r.pct)}.`];
    case 'online': return [`${l} usa el promedio de sus Cores en línea, ${whole(r.pct)}.`, `${s} usa sus Cores en línea, ${whole(r.pct)}.`];
    case 'nothing': return [`${l} está a ciegas: no tiene ningún Core que leer.`, `${s} está a ciegas.`];
    case 'off': return [`${l} está desactivada.`, `${s} está desactivada.`];
  }
}

/** An age as alerts.ts fmtAge prints it ("45s", "62 min", "2 h", "3 d"), in Spanish words. */
export function ageEs(age: string): string {
  const m = /^(\d+) ?(s|min|h|d)$/.exec(age);
  if (!m) return age;
  const words = { s: 'segundo', min: 'minuto', h: 'hora', d: 'día' }[m[2] as 's' | 'min' | 'h' | 'd'];
  return `${m[1]} ${words}${m[1] === '1' ? '' : 's'}`;
}

/** The first of `wordings` whose whole announcement is at most `max` characters; with none, the last, the shortest. */
function firstThatFits(wordings: readonly string[], announce: (w: string) => string, max: number): string {
  return wordings.find((w) => announce(w).length <= max) ?? wordings[wordings.length - 1];
}

/** The spoken fields of one "Reserve alarm blind". */
export type BlindAlarmVoice = Required<Pick<Alert, 'spokenDetail' | 'spokenTitleEs' | 'spokenDetailEs'>>;

/**
 * The spoken form of `alert` (its title, severity and category as it is raised), in both languages. `panelName`: another
 * panel's name, which its title begins with; null: the house panel. `age`: how long the pool has been unread, as the
 * alert prints it. PURE.
 */
export function blindAlarmVoice(
  alert: Omit<Alert, 'spokenDetail' | 'spokenTitleEs' | 'spokenDetailEs'>,
  panelName: string | null,
  age: string,
  reads: BlindLadderReads,
  max = POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS,
): BlindAlarmVoice {
  // At the severity the VOICE takes it at (Alert.voiceSeverity): critical on the Cores' word alone, it is announced as the
  // warning it was, once and not twice, and its title says nothing of the grid.
  const heard = { ...alert, severity: alert.voiceSeverity ?? alert.severity };
  const level = heard.severity === 'critical' ? 'red' : 'yellow';
  const house = panelName == null;
  const [en, enShort] = ladderEn(house, reads);
  const [es, esShort] = ladderEs(house, reads);
  const since = ageEs(age);
  const spokenTitleEs = `${house ? 'Alarma' : `${panelName}: alarma`} de reserva a ciegas${alert.title.endsWith(' — off-grid') ? ', sin red eléctrica' : ''}`;
  return {
    spokenDetail: firstThatFits(
      [
        `${panelName ?? 'SHP2'} backup-pool telemetry has been unreadable for ${age}. ${en}`,
        `${house ? 'The' : 'Its'} pool has been unreadable for ${age}. ${en}`,
        `${house ? 'The' : 'Its'} pool has been unreadable for ${age}. ${enShort}`,
        `Unreadable for ${age}. ${enShort}`,
        enShort,
      ],
      (spokenDetail) => buildAlertMessage(level, [{ ...heard, spokenDetail }]),
      max,
    ),
    spokenTitleEs,
    spokenDetailEs: firstThatFits(
      [
        `${house ? 'La' : 'Su'} reserva lleva ${since} sin lectura. ${es}`,
        `${house ? 'La' : 'Su'} reserva lleva ${since} sin lectura. ${esShort}`,
        `Sin lectura desde hace ${since}. ${esShort}`,
        esShort,
      ],
      (spokenDetailEs) => buildAlertMessageEs(level, [{ ...heard, spokenTitleEs, spokenDetailEs }]),
      max,
    ),
  };
}
