/**
 * Rule `duplicates`: identical payloads stored more than `maxCopies` times.
 *
 * Sizes are the cheap filter, so only files that share a size with another file
 * and clear `minBytes` are ever hashed. On a 96 GB workspace that keeps the
 * audit in the hundreds of milliseconds instead of minutes.
 */

import path from 'node:path';

import { compareKeep, finding, KEEP_CLASS_RANK, KEEP_TIE_MS } from '../finding.js';
import { matchesAny } from '../glob.js';
import { formatBytes, toCount } from '../util.js';

/** Rule id, also the policy key. */
export const id = 'duplicates';

/** Defaults merged under `rules.duplicates`. */
export const defaults = {
  enabled: true,
  severity: 'fail',
  minBytes: 104857600,
  maxCopies: 1,
  // Ceiling on stage two (the full read) per run. A group bigger than what is left
  // of the budget keeps its signature and is reported as unproven rather than
  // silently read end to end. 8 GiB proves two 4 GB payloads; raise it deliberately.
  maxHashBytes: 8589934592,
  // Keep the oldest by default: an archive copy newer than the canonical file must
  // not become the one that gets deleted.
  keep: 'oldest',
  ignore: [],
};

/**
 * Report content-identical files beyond the allowed copy count.
 *
 * @param {object} ctx Engine context.
 * @returns {Promise<object[]>} Findings.
 */
export async function run(ctx) {
  const config = ctx.rule(id);
  if (!config.enabled) return [];

  const mode = ctx.hashMode ?? 'full';
  const minBytes = toCount(config.minBytes, defaults.minBytes);
  const maxCopies = toCount(config.maxCopies, defaults.maxCopies);
  const keepPolicy = ['oldest', 'newest', 'shortest'].includes(config.keep) ? config.keep : defaults.keep;
  const ignore = Array.isArray(config.ignore) ? config.ignore : [];

  // Three different denominators, and a verdict of "0 duplicates" is meaningless
  // without all three: how many files cleared the size floor, how many shared a size
  // with a twin (those are the only ones worth hashing), and how many signature
  // groups came out of that.
  let aboveMinBytes = 0;
  const bySize = new Map();
  for (const file of ctx.files) {
    if (file.size < minBytes) continue;
    if (matchesAny(file.rel, ignore)) continue;
    aboveMinBytes += 1;
    const bucket = bySize.get(file.size);
    if (bucket) bucket.push(file);
    else bySize.set(file.size, [file]);
  }

  const candidates = [];
  for (const bucket of bySize.values()) {
    if (bucket.length >= 2) candidates.push(...bucket);
  }
  ctx.note(id, 'aboveMinBytes', aboveMinBytes);
  ctx.note(id, 'sizeGroups', [...bySize.values()].filter((bucket) => bucket.length >= 2).length);
  ctx.note(id, 'candidates', candidates.length);
  if (candidates.length === 0) return [];

  // Stage one: a head-and-tail signature over every size-equal candidate. Stage
  // two reads the whole file, but only for the groups where stage one collided —
  // which is the entire point of the technique fclones and czkawka use, and it was
  // missing here: the "full" mode used to stream every candidate end to end.
  const files = candidates.map((file) => ({ path: file.path, size: file.size, mtimeMs: file.mtimeMs }));
  const signatures = await ctx.hashAll(files, 'partial');
  // A candidate that could not be read is not "not a duplicate": it is a file the
  // audit never saw. Counting it separately keeps `0 findings` honest (G-001).
  const unreadable = files.filter((file) => !signatures.has(file.path)).length;
  if (unreadable > 0) ctx.note(id, 'unreadableCandidates', unreadable);

  const bySignature = new Map();
  for (const file of candidates) {
    const digest = signatures.get(file.path);
    if (!digest) continue;
    const bucket = bySignature.get(digest.sha256);
    if (bucket) bucket.push(file);
    else bySignature.set(digest.sha256, [file]);
  }

  // Stage two replaces the signature only for the files that collided, and every
  // candidate keeps an entry either way: the grouping below reads per path.
  const hashes = new Map();
  for (const [digest, bucket] of bySignature) {
    for (const file of bucket) hashes.set(file.path, { sha256: digest, bytes: file.size });
  }

  /**
   * Stage two is a *read of every byte*, so it needs a budget.
   *
   * Two 30 GB disk images that look identical would otherwise be read end to end
   * to prove it — 60 GB off a DrvFs mount, in an audit that advertises milliseconds.
   * The budget is spent per signature group, not per file: a group either gets
   * proven in full or keeps its signature, and the two are never mixed inside one
   * finding, because a mixed bucket would split identical files into two groups and
   * report two half-groups instead of one duplicate.
   */
  // Denominator for the verdict: "0 duplicates" means nothing only if you also know
  // how many candidates were compared and how many groups were even considered.
  const signatureGroups = [...bySignature.values()].filter((bucket) => bucket.length >= 2).length;
  const maxHashBytes = toCount(config.maxHashBytes, defaults.maxHashBytes);
  let budget = maxHashBytes;
  const toProve = [];
  let signatureOnlyGroups = 0;
  for (const [, bucket] of bySignature) {
    if (bucket.length < 2) continue;
    const need = bucket.reduce((sum, file) => sum + file.size, 0);
    if (mode !== 'full' || need > budget) {
      signatureOnlyGroups += 1;
      continue;
    }
    budget -= need;
    toProve.push(...bucket);
  }
  const proven = new Set();
  if (toProve.length > 0) {
    const full = await ctx.hashAll(
      toProve.map((file) => ({ path: file.path, size: file.size, mtimeMs: file.mtimeMs })),
      'full',
    );
    for (const [filePath, digest] of full) {
      hashes.set(filePath, digest);
      proven.add(filePath);
    }
  }
  ctx.note(id, 'signatureGroups', signatureGroups);
  ctx.note(id, 'proven', proven.size);
  if (signatureOnlyGroups > 0) ctx.note(id, 'signatureOnlyGroups', signatureOnlyGroups);

  const byHash = new Map();
  for (const file of candidates) {
    const digest = hashes.get(file.path);
    if (!digest) continue;
    const bucket = byHash.get(digest.sha256);
    if (bucket) bucket.push({ file, bytes: digest.bytes });
    else byHash.set(digest.sha256, [{ file, bytes: digest.bytes }]);
  }

  const findings = [];
  for (const [sha256, bucket] of byHash) {
    if (bucket.length <= maxCopies) continue;

    // Which copy survives is decided by traceability first: `classify` is the
    // policy's own answer to "may this be rebuilt", and a keeper chosen by a one
    // millisecond `mtime` difference landed on the throwaway copy of nearly every
    // group in this workspace (G-018). Time only orders copies that rank the same.
    // `isProtectedPath` first: it is the union of `classification.protected` and the
    // registry's `protected: true` entries (G-014), and both mean "do not remove
    // this". A group whose declared original ranked as plain `canonical` kept
    // pointing at the other copy, which is advice a human would follow.
    const rankOf = (file) =>
      ctx.isProtectedPath(file.rel) === true
        ? KEEP_CLASS_RANK.protected
        : KEEP_CLASS_RANK[ctx.classify(file.rel)] ?? KEEP_CLASS_RANK.canonical;
    const ordered = bucket.map((item) => item.file).sort(compareKeep(keepPolicy, rankOf));
    const keep = ordered[0];
    const removable = ordered.slice(1);
    // Copies sharing the keeper's rank were written by one operation when their
    // mtimes fall inside the same-batch window. Their order is an accident of
    // milliseconds, so the group becomes a review instead of a `rm -f`: no deletion
    // list may rest on a coin flip.
    const bestRank = rankOf(keep);
    const contenders = ordered.filter((file) => rankOf(file) === bestRank);
    const keepSpanMs =
      Math.max(...contenders.map((file) => file.mtimeMs)) -
      Math.min(...contenders.map((file) => file.mtimeMs));
    const keepUncertain = contenders.length > 1 && keepSpanMs < KEEP_TIE_MS;
    const bytes = bucket[0].bytes;
    const reclaimableBytes = bytes * (bucket.length - 1);
    // Any protected member makes the whole group un-auto-fixable: the keep policy
    // could point at the keeper, and a delete list is no place to discover that.
    const protectedPaths = bucket
      .map((item) => item.file)
      .filter((file) => ctx.isProtectedPath(file.rel))
      .map((file) => file.path);
    // A signature is strong evidence, not proof. The finding is still reported —
    // that is the whole point of a cheap scan — but nothing may be deleted on the
    // strength of 128 KiB, and a group that never got its stage two (budget, or a
    // partial scan) must not pretend otherwise.
    const fullyProven = bucket.every((item) => proven.has(item.file.path));
    // `truncated` is the other half of "may I delete this": a bounded walk means
    // there are copies on disk this run never saw, so the walked slice cannot prove
    // that removing one of its members leaves the payload alive anywhere (G-011).
    const fixable =
      protectedPaths.length === 0 && fullyProven && keepUncertain !== true && ctx.truncated !== true;
    const name = path.basename(keep.path);

    findings.push(
      finding(id, {
        severity: config.severity,
        title: fullyProven
          ? `${bucket.length} identical copies of ${name}`
          : `${bucket.length} copies of ${name} share a head-and-tail signature`,
        detail: fullyProven
          ? `${bucket.length} of ${candidates.length} candidate file(s) \u2265` +
            ` ${formatBytes(minBytes)} share the same sha256 and size ${formatBytes(bytes)}` +
            (ctx.truncated === true ? ' (bounded scan: this count covers the slice that was walked)' : '') +
            (keepUncertain
              ? ` The keeper is uncertain: the top-ranked copies were written within ${KEEP_TIE_MS} ms of` +
                ' each other, so their order is not evidence of which one is the original.'
              : '')
          : `${bucket.length} of ${candidates.length} candidate file(s) share size ${formatBytes(bytes)} and the ` +
            'same first and last 64 KiB. That is strong evidence, not proof: run the CLI without `maxHashBytes` ' +
            'for a full confirmation before removing anything.' +
            (ctx.truncated === true ? ' The scan was bounded; the count describes the walked slice only.' : ''),
        paths: ordered.map((file) => file.path),
        suggestion: keepUncertain
          ? `keeper uncertain (same rank, mtime within ${KEEP_TIE_MS} ms); identify the original by hand before removing any of the ${removable.length}`
          : `keep ${keep.path}; remove the other ${removable.length} ` +
          `(≈${formatBytes(reclaimableBytes)})`,
        evidence: {
          sha256,
          verifiedBy: fullyProven ? 'sha256' : 'signature',
          candidates: candidates.length,
          signatureGroups,
          unreadableCandidates: unreadable,
          bytes,
          copies: bucket.length,
          reclaimableBytes,
          keep: keep.path,
          keepUncertain,
          protectedPaths,
        },
        fixable,
        key: sha256,
      }),
    );
  }

  return findings;
}
