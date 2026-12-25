/** How far apart the SDK's own look and the app's call can be about the same thing. */
const SAME_MS = 30_000;

/**
 * Some things the SDK sees by itself, and the app may report them too. That
 * counts once. Each report answers for one of the other side, so two of a kind
 * in a row are still two.
 */
export class Echoes {
  private told: { what: string; by: 'sdk' | 'app'; at: number }[] = [];

  /** Whether the other side has told about `what` already. */
  isEcho(what: string, by: 'sdk' | 'app', at: number): boolean {
    this.told = this.told.filter((one) => Math.abs(at - one.at) <= SAME_MS);
    const twin = this.told.findIndex((one) => one.what === what && one.by !== by);
    if (twin < 0) this.told.push({ what, by, at });
    else this.told.splice(twin, 1);
    return twin >= 0;
  }
}
