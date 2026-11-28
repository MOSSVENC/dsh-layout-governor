/**
 * Rule `top-level`: the root may only contain the directories the workspace
 * declares. Everything else is either a new line of business that must be
 * declared, or leftover junk.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';

import { finding } from '../finding.js';
import { matchesAnyName } from '../glob.js';

/** Rule id, also the policy key. */
export const id = 'top-level';

/** Defaults merged under `rules['top-level']`. */
export const defaults = {
  enabled: true,
  severity: 'fail',
  allow: [],
  allowPatterns: [],
  ignore: [],
  // Moving a whole directory into the archive is a human decision. The plan says so
  // by default; a workspace that really does want the archiver to sweep unknown
  // directories opts in here. Without this, `KVMANGER/` — the live product, 22 MB,
  // 1140 tracked files — arrived as a `move-to-archive` action at medium risk, from
  // a plugin whose own description says it never moves anything.
  archiveUnknown: false,
};

/**
 * Report root-level entries that are neither allow-listed nor ignored.
 *
 * @param {object} ctx Engine context.
 * @returns {Promise<object[]>} Findings.
 */
export async function run(ctx) {
  const config = ctx.rule(id);
  if (!config.enabled) return [];

  const allow = new Set(Array.isArray(config.allow) ? config.allow : []);
  const allowPatterns = Array.isArray(config.allowPatterns) ? config.allowPatterns : [];
  const ignore = Array.isArray(config.ignore) ? config.ignore : [];
  const findings = [];

  for (const entry of ctx.topLevel) {
    const name = entry.name;
    if (matchesAnyName(name, ignore)) continue;
    if (allow.has(name)) continue;
    if (matchesAnyName(name, allowPatterns)) continue;

    const protectedPaths = ctx.isProtectedPath(entry.rel) ? [entry.path] : [];
    const kind = entry.isSymlink ? 'symlink' : entry.isDirectory ? 'directory' : 'file';
    const facts = subtreeFacts(ctx, entry);
    findings.push(
      finding(id, {
        severity: config.severity,
        title: `Unexpected top-level ${kind}: ${name}`,
        detail:
          `${kind} "${name}" is not listed in rules['top-level'].allow and matches no ` +
          'allowPatterns entry, so it is outside the declared workspace layout.' +
          (facts.files > 0
            ? ` It holds ${ctx.truncated === true ? 'at least ' : ''}${facts.files} file(s), ` +
              `${facts.bytes} bytes${facts.vcs ? ', and a version-control checkout' : ''}` +
              `${ctx.truncated === true ? ' (partial scan)' : ''}.`
            : ''),
        paths: [entry.path],
        suggestion: `move ${entry.path} into a declared directory, or add "${name}" to rules['top-level'].allow`,
        evidence: {
          name,
          kind,
          protectedPaths,
          bytes: facts.bytes,
          files: facts.files,
          hasVersionControl: facts.vcs,
          // A bounded scan counted only part of the subtree; the plan must not
          // quote that number as if it were the size of the directory.
          partial: ctx.truncated === true,
        },
        // Only a workspace that opted into sweeping unknown names may be offered a
        // move automatically; everything else is a human decision.
        fixable: config.archiveUnknown === true && protectedPaths.length === 0,
        key: `${name}:${kind}`,
      }),
    );
  }

  return findings;
}


/**
 * Weight and nature of one top-level entry.
 *
 * A name on the wrong line is a naming problem; a tree somebody is working in is a
 * different problem. The plan needs to be able to say which one it is looking at,
 * so the review message can quote the size and say whether a checkout lives there.
 *
 * @param {object} ctx Engine context.
 * @param {object} entry Top-level walk entry.
 * @returns {{ bytes: number, files: number, vcs: boolean }}
 */
function subtreeFacts(ctx, entry) {
  if (entry.isDirectory !== true) {
    return { bytes: entry.size, files: 1, vcs: false };
  }
  const prefix = `${entry.rel}/`;
  let bytes = 0;
  let files = 0;
  for (const candidate of ctx.entries) {
    if (candidate.isFile !== true || !candidate.rel.startsWith(prefix)) continue;
    bytes += candidate.size;
    files += 1;
  }
  return { bytes, files, vcs: existsSync(path.join(ctx.root, entry.rel, '.git')) };
}
