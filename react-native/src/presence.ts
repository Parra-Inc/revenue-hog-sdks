/** What arrives this soon after the app came to the front can be what brought it there. */
const MOMENT_MS = 2000;
/** Android pauses an app for an instant when it opens a link to itself. */
const PAUSE_MS = 1000;

/**
 * How the app has been in front since its process began, to tell whether what
 * arrives now opened it. An app that is only inactive is still in front, as it
 * is for the sessions.
 */
export class Presence {
  private frontSince: number | undefined;
  private inactiveSince: number | undefined;
  private leftAt: number | undefined;
  private mayBePause = false;
  private wasLeft = false;

  /**
   * JavaScript hears at `at` that the app is `active`, `inactive` or in the
   * `background`. With `mayBePause` that last one can also mean that the app is
   * only paused.
   */
  appState(state: string, at: number, mayBePause = false): void {
    if (state === 'active') {
      if (this.isAway(at)) {
        this.wasLeft = true;
        this.frontSince = undefined;
      }
      this.frontSince ??= at;
      this.inactiveSince = this.leftAt = undefined;
    } else if (state === 'inactive') {
      this.inactiveSince ??= at;
    } else if (state === 'background' && this.frontSince !== undefined) {
      // JavaScript may hear of it only when the app is opened again.
      this.leftAt ??= this.inactiveSince ?? at;
      this.mayBePause = mayBePause;
    }
  }

  /** The app is in front, as far as JavaScript has heard. */
  get isInFront(): boolean {
    return this.frontSince !== undefined && this.leftAt === undefined;
  }

  /** The app was in front already, and for more than a moment. What arrives now does not bring it there. */
  isInUse(at: number): boolean {
    return this.frontSince !== undefined && !this.isAway(at) && !this.isMoment(at, this.frontSince);
  }

  /** What arrives now opens the app for the first time since its process began. */
  isCold(at: number): boolean {
    if (this.frontSince === undefined) return !this.wasLeft;
    return !this.wasLeft && !this.isAway(at) && this.isMoment(at, this.frontSince);
  }

  private isAway(at: number): boolean {
    if (this.leftAt === undefined) return false;
    return !this.mayBePause || Math.abs(at - this.leftAt) >= PAUSE_MS;
  }

  /** Either way around, because the clock may have been set back. */
  private isMoment(at: number, since: number): boolean {
    return Math.abs(at - since) <= MOMENT_MS;
  }
}
