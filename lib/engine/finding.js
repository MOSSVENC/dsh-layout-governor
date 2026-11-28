/**
 * Finding construction.
 *
 * Every rule funnels through here so ids stay stable, paths stay sorted and no
 * rule can accidentally emit a finding without a severity.
 */

import { findingId } from './util.js';

/**
 * Build one finding object ready to be appended to the report.
 *
 * `key` is the stable identity (paths, hash, glob). It is hashed into the id, so
 * re-running the audit on the same tree yields the same ids.
 *
 * @param {string} rule Rule id.
 * @param {object} spec Finding payload.
 * @param {string} spec.severity One of `fail`, `warn`, `info`.
 * @param {string} spec.title Short one-line summary.
 * @param {string} spec.detail Longer explanation.
 * @param {string[]} [spec.paths] Absolute paths, sorted by this helper.
 * @param {string} [spec.suggestion] What a human should do.
 * @param {object} [spec.evidence] Machine-readable numbers.
 * @param {boolean} [spec.fixable] Whether the fix plan may act automatically.
 * @param {string} [spec.key] Stable identity; defaults to title + paths.
 * @returns {object} Finding.
 */
export function finding(rule, spec) {
  const paths = [...new Set(spec.paths ?? [])].sort();
  const key = spec.key ?? `${spec.title}\n${paths.join('\n')}`;
  return {
    id: findingId(rule, key),
    rule,
    severity: spec.severity,
    title: spec.title,
    detail: spec.detail,
    paths,
    suggestion: spec.suggestion ?? '',
    evidence: spec.evidence ?? {},
    fixable: spec.fixable === true,
  };
}

/**
 * Two copies whose mtimes are closer than this were written by one operation.
 *
 * Inside that window the file system clock says nothing about which copy is the
 * source: a `cp`, a `tar -x` or a sync run stamps every output within a few
 * hundred milliseconds of each other. A comparator that still returns a winner
 * here is inventing a keeper, so the group is reported as uncertain instead.
 */
export const KEEP_TIE_MS = 2000;

/**
 * Rank of one composition class, best-to-keep first.
 *
 * `classify` already answers "may this be rebuilt / may it be touched"; that is a
 * stronger statement about a copy than its timestamp. A protected path is the one
 * thing the policy says must not be removed, a regenerable tree is the one thing
 * that can be rebuilt from nothing, so the order is protected → canonical →
 * backup → regenerable.
 */
export const KEEP_CLASS_RANK = { protected: 0, canonical: 1, backup: 2, regenerable: 3 };

/**
 * Comparator that sorts the copy worth keeping first.
 *
 * `oldest` is the default because this workspace treats the archive as the
 * original: when a backup is newer than the canonical file, keeping the newest
 * would delete the copy that is actually the source of truth. fclones, rmlint and
 * czkawka all default to keeping the oldest for the same reason.
 *
 * Time is the second question, not the first: `rank` (fed from `ctx.classify`)
 * decides whether a copy is replaceable at all before any clock is consulted, and
 * two candidates inside `KEEP_TIE_MS` are ordered deterministically without
 * pretending the answer means anything.
 *
 * @param {'oldest'|'newest'|'shortest'} [policy] Keep policy.
 * @param {(entry: object) => number} [rank] Keep rank of an entry; 0 when absent.
 * @returns {(a: object, b: object) => number} Comparator.
 */
export function compareKeep(policy = 'oldest', rank = null) {
  const rankOf = typeof rank === 'function' ? rank : () => 0;
  return (a, b) => {
    const rankA = rankOf(a);
    const rankB = rankOf(b);
    if (rankA !== rankB) return rankA - rankB;
    if (policy === 'shortest') {
      if (a.rel.length !== b.rel.length) return a.rel.length - b.rel.length;
      return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
    }
    if (Math.abs(a.mtimeMs - b.mtimeMs) < KEEP_TIE_MS) {
      if (a.rel.length !== b.rel.length) return a.rel.length - b.rel.length;
      return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
    }
    if (policy === 'newest') return b.mtimeMs - a.mtimeMs;
    return a.mtimeMs - b.mtimeMs;
  };
}

/**
 * The default keep comparison: oldest first, then shortest path, then lexical.
 *
 * @param {object} a Entry with `mtimeMs` and `rel`.
 * @param {object} b Entry with `mtimeMs` and `rel`.
 * @returns {number}
 */
export function compareKeepPreference(a, b) {
  return compareKeep('oldest')(a, b);
}
