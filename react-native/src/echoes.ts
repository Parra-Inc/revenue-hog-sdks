/** How far apart the SDK's own look and the app's call can be about the same thing. */
const SAME_MS = 30_000;

type Side = 'sdk' | 'app';

interface Told {
  what: string;
  /** The provider of a sign-in, for example. Undefined when that side does not know. */
  about?: string;
  by: Side;
  at: number;
}

/**
 * Some things the SDK sees by itself, and the app may report them too. That
 * counts once. Each report answers for one of the other side, so two of a kind
 * in a row are still two.
 */
export class Echoes {
  private told: Told[] = [];

  /** What the other side has told about `what` already, if it did. Without `about` it can be anybody. */
  echoOf(what: string, by: Side, at: number, about?: string): Told | undefined {
    this.told = this.told.filter((one) => Math.abs(at - one.at) <= SAME_MS);
    const others = this.told.filter((one) => one.what === what && one.by !== by);
    // The very same one first, and else one that may be the same.
    const twin =
      others.find((one) => one.about === about) ??
      others.find((one) => one.about === undefined || about === undefined);
    if (twin) this.told = this.told.filter((one) => one !== twin);
    else this.told.push({ what, about, by, at });
    return twin;
  }
}
