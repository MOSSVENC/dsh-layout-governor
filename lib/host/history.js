/**
 * Scan history: what was audited, when, and what it found.
 *
 * The dashboard's whole purpose is to answer "where has this thing been looking and
 * what did it see" without asking the reader to run anything. That means the host has
 * to remember, because a scan is the Agent's job — a tool call — not a button press.
 *
 * The file lives in the cache directory, never in the audited tree: an audit must not
 * write into the workspace it is judging. A write failure is swallowed by design —
 * losing a history row is not an audit failure.
 *
 * @module lib/host/history
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** How many scans to keep. Small on purpose: a dashboard shows a trend, not an archive. */
const HISTORY_LIMIT = 200;

/** One decimal is enough for a duration a human reads. */
const round = (value) => Math.round(value * 10) / 10;

/**
 * Wrap a scan report in the shape the dashboard draws.
 *
 * Only numbers and a verdict are kept: a history row is a summary, and storing every
 * finding would turn a dashboard into a slow copy of the last report.
 *
 * @param {object} report Engine report.
 * @param {'status'|'full'} mode Which scan produced it.
 * @param {string} [source] `disk`, `cache`, or whatever the caller knows.
 * @returns {object} A history entry.
 */
export function historyEntry(report, mode, source) {
  const stats = report?.stats ?? {};
  const counts = report?.counts ?? {};
  // Rule findings and the size classes are what make the history *statistical* rather
  // than a list of timestamps: which rule fires, and what the tree is made of.
  const rules = (report?.rules ?? [])
    .filter((rule) => rule?.enabled === true && Number(rule.findings ?? 0) > 0)
    .map((rule) => ({ id: String(rule.id), findings: Number(rule.findings) }));
  const classes = (report?.composition?.classes ?? [])
    .filter((item) => Number(item?.bytes ?? 0) > 0)
    .map((item) => ({ id: String(item.id), bytes: Number(item.bytes) }));

  return {
    root: String(report?.root ?? ''),
    mode: mode === 'full' ? 'full' : 'status',
    verdict: String(report?.overall ?? 'info'),
    fail: Number(counts.fail ?? 0),
    warn: Number(counts.warn ?? 0),
    info: Number(counts.info ?? 0),
    entries: Number(stats.entries ?? 0),
    files: Number(stats.files ?? 0),
    bytes: Number(stats.bytes ?? 0),
    durationMs: round(Number(stats.durationMs ?? 0)),
    truncated: stats.truncated === true,
    finishedAt: new Date().toISOString(),
    rules,
    classes,
    policy: report?.policy?.present === true ? 'present' : 'absent',
    ...(typeof source === 'string' ? { source } : {}),
  };
}

/**
 * Create the history store.
 *
 * @param {object} [options]
 * @param {string} [options.path] File to read and write; omit for memory only.
 * @param {number} [options.limit] Rows to keep.
 * @returns {{ record: (entry: object) => void, read: () => object[], clear: () => void }}
 *   A store whose failures never escape.
 */
export function createHistoryStore(options = {}) {
  const path = typeof options.path === 'string' ? options.path : '';
  const limit = Number.isFinite(options.limit) ? options.limit : HISTORY_LIMIT;
  /** @type {object[]} Newest first. */
  let entries = [];

  if (path !== '') {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (Array.isArray(parsed?.entries)) entries = parsed.entries.slice(0, limit);
    } catch {
      // A missing or corrupt history file is a cold start, not an error.
    }
  }

  /** @returns {void} */
  function persist() {
    if (path === '') return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify({ version: 1, entries })}\n`, 'utf8');
    } catch {
      // Read-only or missing cache directory: the dashboard simply shows less.
    }
  }

  return {
    /**
     * Append one scan. A repeated identical row is still a real event: the same tree
     * audited twice is exactly what the trend chart is for.
     * @param {object} entry Row from {@link historyEntry}.
     * @returns {void}
     */
    record(entry) {
      if (entry === null || typeof entry !== 'object') return;
      entries = [entry, ...entries].slice(0, limit);
      persist();
    },
    /** @returns {object[]} Newest first. */
    read() {
      return entries;
    },
    /** @returns {void} */
    clear() {
      entries = [];
      persist();
    },
  };
}

/**
 * Where the history file lives for a given home directory.
 *
 * @param {string} home Absolute home directory.
 * @returns {string} Absolute path.
 */
export function defaultHistoryPath(home) {
  return join(home, '.cache', 'dsh-layout-governor', 'history.json');
}
