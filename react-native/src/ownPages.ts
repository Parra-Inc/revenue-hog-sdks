/** The server takes this many, each this long. */
const MAX_PAGES = 50;
const MAX_LENGTH = 80;
/** A host with a dot in it, and maybe the start of a path. */
const PAGE = /^(?=[^/]*\.)[a-z0-9._-]+(\/[a-z0-9._/-]*)?$/;

/** Sorts `ownPages` of `configure()` into the ones that can be sent and those that are no page, or one too many. */
export function readOwnPages(given: unknown): { pages: string[]; ignored: unknown[] } {
  const pages: string[] = [];
  const ignored: unknown[] = [];
  for (const entry of Array.isArray(given) ? given : []) {
    const isPage = typeof entry === 'string' && entry.length <= MAX_LENGTH && PAGE.test(entry);
    if (isPage && pages.length < MAX_PAGES) pages.push(entry);
    else ignored.push(entry);
  }
  return { pages, ignored };
}
