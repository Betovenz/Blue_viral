export const MAX_VISIBLE_LOG_LINES = 500;

/**
 * The Bridge returns device logs oldest-first. The UI displays newest-first and
 * keeps a rolling window, so a new line always replaces the oldest bottom line
 * after the limit is reached.
 *
 * @param {string[]} currentNewestFirst
 * @param {string[]} incomingOldestFirst
 * @returns {string[]}
 */
export function prependRollingLogLines(currentNewestFirst, incomingOldestFirst) {
  if (!incomingOldestFirst.length) return currentNewestFirst.slice(0, MAX_VISIBLE_LOG_LINES);
  return [...incomingOldestFirst].reverse().concat(currentNewestFirst).slice(0, MAX_VISIBLE_LOG_LINES);
}

/** @typedef {{ at: string, message: string }} DeviceLog */

/**
 * A buffer's length is not a cursor: once the Bridge ring reaches its limit,
 * every subsequent response has the same length. Anchor on the last concrete
 * entry instead and return everything after it.
 *
 * legacySeenCount is used only once when migrating a session created by the
 * previous count-based implementation.
 *
 * @param {DeviceLog[]} lines
 * @param {string | undefined} cursor
 * @param {number} [legacySeenCount]
 * @returns {{ fresh: DeviceLog[], nextCursor: string | undefined }}
 */
export function selectFreshDeviceLogs(lines, cursor, legacySeenCount = 0) {
  if (!lines.length) return { fresh: [], nextCursor: cursor };

  let fresh;
  if (cursor) {
    let cursorIndex = -1;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (deviceLogKey(lines[index]) === cursor) {
        cursorIndex = index;
        break;
      }
    }
    // If the anchor rolled out while the page was away, recover the entire
    // current window. Missing live progress is worse than replaying overlap.
    fresh = cursorIndex >= 0 ? lines.slice(cursorIndex + 1) : lines;
  } else {
    const migratedCount = Math.max(0, Math.min(Math.trunc(legacySeenCount), lines.length));
    fresh = lines.slice(migratedCount);
  }

  return { fresh, nextCursor: deviceLogKey(lines[lines.length - 1]) };
}

/** @param {DeviceLog} line */
function deviceLogKey(line) {
  return `${line.at}\u0000${line.message}`;
}
