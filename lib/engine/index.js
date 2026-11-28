/**
 * dsh-layout-governor — audit engine.
 *
 * Public surface (the host half codes against exactly this):
 *   audit(options)            -> Promise<Report>
 *   buildFixPlan(report, {})  -> { markdown, script, actions }
 *   formatReport(report, fmt) -> string
 *
 * Adding a rule takes two files:
 *   1. create `lib/engine/rules/<id>.js` exporting `{ id, defaults, run(ctx) }`
 *   2. import it below and append it to `RULES`
 * Nothing else reads rule names, so ordering in `RULES` is the report order.
 *
 * The engine is strictly read-only. It never deletes, moves, writes or chmods
 * anything inside the audited tree; the only writer in this package is the CLI's
 * stdout.
 */

import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';

import { composeTree, createClassifier } from './classify.js';
import { buildFixPlan } from './fixplan.js';
import { formatReport } from './format.js';
import { compareFindings, resolveRegistryPath, resolveWalkConcurrency } from './audit-order.js';
import { matchesAny } from './glob.js';
import { createHashPool } from './hashing.js';
import {
  findPolicy,
  findPolicySync,
  loadPolicy,
  loadPolicySync,
  policySignature,
  resolveAutofix,
  resolveClassification,
  resolveIgnore,
  resolveRuleConfigs,
} from './policy.js';
import { loadRegistry } from './registry.js';
import { checkAborted, roundMs } from './util.js';
import { walkTree } from './walk.js';

import * as ruleBackups from './rules/backups.js';
import * as ruleDocs from './rules/docs.js';
import * as ruleDuplicates from './rules/duplicates.js';
import * as ruleEmptyDirs from './rules/empty-dirs.js';
import * as ruleFamilies from './rules/families.js';
import * as ruleLargeFiles from './rules/large-files.js';
import * as ruleNameCollisions from './rules/name-collisions.js';
import * as ruleProtected from './rules/protected.js';
import * as ruleTopLevel from './rules/top-level.js';

/** Stable engine id written into every report. */
const ENGINE_ID = 'dsh-layout-governor';

/** Engine version written into every report. */
const ENGINE_VERSION = '0.6.0';

/** Rule modules in report order. */
export const RULES = [
  ruleTopLevel,
  ruleBackups,
  ruleDuplicates,
  ruleFamilies,
  ruleLargeFiles,
  ruleDocs,
  // Structure, not content: the two rules this workspace actually needed and did
  // not have. Both read what the walk already recorded, so neither costs a stat.
  ruleEmptyDirs,
  ruleNameCollisions,
  ruleProtected,
];

const DEFAULT_LIMITS = {
  maxEntries: 200000,
  // 16 was not enough for this workspace: the .NET SDK shipped inside
  // `_projects/FetchO/.tools` reaches deeper than 16, and hitting the bound turned
  // every rule's answer into a partial one (`protected` could not verify anything at
  // all). A depth limit is a safety valve, not a design target.
  maxDepth: 32,
  // 32, not 16: measured on the DrvFs workspace, a 3.8k-entry subtree walked in
  // 0.93 s at 32 parallel stats against 1.44 s at 16 (cold) and 0.99 s (warm).
  // The automatic scan keeps its own two-at-a-time budget; this is the deliberate one.
  walkConcurrency: 32,
  hashConcurrency: 4,
};

/**
 * Audit a workspace tree against a policy file.
 *
 * @param {object} options
 * @param {string} options.root Audit root (absolute, or resolved from cwd).
 * @param {string} [options.policyPath] Defaults to `<root>/layout.policy.yml`.
 * @param {string} [options.registryPath] Defaults to the policy value, then `<root>/layout.registry.yml`.
 * @param {AbortSignal} [options.signal] Cancels the walk and any in-flight hashing.
 * @param {object} [options.limits] `{ maxEntries, maxDepth, walkConcurrency, hashConcurrency }`.
 * @param {string[]} [options.onlyRules] Restrict the run to these rule ids.
 * @param {boolean} [options.allRulesOff] Negative control: force every rule disabled.
 * @param {string} [options.query] Skip the walk and answer one index query instead.
 * @param {(event: object) => void} [options.onProgress] Live progress. Optional,
 *   synchronous, and never allowed to alter the result.
 * @returns {Promise<object>} Report.
 */

/**
 * A refusal this plugin can explain, as opposed to a runtime failure.
 *
 * The CLI prints `message` verbatim, so the text names the path and what to do;
 * the `code` field lets a caller switch on the reason without parsing prose.
 */
export class AuditError extends Error {
  /**
   * @param {string} code Machine-readable reason.
   * @param {string} message One line, naming the path.
   */
  constructor(code, message) {
    super(message);
    this.name = 'AuditError';
    this.code = code;
  }
}

export async function audit(options = {}) {
  const startedAt = Date.now();
  const signal = options.signal;
  checkAborted(signal);

  const root = path.resolve(options.root ?? process.cwd());
  // A walk over a path that does not exist finds nothing, and "found nothing" is
  // indistinguishable from "compliant". Refuse instead of reporting a green tree
  // for a typo: a governance tool that cannot tell those apart is worse than none.
  // L7: a missing root and a root that is a file are two different mistakes, and
  // both must explain themselves instead of surfacing a bare Node error.
  let rootStat;
  try {
    rootStat = await stat(root);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new AuditError('root-missing', `root does not exist: ${root} (check --root or run from the workspace)`);
    }
    if (error && error.code === 'EACCES') {
      throw new AuditError('root-unreadable', `root is not readable: ${root} (check permissions)`);
    }
    throw new AuditError('root-unavailable', `cannot read root ${root}: ${String(error && error.message)}`);
  }
  if (!rootStat.isDirectory()) {
    throw new AuditError('root-not-directory', `root is a file, expected a directory: ${root}`);
  }
  // Discovery climbs from the root, so auditing a subdirectory obeys the
  // workspace policy above it without a flag.
  const located = await findPolicy({ root, explicitPath: options.policyPath });
  const policyPath = located.path;

  const policy = await loadPolicy({ policyPath });
  const classification = resolveClassification(policy.doc);
  const autofix = resolveAutofix(policy.doc);
  const ignore = resolveIgnore(policy.doc);
  // The gate's own vocabulary, taken from the same document the rules read, so the
  // report and a refusal can never disagree about what is allowed.
  const topLevelConfig =
    typeof policy.doc.rules === 'object' && policy.doc.rules !== null && policy.doc.rules['top-level']
      ? policy.doc.rules['top-level']
      : {};
  const topLevelAllow = Array.isArray(topLevelConfig.allow)
    ? topLevelConfig.allow.filter((item) => typeof item === 'string')
    : [];
  const topLevelAllowPatterns = Array.isArray(topLevelConfig.allowPatterns)
    ? topLevelConfig.allowPatterns.filter((item) => typeof item === 'string')
    : [];
  // L6: `--rule nope` used to shrink the audit silently. A misspelt id is a
  // configuration error and the report has to carry it.
  const requestedOnly = Array.isArray(options.onlyRules) ? options.onlyRules : [];
  const unknownRules = requestedOnly.filter((id) => !RULES.some((rule) => rule.id === id));
  const configErrors =
    unknownRules.length === 0
      ? []
      : [
          {
            code: 'unknown-rule',
            ids: unknownRules,
            known: RULES.map((rule) => rule.id),
            message: `unknown rule id(s): ${unknownRules.join(', ')}`,
          },
        ];

  const configs = resolveRuleConfigs(policy.doc, RULES, {
    allRulesOff: options.allRulesOff === true,
    onlyRules: options.onlyRules,
    policyPresent: policy.present,
  });

  const registryPath = resolveRegistryPath(policyPath, options, configs);
  const registry = await loadRegistry({ registryPath });

  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
  // This plugin writes nothing into the tree it audits: no database, no cache file.
  // It is a fixture, not an index. Only the policy and the registry are skipped.
  const skipPaths = new Set([policyPath, registryPath]);

  // `.gitignore` is **not** an existence boundary.
  //
  // Versions of this engine fed the workspace's `.gitignore` into the walker's
  // ignore list. The day the workspace became one git repository — with
  // `_archive/**`, `_references/**`, `**/*.mp4`, `**/*.vhdx`, `**/*.iso` and
  // `**/*.wim` in it — the audit stopped seeing 80 % of the tree and then reported
  // the consequences as facts: `README claims a missing top-level directory:
  // _archive/` (it was 316 MB), `video/capture/xinghe/live/20261117/ holds no
  // entries` (19 recordings inside), and zero large files at all.
  //
  // The distinction git makes is "should this be committed". The question an audit
  // asks is "does this exist and what is in it". They are not the same question,
  // and answering the second with the first produced conclusions that read as
  // permission to delete. `.gitignore` is read for nothing here.
  //
  // Cost is paid where the policy says to: `classification.regenerable` is *pruned*
  // for a bounded automatic scan (one stub entry per subtree, still visible to the
  // rules), and a deliberate audit walks everything its policy does not ignore.
  const prune = options.skipRegenerable === true ? classification.regenerable : [];

  // Progress is advisory telemetry, not an input: the counters below are copied
  // from the walk and the rules, never fed back, so an absent or broken listener
  // cannot change what the audit concludes. A three-minute walk with no visible
  // motion is indistinguishable from a hang, which is why this exists at all.
  const progressHook = typeof options.onProgress === 'function' ? options.onProgress : null;
  const ruleTotal = RULES.length;
  /** 1-based index of the running rule in `RULES`; 0 while the walk is the only work. */
  let ruleIndex = 0;
  /** Counters of the latest walk snapshot; rule and done events reuse them. */
  let progressCounters = { entries: 0, files: 0, bytes: 0, dirs: 0, seen: 0 };

  /**
   * Publish one progress event.
   *
   * @param {'walk'|'rules'|'done'} phase Phase the audit is in.
   * @param {object|null} snapshot Fresh counters, or null to reuse the last ones.
   * @param {string|null} ruleId Rule being reported; null outside the rules phase.
   * @returns {void}
   */
  function progress(phase, snapshot, ruleId) {
    if (progressHook === null) return;
    if (snapshot !== null) {
      progressCounters = {
        entries: snapshot.entries,
        files: snapshot.files,
        bytes: snapshot.bytes,
        dirs: snapshot.dirs,
        // Discovered-but-not-yet-recorded names: the honest driver for a progress bar
        // during the stat phase, where `entries` cannot move.
        seen: Number.isFinite(snapshot.seen) ? snapshot.seen : snapshot.entries,
      };
    }
    const event = {
      phase,
      entries: progressCounters.entries,
      files: progressCounters.files,
      bytes: progressCounters.bytes,
      dirs: progressCounters.dirs,
      seen: progressCounters.seen,
      ruleId,
      ruleIndex,
      ruleTotal,
      elapsedMs: Date.now() - startedAt,
    };
    try {
      progressHook(event);
    } catch {
      // A UI defect must not turn a completed read into a rejected audit.
    }
  }

  const walkProgress =
    progressHook === null ? undefined : (snapshot) => progress('walk', snapshot, null);

  const walked = await walkTree({
    root,
    ignore,
    prune,
    maxDepth: Number(limits.maxDepth),
    maxEntries: Number(limits.maxEntries),
    concurrency: resolveWalkConcurrency(limits, DEFAULT_LIMITS.walkConcurrency),
    skipPaths,
    signal,
    onProgress: walkProgress,
  });

  const entries = walked.entries;
  const files = entries.filter((entry) => entry.isFile);
  const byRel = new Map(entries.map((entry) => [entry.rel, entry]));
  const topLevel = entries.filter((entry) => entry.depth === 1);

  const backupsConfig = configs.get(ruleBackups.id);
  const classify = createClassifier({
    classification,
    backupRoots: backupsConfig && Array.isArray(backupsConfig.allowedRoots)
      ? backupsConfig.allowedRoots
      : ['_archive'],
  });

  const hashMode = options.hashMode === 'partial' ? 'partial' : 'full';
  const pool = createHashPool({
    concurrency: limits.hashConcurrency,
    mode: hashMode,
    signal,
  });
  const textCache = new Map();

  // `registry.entries[].protected` is documented as "there is no second copy
  // anywhere" (docs/policy.md), and it was written by registry.js:44 and read by
  // nothing: the duplicate group holding the declared original still arrived as
  // `fixable: true` and the plan `rm -f`'d exactly that file (G-014). The declaration
  // is now part of the same protection set as `classification.protected`, so every
  // consumer of `ctx.isProtectedPath` — duplicates included — inherits it.
  const registryProtected = (Array.isArray(registry.entries) ? registry.entries : [])
    .filter((entry) => entry.protected === true)
    .map((entry) => entry.path);

  const ctx = {
    root,
    signal,
    options,
    limits,
    // A rule whose finding means "this is *absent*" may only speak about a tree it
    // saw whole. `protected` and the stale branch of `large-files` both use absence
    // as the alarm, and an automatic scan is always bounded — without this flag
    // every refresh cried that an irreplaceable original had vanished.
    truncated: walked.truncated,
    truncatedReason: walked.reason ?? null,
    /** Subtrees the walk recorded but did not open: existence proven, interior unknown. */
    pruned: entries.filter((entry) => entry.pruned === true).map((entry) => entry.rel),
    /** Names the policy excluded outright: no rule may speak about them. */
    ignored: ignore,
    /** Directories the walk could not read: absence is unprovable below them. */
    unreadable: walked.stats.unreadable ?? 0,
    policy: {
      path: policyPath,
      present: policy.present,
      version: policy.version,
      inherited: located.inherited,
      ignore,
      classification,
    },
    registry,
    entries,
    files,
    topLevel,
    byRel,
    note,
    classify,
    rule: (id) => configs.get(id) ?? { enabled: false, severity: 'info' },
    hashMode,
    isRegenerable: (rel) => classify(rel) === 'regenerable',
    isProtectedPath: (rel) => matchesAny(rel, classification.protected) || matchesAny(rel, registryProtected),
    // Files, not bare paths: a signature needs the size to know where the tail is.
    hashAll: (files, stage) => pool.hashAll(files, stage),
    async readText(rel) {
      const abs = path.join(root, rel);
      if (textCache.has(abs)) return textCache.get(abs);
      let value = null;
      try {
        value = await readFile(abs, 'utf8');
      } catch {
        value = null;
      }
      textCache.set(abs, value);
      return value;
    },
  };

  const findings = [];
  const ruleReports = [];
  // Every rule must be able to say what it looked at, not just what it found. A
  // "0 findings" line from a scan that hashed four files is a lie by omission.
  const coverage = new Map();

  
/**
   * Record one coverage counter for the rule that is running.
   * @param {string} ruleId Rule id.
   * @param {string} key Counter name.
   * @param {number} value Amount to add.
   * @returns {void}
   */
  function note(ruleId, key, value) {
    const row = coverage.get(ruleId) ?? {};
    row[key] = (row[key] ?? 0) + value;
    coverage.set(ruleId, row);
  }
  /** Whether this run judged anything at all. */
  let anyRuleEnabled = false;

  // The rules phase is a second bar: the walk is the expensive half, but a rule
  // that hashes 40k duplicates can still run for a minute on its own. One event
  // opens the phase, one follows each rule, and `done` closes the audit.
  ruleIndex = 1;
  progress('rules', null, RULES[0].id);

  for (const rule of RULES) {
    ruleIndex = RULES.indexOf(rule) + 1;
    const config = configs.get(rule.id);
    const ruleStart = Date.now();
    // Called even when disabled: the rule itself must honour `enabled`, so the
    // negative-control test proves gating rather than trusting the orchestrator.
    checkAborted(signal);
    const produced = await rule.run(ctx);
    const durationMs = roundMs(Date.now() - ruleStart);
    for (const item of produced) findings.push(item);
    if (config.enabled) anyRuleEnabled = true;
    ruleReports.push({
      id: rule.id,
      enabled: config.enabled,
      // L8: "skipped" and "ran and found nothing" are different facts, and only one
      // of them is a statement about the tree.
      status: config.enabled ? 'ran' : 'skipped',
      skipReason: config.enabled
        ? null
        : options.allRulesOff === true
          ? 'all-off'
          : configErrors.length > 0
          ? 'warn'
          : policy.present === false
            ? 'policy-absent'
            : 'disabled',
      coverage: coverage.get(rule.id) ?? {},
      // Why the rule's number is not a statement about the whole tree (G-006).
      truncatedReason: walked.truncated ? walked.reason ?? 'limits' : null,
      // A rule that ran while the walk was cut short cannot claim a clean zero.
      truncated: walked.truncated && config.enabled,
      severity: config.severity,
      findings: produced.length,
      durationMs,
    });
    progress('rules', null, rule.id);
  }

  progress('done', null, null);

  findings.sort(compareFindings);

  const counts = { fail: 0, warn: 0, info: 0 };
  for (const item of findings) {
    if (counts[item.severity] !== undefined) counts[item.severity] += 1;
  }

  const hashStats = pool.stats();

  const report = {
    engine: ENGINE_ID,
    engineVersion: ENGINE_VERSION,
    generatedAt: new Date().toISOString(),
    root,
    policy: {
      path: policyPath,
      // Null when the file was never read: a defaults hash on a missing path reads
      // as "policy present and current" and cannot be used for drift detection.
      sha256: policy.sha256,
      source: policy.source,
      version: policy.version,
      inherited: located.inherited,
      present: policy.present,
      // L9: the allowlist the gate actually enforces, so a refusal can be resolved
      // without opening the file the report just said is missing.
      topLevel: {
        allow: topLevelAllow,
        allowPatterns: topLevelAllowPatterns,
        ignore,
      },
      state: policy.present ? 'present' : 'absent',
    },
    registry: { path: registryPath, present: registry.present },
    protection: {
      patterns: classification.protected,
      // The patterns are a rule; these are the paths that actually matched. A
      // mover must not guess from a glob whether a subtree holds something
      // irreplaceable — it asks this list instead.
      paths: entries
        .filter((entry) => matchesAny(entry.rel, classification.protected))
        .map((entry) => entry.path)
        .slice(0, 500),
    },
    autofix,
    // A partial audit may not claim compliance *about the rules it ran*. With every
    // rule switched off nothing was judged at all, so the negative control has to
    // stay green — the truncation is reported in `stats`, not as a verdict.
    overall:
      counts.fail > 0
        ? 'fail'
        : configErrors.length > 0
          ? // A rule id that does not exist means the audit was narrower than asked
            // for; that is a misconfiguration, not a clean tree.
            'warn'
          : policy.present === false
          ? // Nothing was declared, so the tree was never judged against this
            // workspace's own layout — with every rule defaulting to off there is not
            // even a default to judge by. "Missing configuration" and "clean" must not
            // produce the same verdict.
            'warn'
          : counts.warn > 0
            ? 'warn'
            : anyRuleEnabled &&
                (walked.truncated || (walked.stats.unreadable ?? 0) > 0 || (walked.stats.pruned ?? 0) > 0)
              ? 'warn'
              : 'pass',
    configErrors,
    // Why the verdict is what it is, in one word a caller can switch on.
    verdictReason:
      counts.fail > 0
        ? 'findings'
        : configErrors.length > 0
          ? 'config'
          : policy.present === false
          ? 'no-policy'
          : counts.warn > 0
            ? 'findings'
            : walked.truncated || (walked.stats.unreadable ?? 0) > 0 || (walked.stats.pruned ?? 0) > 0
              ? 'partial'
              : 'clean',
    counts,
    rules: ruleReports,
    findings,
    stats: {
      entries: walked.stats.entries,
      files: walked.stats.files,
      directories: walked.stats.directories,
      symlinks: walked.stats.symlinks,
      bytes: walked.stats.bytes,
      unreadable: walked.stats.unreadable ?? 0,
      // Subtrees that exist and were not opened. Without this number a `--fast`
      // report reads as a complete one: same verdict shape, a fraction of the tree.
      pruned: walked.stats.pruned ?? 0,
      hashMode,
      hashRequested: hashMode,
      hashedFiles: hashStats.hashedFiles,
      hashedBytes: hashStats.hashedBytes,
      // `hashMode: full` with zero bytes means "no candidate needed a second pass",
      // which is a different statement from "nothing was hashed".
      hashIdle: hashStats.hashedFiles === 0,
      durationMs: roundMs(Date.now() - startedAt),
      truncated: walked.truncated,
    truncatedReason: walked.reason ?? null,
    /** Subtrees the walk recorded but did not open: existence proven, interior unknown. */
    pruned: entries.filter((entry) => entry.pruned === true).map((entry) => entry.rel),
    /** Names the policy excluded outright: no rule may speak about them. */
    ignored: ignore,
    /** Directories the walk could not read: absence is unprovable below them. */
    unreadable: walked.stats.unreadable ?? 0,
    },
    composition: composeTree(files, classify),
  };

  return report;
}

export {
  buildFixPlan,
  findPolicy,
  findPolicySync,
  formatReport,
  loadPolicy,
  loadPolicySync,
  policySignature,
};
