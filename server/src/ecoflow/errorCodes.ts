/**
 * v1.230.0 — what an error code of a DELTA Pro Ultra says, in EcoFlow's own words where its public code list for the unit has it.
 *
 * The list names some thirty of the codes the units send; for the others it refers to EcoFlow's after-sales service. A code that is not on
 * it is said to be not on it: nothing here guesses.
 *
 * v1.230.1 — the EcoFlow app explains faults that the list leaves out, under numbers of its own.
 */

const MEANINGS: ReadonlyMap<number, string> = new Map([
  [66, 'communication failure with the Smart Home Panel 2'],
  [94, 'communication failure with the EV charger'],
  [103, 'overcurrent at the DC output port'],
  [171, 'overvoltage at the Low-PV input'],
  [177, 'weak-sunlight protection of the Low-PV input'],
  [274, 'overcurrent at the AC charging input'],
  [297, 'overload of the L2 bypass'],
  ...Array.from({ length: 7 }, (_, i): [number, string] => [402 + i, `overload of AC output socket ${i + 1}`]),
  [433, 'current overload'],
  [457, 'weak-sunlight failure'],
  [509, 'high temperature while discharging'],
  [510, 'low temperature while discharging'],
  [511, 'high temperature while charging'],
  [512, 'low temperature while charging'],
  [523, 'charging level protection'],
  [524, 'discharging level protection'],
]);

/**
 * v1.230.1 — what the EcoFlow app says of a fault that the public list does not have. Each entry was read off both screens at once: the code
 * the panel gives for a slot, and the number, name and advice the app shows for the unit in it. The app's number is written down, not worked
 * out: one pair is no rule for the other codes.
 */
/** `how`: the way EcoFlow's own guide does what is advised. */
export interface AppFault { app: number; en: string; es: string; advice: string; how: string }
const APP_FAULTS: ReadonlyMap<number, AppFault> = new Map([
  [63, {
    app: 1063,
    en: 'internal software communication error',
    es: 'error interno de comunicación del software',
    advice: 'force the unit to shut down, then switch it on again; if the fault stays, contact customer service',
    // Smart Home Panel 2 Installation Guide V2.2, page 19 (battery errors, "Restart the batteries"), and the DELTA Pro Ultra's manual (Power On/Off).
    how: "EcoFlow's guide: hold the unit's main power button for 2 to 3 seconds to switch it off, then for 1 second to switch it on",
  }],
]);

/** What the EcoFlow app says of `code`, or null when that is not known here. */
export const appFault = (code: number): AppFault | null => APP_FAULTS.get(code) ?? null;

/** EcoFlow's meaning of `code`, or null when its public list does not have it. */
export const errorCodeMeaning = (code: number): string | null => MEANINGS.get(code) ?? null;

/** The sentence an alarm on `code` carries, with a space in front of it. */
export function errorCodeSentence(code: number): string {
  const meaning = errorCodeMeaning(code);
  if (meaning != null) return ` EcoFlow's code list: ${meaning}.`;
  const f = appFault(code);
  return f != null
    ? ` The EcoFlow app shows it as ${f.app}, ${f.en}. Its advice: ${f.advice}. ${f.how}.`
    : " EcoFlow's public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means.";
}

/** The code as a room hears it, after "The battery unit in slot N reports": by its name where the app has one, with the number to look for. */
export function errorCodeSpoken(code: number): { en: string; es: string } {
  const f = appFault(code);
  return f != null
    ? { en: `an ${f.en}, code ${f.app} in the EcoFlow app`, es: `un ${f.es}, código ${f.app} en la aplicación de EcoFlow` }
    : { en: `error code ${code}`, es: `el código de error ${code}` };
}
