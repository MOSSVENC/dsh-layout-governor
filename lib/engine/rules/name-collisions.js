/**
 * Rule `name-collisions`: one name, many homes.
 *
 * Ten `docs/` directories, nine `_work/` directories, six `src/` trees — the
 * count itself is the finding. A tree accumulates these because every tool, every
 * template and every hurried decision creates "its own" `docs`, and after a year
 * nobody can tell which one is the documentation and which are empty shells left
 * by three dead generators.
 *
 * The rule does not guess which copy is canonical. It groups by basename, states
 * how many distinct parents hold that name, and lists them; picking the keeper is
 * a human decision, which is why the fix plan only ever emits `review`.
 */

import path from 'node:path';

import { finding } from '../finding.js';
import { matchesAny } from '../glob.js';

/** Rule id, also the policy key. */
export const id = 'name-collisions';

/** Defaults merged under `rules['name-collisions']`. */
export const defaults = {
  enabled: true,
  severity: 'warn',
  // How many directories with one basename before it is worth a finding. Three is
  // the smallest number that cannot be a coincidence.
  minOccurrences: 3,
  // No name is exempt by definition. `src/`, `docs/` and `_work/` repeat inside
  // vendored trees, and that is exactly what the rule is asked to count — the
  // policy exempts a subtree by path, which is a decision about *that* tree rather
  // than a decision about every tree with that name.
  ignoreNames: [],
  ignore: [],
};

/**
 * Report basenames used by several directories.
 *
 * @param {object} ctx Engine context.
 * @returns {Promise<object[]>} Findings.
 */
export async function run(ctx) {
  const config = ctx.rule(id);
  if (!config.enabled) return [];

  const ignore = Array.isArray(config.ignore) ? config.ignore : [];
  const ignoreNames = Array.isArray(config.ignoreNames) ? config.ignoreNames : [];
  const minOccurrences = Number.isFinite(Number(config.minOccurrences))
    ? Math.max(2, Math.floor(Number(config.minOccurrences)))
    : defaults.minOccurrences;

  const buckets = new Map();
  for (const entry of ctx.entries) {
    if (entry.isDirectory !== true || entry.isSymlink === true) continue;
    if (entry.depth === 0) continue;
    if (matchesAny(entry.rel, ignore)) continue;
    if (ctx.isRegenerable(entry.rel) === true) continue;
    const bucket = buckets.get(entry.name);
    if (bucket) bucket.push(entry);
    else buckets.set(entry.name, [entry]);
  }

  const findings = [];
  for (const [name, bucket] of buckets) {
    if (bucket.length < minOccurrences) continue;
    if (ignoreNames.includes(name)) continue;
    ctx.note(id, 'collidingNames', 1);
    const parents = [...new Set(bucket.map((entry) => path.posix.dirname(entry.rel) || '.'))].sort();
    const empties = bucket.filter((entry) => entry.childCount === 0).length;
    findings.push(
      finding(id, {
        severity: config.severity,
        title: `${bucket.length} directories named ${name}/`,
        detail:
          `${bucket.length} directories share the basename "${name}/" across ${parents.length} ` +
          `parent(s): ${parents.slice(0, 8).join(', ')}${parents.length > 8 ? ', …' : ''}. ` +
          (empties > 0 ? `${empties} of them are empty. ` : '') +
          'One name with many homes means every path that uses it is ambiguous.',
        paths: bucket.map((entry) => entry.path),
        suggestion: `decide which ${name}/ is the canonical one, then rename or remove the rest — the plan will not guess for you`,
        evidence: {
          name,
          occurrences: bucket.length,
          parents,
          emptyCopies: empties,
          childCounts: bucket.map((entry) => entry.childCount),
        },
        fixable: false,
        key: `collision:${name}`,
      }),
    );
  }

  return findings;
}
