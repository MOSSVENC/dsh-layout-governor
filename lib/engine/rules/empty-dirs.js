/**
 * Rule `empty-dirs`: a directory that holds nothing is a decision somebody
 * abandoned.
 *
 * This is the rule the workspace was missing. The governor could say whether a
 * name was registered, whether a payload was duplicated and whether a backup was
 * in the right place, but not "how many directories in this tree are shells", which
 * is the first question anyone asks when a tree has grown by hand for a year.
 *
 * The evidence is `childCount`, recorded by the walker from the `readdir` it
 * already performed. It is `null` — never 0 — for directories the walk did not
 * open, so a bounded scan cannot accuse a subtree nobody looked at. A directory
 * whose only content is ignored (`.git`, `node_modules`) counts as empty on
 * purpose: from the workspace's point of view, nothing is in it.
 */

import { finding } from '../finding.js';
import { matchesAny } from '../glob.js';

/** Rule id, also the policy key. */
export const id = 'empty-dirs';

/** Defaults merged under `rules['empty-dirs']`. */
export const defaults = {
  enabled: true,
  severity: 'warn',
  // A policy may exempt placeholders that are empty by design (mount points,
  // scratch directories that are recreated on demand).
  ignore: [],
  // Do not report the root itself, and do not descend into archived trees.
  skipArchive: true,
};

/**
 * Report directories with no children.
 *
 * @param {object} ctx Engine context.
 * @returns {Promise<object[]>} Findings.
 */
export async function run(ctx) {
  const config = ctx.rule(id);
  if (!config.enabled) return [];

  const ignore = Array.isArray(config.ignore) ? config.ignore : [];
  const findings = [];

  for (const entry of ctx.entries) {
    if (entry.isDirectory !== true || entry.isSymlink === true) continue;
    if (matchesAny(entry.rel, ignore)) continue;
    // A directory the policy protects is not a removal candidate, empty or not:
    // `rmdir` on `.git/objects/pack` or on a mount point that has not been populated
    // yet breaks a checkout, and nothing else in the report warns about it (G-015).
    if (ctx.isProtectedPath(entry.rel) === true) continue;
    // A regenerable tree is rebuilt, not curated: a Chrome profile with six empty
    // cache directories is a build artifact with six empty cache directories, and
    // reporting it teaches the reader to skip the rule.
    if (ctx.isRegenerable(entry.rel) === true) continue;

    // A directory whose every child was excluded by the policy is **not empty**, and
    // the difference decides whether a human `rm -rf`s a recording directory. Only
    // `rawChildCount === 0` is proof of emptiness; the walkers' own `readdir` result
    // is the only witness that can tell the two apart.
    if (entry.rawChildCount === 0) {
      ctx.note(id, 'directories', 1);
      findings.push(
        finding(id, {
          severity: config.severity,
          title: `Empty directory: ${entry.rel}/`,
          detail:
            `${entry.rel}/ holds no entries. An empty directory carries a name and none of the content ` +
            'that name implies, so every reference to it resolves and finds nothing.',
          paths: [entry.path],
          suggestion: `remove ${entry.rel}/ if nothing is planned there, or put a README in it saying what belongs there`,
          evidence: { childCount: 0, rawChildCount: 0, depth: entry.depth, emptyConfirmed: true },
          fixable: false,
          key: `empty:${entry.rel}`,
        }),
      );
      continue;
    }

    // Names exist on disk, none of them are part of the audited tree. Say so, and
    // suggest nothing destructive: the content is there, it is merely excluded.
    if (entry.rawChildCount !== null && entry.rawChildCount > 0 && entry.childCount === 0) {
      ctx.note(id, 'excludedOnly', 1);
      findings.push(
        finding(id, {
          severity: 'info',
          title: `Directory holds only excluded entries: ${entry.rel}/`,
          detail:
            `${entry.rel}/ has ${entry.rawChildCount} name(s) on disk, none of them inside the audited tree ` +
            '(the policy ignore list excludes them). It is not empty, and nothing here is a deletion candidate.',
          paths: [entry.path],
          suggestion: 'either the exclusion is right and this directory is fine, or the ignore list is hiding content you meant to audit',
          evidence: { rawChildCount: entry.rawChildCount, childCount: 0, emptyConfirmed: false },
          fixable: false,
          key: `excluded-only:${entry.rel}`,
        }),
      );
      continue;
    }

  }

  return findings;
}
