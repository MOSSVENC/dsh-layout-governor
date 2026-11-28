/**
 * Rule `protected`: a protected pattern that matches nothing is the alarm.
 *
 * The workspace keeps one or two irreplaceable originals (a delisted video, a
 * master manuscript). Their patterns are listed here precisely so that
 * "nothing matched" is treated as "the original may be gone", which is the one
 * finding that must never be silently ignored.
 */

import path from 'node:path';

import { finding } from '../finding.js';
import { matchesGlob } from '../glob.js';

/** Rule id, also the policy key. */
export const id = 'protected';

/** Defaults merged under `rules.protected`. */
export const defaults = {
  enabled: true,
  severity: 'warn',
  patterns: [],
};

/**
 * Report protected patterns with zero matches on disk.
 *
 * @param {object} ctx Engine context.
 * @returns {Promise<object[]>} Findings.
 */
export async function run(ctx) {
  const config = ctx.rule(id);
  if (!config.enabled) return [];

  const patterns = Array.isArray(config.patterns) ? config.patterns : [];
  // "Nothing matched" means "the original may be gone" only if the walk saw the
  // whole tree. A bounded scan did not, so silence is the honest answer here; the
  // truncated report already says the coverage was partial.
  if (ctx.truncated === true) {
    ctx.note(id, 'skippedTruncated', patterns.length);
    return [];
  }
  const findings = [];

  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern === '') continue;
    let matches = 0;
    for (const entry of ctx.entries) {
      if (matchesGlob(entry.rel, pattern)) matches += 1;
    }
    if (matches > 0) continue;

    // "No match" has two meanings and they used to share one sentence: the pattern
    // is wrong, or the file is gone. There is a third now — the walk never opened
    // a subtree that could hold it, which is the truthful reading whenever anything
    // was pruned. A protection alarm that cannot tell "misspelled" from "deleted"
    // is worse than silence, because the only action it can suggest is "check by
    // hand", which is what the human was doing before the plugin existed.
    // Three ways a scan can miss something that exists: a pruned subtree, an
    // unreadable directory, or a bound that stopped the walk. Each one converts
    // "grave alarm" into "this scan cannot answer that question".
    const blindSpots = (Array.isArray(ctx.pruned) ? ctx.pruned.length : 0) + (Number(ctx.unreadable) || 0);
    const unverified = blindSpots > 0;
    findings.push(
      finding(id, {
        severity: unverified ? 'info' : config.severity,
        title: unverified
          ? `Protected pattern could not be verified: ${pattern}`
          : `Protected pattern matches nothing on disk: ${pattern}`,
        detail: unverified
          ? `"${pattern}" matched nothing among the paths this scan opened, and ${blindSpots} subtree(s) were ` +
            'not opened (regenerable, unreadable, or cut off by the scan bound). The file may well exist inside ' +
            'one of them; run a deliberate audit of the whole tree before treating this as a loss.'
          : `No path under the audit root matches "${pattern}", and the scan opened the whole tree. This pattern ` +
            'exists to guard an irreplaceable original, so zero matches means it was moved or deleted — or the ' +
            'pattern never named anything.',
        paths: [path.join(ctx.root, pattern)],
        suggestion: unverified
          ? `run the audit without a bounds limit, or narrow "${pattern}" to a path the scan actually opens`
          : `verify the guarded original still exists, then fix "${pattern}" or drop it from rules.protected.patterns`,
        evidence: { pattern, matches: 0, unverified, pruned: unverified ? ctx.pruned.slice(0, 20) : [] },
        fixable: false,
        key: `pattern:${pattern}`,
      }),
    );
  }

  return findings;
}
