/**
 * v1.230.0 — what an error code of a DELTA Pro Ultra says, in EcoFlow's own words where its public code list for the unit has it.
 *
 * The list names some thirty of the codes the units send; for the others it refers to EcoFlow's after-sales service. A code that is not on
 * it is said to be not on it: nothing here guesses.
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

/** EcoFlow's meaning of `code`, or null when its public list does not have it. */
export const errorCodeMeaning = (code: number): string | null => MEANINGS.get(code) ?? null;

/** The sentence an alarm on `code` carries, with a space in front of it. */
export function errorCodeSentence(code: number): string {
  const meaning = errorCodeMeaning(code);
  return meaning != null
    ? ` EcoFlow's code list: ${meaning}.`
    : " EcoFlow's public code list does not have this code; EcoFlow support can say what it means.";
}
