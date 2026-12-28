// A file name as it is shown. A name can hold characters that turn the reading direction of what follows: "report\u202Efdp.exe"
// then reads as "reportexe.pdf".

const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** a name without them, as it is shown; the file and what the system is asked for keep the name as it is */
export const plainName = (name: string): string => name.replace(TURNS, '')

/** a name without them in two: up to its ending, and the ending with its dot ('' for none), which is shown on its own */
export function splitEnding(name: string): [string, string] {
  const plain = plainName(name)
  const at = plain.lastIndexOf('.')
  return at > 0 ? [plain.slice(0, at), plain.slice(at)] : [plain, '']
}
