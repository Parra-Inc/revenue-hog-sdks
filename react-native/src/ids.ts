/** Random identifiers. Nothing here is derived from the device or the person. */

/** A random lowercase UUID (version 4). */
export function uuid(): string {
  return (
    typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : fallbackUuid()
  ).toLowerCase();
}

/** 16 random hex characters, taken from the parts of a UUID that are all random. */
export function hexKey(): string {
  const hex = uuid().replace(/-/g, '');
  return hex.slice(0, 8) + hex.slice(24);
}

/**
 * For runtimes without `crypto.randomUUID`. The clock is mixed in because
 * JavaScriptCore seeds `Math.random` with 32 bits only: two phones with the
 * same seed would otherwise make the same ids, and the server stores an event
 * id once.
 */
function fallbackUuid(): string {
  let clock = Date.now();
  let out = '';
  for (const c of 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx') {
    if (c === 'x' || c === 'y') {
      const r = ((Math.random() * 16 + clock) % 16) | 0;
      clock = Math.floor(clock / 16);
      out += (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    } else {
      out += c;
    }
  }
  return out;
}
