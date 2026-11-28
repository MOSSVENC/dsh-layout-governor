/**
 * The shape of a live-scan record, one per scan mode.
 *
 * Extracted from `lib/index.js` so the host wiring stays inside its line budget, and
 * because "what a record contains" is a contract three places depend on: the engine
 * emits it, the route copies it, the client renders it.
 */

/** Fields the engine's `onProgress` event and the report's stats share. */
export const PROGRESS_FIELDS = [
  'entries',
  'files',
  'bytes',
  'dirs',
  'seen',
  'ruleId',
  'ruleIndex',
  'ruleTotal',
  'elapsedMs',
];

/**
 * A blank record.
 *
 * `running: false` with `phase: 'idle'` is "nothing has been scanned in this mode yet",
 * which the client renders as "waiting for the first reading" instead of a frozen bar.
 *
 * @returns {object} A fresh record.
 */
export function emptyProgress() {
  return {
    running: false,
    root: '',
    phase: 'idle',
    entries: 0,
    files: 0,
    bytes: 0,
    dirs: 0,
    seen: 0,
    ruleId: null,
    ruleIndex: 0,
    ruleTotal: 0,
    elapsedMs: 0,
    startedAt: null,
    finishedAt: null,
  };
}

/**
 * One record per scan mode. A bounded status scan must never erase a deliberate one:
 * sharing a single record made a three-minute walk look like it restarted when the
 * 60-second tick ran behind it.
 *
 * @returns {{ status: object, full: object }} Two independent records.
 */
export function createProgressRecords() {
  return { status: emptyProgress(), full: emptyProgress() };
}
