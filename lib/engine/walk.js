/**
 * Deterministic, read-only directory traversal.
 *
 * Invariants that matter for an audit tool:
 * - directory symlinks are never followed (no loops, no escaping the root),
 * - ignored subtrees are skipped before they can inflate stats,
 * - `maxDepth` / `maxEntries` set `truncated` instead of throwing,
 * - entries come back sorted by relative path so two runs are comparable.
 *
 * The traversal is breadth-first over batches of directories and resolves every
 * non-directory entry through one bounded `lstat` pool. On a DrvFs mount a single
 * stat is a round-trip; measured over 3000 entries on WSL, 8 in flight is ~14x
 * faster than one at a time, while 32 adds nothing. Serial traversal of a
 * 100k-file tree takes minutes and looks like a hang, which is why the pool is
 * not an optimisation but a requirement.
 *
 * A plain directory is fully described by its readdir `dirent`, so the walk takes
 * no `lstat` for it: the one DrvFs round-trip per directory is pure saving.
 *
 * Progress is published through the optional `onProgress`, throttled below the
 * UI's refresh rate and fed from the same counters that end up in `stats`, so it
 * can neither stall the loop nor change the audit.
 */

import { readdir, lstat, readlink } from 'node:fs/promises';
import path from 'node:path';

import { matchesAny } from './glob.js';
import { checkAborted, toPosix } from './util.js';

const DEFAULT_MAX_ENTRIES = 200000;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_CONCURRENCY = 16;

/**
 * Minimum spacing between walk progress events. The callback runs inside the loop
 * and a bar redrawn ten times a second costs more than the information is worth.
 */
const PROGRESS_INTERVAL_MS = 50;
/** ...and at least once per this many entries, however fast the batch moves. */
const PROGRESS_ENTRY_STEP = 256;

/**
 * Sort two dirents by name.
 * @param {{ name: string }} a
 * @param {{ name: string }} b
 * @returns {number}
 */
function byName(a, b) {
  return a.name === b.name ? 0 : a.name < b.name ? -1 : 1;
}

/**
 * Walk a tree without following symlinked directories.
 *
 * @param {object} options
 * @param {string} options.root Absolute audit root.
 * @param {readonly string[]} [options.ignore] Glob patterns relative to the root.
 * @param {number} [options.maxDepth] Deepest directory level that is descended into.
 * @param {number} [options.maxEntries] Hard cap on recorded entries.
 * @param {number} [options.concurrency] Filesystem operations in flight.
 * @param {ReadonlySet<string>} [options.skipPaths] Absolute paths never recorded (audit metadata).
 * @param {AbortSignal} [options.signal]
 * @param {(snapshot: { entries: number, files: number, bytes: number, dirs: number, elapsedMs: number }) => void} [options.onProgress]
 *   Receives throttled walk snapshots; errors thrown by it are ignored.
 * @returns {Promise<{ entries: object[], truncated: boolean, reason: string|null, stats: object }>}
 */
export async function walkTree(options) {
  const root = options.root;
  const ignore = options.ignore ?? [];
  const maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : DEFAULT_MAX_DEPTH;
  const maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : DEFAULT_MAX_ENTRIES;
  const concurrency =
    Number.isFinite(options.concurrency) && options.concurrency > 0
      ? Math.max(1, Math.floor(options.concurrency))
      : DEFAULT_CONCURRENCY;
  const skipPaths = options.skipPaths ?? new Set();
  // Two different exclusions, and conflating them caused the worst defect this
  // plugin has had:
  //   `ignore` — not part of the world at all (`.git`, `node_modules`): the path is
  //     not recorded, so no rule may speak about it either way;
  //   `prune`  — too expensive to open, but *it exists*: one stub entry is recorded
  //     (name, kind, path, `descended: false`) and never descended into.
  // A walk that treats "not walked" as "does not exist" answered `_archive/ does
  // not exist` on a workspace whose archive was 316 MB, and offered to `rm -rf`
  // recording directories whose media files were merely git-ignored.
  const prune = Array.isArray(options.prune) ? options.prune : [];
  const signal = options.signal;

  const entries = [];
  const ignoreGlobs = Array.isArray(options.ignore) ? options.ignore : [];
  /** Every child `readdir` returned, before any exclusion: the truth about emptiness. */
  const rawChildren = new Map();
  /** Children this walk recorded (visible or pruned stub): what the audit can see. */
  const recordedChildren = new Map();
  let truncated = false;
  /** Which bound cut the walk short: `entries`, `depth`, or null. */
  let truncationReason = null;
  // A permission error or a vanished file must not be silent: a tree that cannot
  // be fully read is not the same as a compliant tree, and the caller needs to
  // know the audit was partial.
  let unreadable = 0;
  /** Subtrees recorded but deliberately not opened. */
  let pruned = 0;
  let symlinks = 0;
  let files = 0;
  let directories = 0;
  let bytes = 0;

  let frontier = [{ dir: root, depth: 0 }];
  /** Visible child count per listed directory; `null` when the walk never got there. */
  const listedChildren = new Map();

  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const walkStartedAt = Date.now();
  /** Timestamp of the last accepted snapshot; the throttle ignores the rest. */
  let lastEmitAt = 0;
  /** Entries recorded at the last snapshot, for the count-based half of the throttle. */
  let lastEmitEntries = 0;
  /** Records discovered but not yet materialised; folded into `seen` for progress. */
  let inFlight = 0;

  /**
   * Publish a walk snapshot.
   *
   * The values are read from the same counters the loop increments, so a consumer
   * never sees a number the final `stats` will contradict. `force` exists for the
   * closing event: a UI must be able to leave the walk phase even when the walk
   * finished inside the throttle window.
   *
   * @param {boolean} [force] Emit regardless of the throttle.
   * @returns {void}
   */
  function report(force = false) {
    if (onProgress === null) return;
    const now = Date.now();
    // Time alone is not enough: a 900-file batch materialises in a few milliseconds,
    // so a pure time throttle publishes one update for the whole batch and the bar
    // jumps. Emitting per PROGRESS_ENTRY_STEP entries keeps the motion honest without
    // flooding (this workspace emits at most ~670 walk events in a full audit).
    if (
      force !== true &&
      now - lastEmitAt < PROGRESS_INTERVAL_MS &&
      entries.length - lastEmitEntries < PROGRESS_ENTRY_STEP
    ) {
      return;
    }
    lastEmitAt = now;
    lastEmitEntries = entries.length;
    try {
      onProgress({
        entries: entries.length,
        files,
        bytes,
        dirs: directories,
        // Names already *discovered* but not yet recorded: the stat pool runs between
        // two materialisations, and without this the counters froze for seconds while
        // thousands of files were being stat'ed. `seen` is what a progress bar should
        // follow; `entries` stays the authoritative final count.
        seen: entries.length + inFlight,
        elapsedMs: now - walkStartedAt,
      });
    } catch {
      // A broken listener is a UI defect, not an audit failure: ignore it.
    }
  }

  while (frontier.length > 0) {
    checkAborted(signal);
    if (entries.length >= maxEntries) {
      truncated = true;
      truncationReason = 'entries';
      break;
    }
    const batch = frontier;
    frontier = [];

    // 1) list every directory of this batch, bounded.
    const listings = [];
    for (let at = 0; at < batch.length; at += concurrency) {
      const slice = batch.slice(at, at + concurrency);
      const listed = await Promise.all(
        slice.map(async (frame) => {
          try {
            return { frame, dirents: await readdir(frame.dir, { withFileTypes: true }) };
          } catch {
            return { frame, dirents: null };
          }
        }),
      );
      for (const item of listed) {
        if (item.dirents === null) unreadable += 1;
        else {
          listings.push(item);
          inFlight += item.dirents.length;
        }
      }
      // Listing is the slow half on this mount: one `readdir` of a 20k-entry directory
      // can take seconds, and a batch of them can take ten. Reporting per slice keeps
      // the bar honest even when the counters cannot move yet.
      report();
    }
    checkAborted(signal);

    // 2) classify: a plain directory needs no stat, everything else does.
    const records = [];
    const needsStat = [];
    for (const { frame, dirents } of listings) {
      dirents.sort(byName);
      // `rawChildren` is `dirents.length` — every name the filesystem returned, no
      // exclusions. Emptiness is only provable from this number.
      rawChildren.set(frame.dir, dirents.length);
      let recorded = 0;
      for (const dirent of dirents) {
        const abs = path.join(frame.dir, dirent.name);
        const rel = toPosix(path.relative(root, abs));
        if (matchesAny(rel, ignore)) continue;
        if (skipPaths.has(abs)) continue;
        recorded += 1;
        const pruned = prune.length > 0 && matchesAny(rel, prune);
        const record = {
          frame,
          dirent,
          abs,
          rel,
          depth: frame.depth + 1,
          st: null,
          missing: false,
          pruned,
        };
        records.push(record);
        // A directory is classified by `dirent` alone, so it needs no stat; a file
        // or symlink does (a pruned *file* too, because its size is the whole
        // reason `large-files` exists). No rule reads a directory's mtime —
        // backups.js already expects the 0 fallback — so the only thing saved
        // here is one DrvFs round-trip per directory.
        if (!dirent.isDirectory() || dirent.isSymbolicLink()) needsStat.push(record);
      }
      recordedChildren.set(frame.dir, recorded);
    }

    // 3) one bounded stat pool for the whole batch.
    let cursor = 0;
    let statDone = 0;
    const workers = Array.from({ length: Math.min(concurrency, needsStat.length) }, async () => {
      while (cursor < needsStat.length) {
        const record = needsStat[cursor];
        cursor += 1;
        try {
          record.st = await lstat(record.abs);
        } catch {
          record.missing = true;
          unreadable += 1;
        }
        statDone += 1;
        if (statDone % PROGRESS_ENTRY_STEP === 0) report();
        if (cursor % 512 === 0) checkAborted(signal);
      }
    });
    await Promise.all(workers);
    checkAborted(signal);

    // 4) resolve symlink targets through the same bounded pattern.
    const links = records.filter((record) => record.st !== null && record.st.isSymbolicLink());
    let linkCursor = 0;
    const linkWorkers = Array.from({ length: Math.min(concurrency, links.length) }, async () => {
      while (linkCursor < links.length) {
        const record = links[linkCursor];
        linkCursor += 1;
        record.linkTarget = null;
        record.linkTargetAbs = null;
        try {
          record.linkTarget = await readlink(record.abs);
          record.linkTargetAbs = path.resolve(record.frame.dir, record.linkTarget);
        } catch {
          // A link that cannot be read is still a link; it is reported as dead.
        }
        try {
          const target = await lstat(record.linkTargetAbs ?? record.abs);
          record.linkDead = false;
          record.linkTargetIsDirectory = target.isDirectory();
        } catch {
          record.linkDead = true;
          record.linkTargetIsDirectory = false;
        }
      }
    });
    await Promise.all(linkWorkers);

    // 5) materialise entries, honouring the entry cap without dropping the batch.
    const room = maxEntries - entries.length;
    if (records.length > room) {
      records.length = Math.max(0, room);
      truncated = true;
      truncationReason = 'entries';
    }

    let sinceEmit = 0;
    for (const record of records) {
      if (record.missing) {
        inFlight = Math.max(0, inFlight - 1);
        continue;
      }
      inFlight = Math.max(0, inFlight - 1);
      const st = record.st;
      const isSymlink = st ? st.isSymbolicLink() : false;
      const isDirectory = st ? st.isDirectory() : true;
      const isFile = st ? st.isFile() : false;

      // L5: version-control metadata never belongs to workspace content, and every
      // tree has it. Skipped here rather than by policy, so it holds for every
      // caller. `.gitignore` patterns arrive as `options.ignore`.
      const relPosix = record.rel;
      if (relPosix === '.git' || relPosix.startsWith('.git/')) continue;
      if (ignoreGlobs.length > 0 && matchesAny(relPosix, ignoreGlobs)) continue;

      const entry = {
        path: record.abs,
        rel: record.rel,
        name: record.dirent.name,
        depth: record.depth,
        isFile,
        isDirectory,
        isSymlink,
        size: isFile ? st.size : 0,
        mtimeMs: st ? st.mtimeMs : 0,
        ext: isFile ? path.extname(record.dirent.name).toLowerCase() : '',
      };

      if (isSymlink) {
        entry.linkTarget = record.linkTarget ?? null;
        entry.linkTargetAbs = record.linkTargetAbs ?? null;
        entry.linkDead = record.linkDead === true;
        entry.linkTargetIsDirectory = record.linkTargetIsDirectory === true;
        symlinks += 1;
      }

      // Where the walk stopped, and why. `descended: false` means "exists, interior
      // unknown" — never "absent", and never "empty".
      entry.descended = record.pruned !== true;
      if (record.pruned === true) entry.pruned = true;

      entries.push(entry);
      if (isFile) {
        files += 1;
        bytes += st.size;
      } else if (isDirectory) {
        directories += 1;
      }

      // Count-based progress tick. It must sit here, above the `continue` for files:
      // a directory of 900 files is one batch and one directory, so an emit placed
      // after the directory branch fires once for the whole batch.
      sinceEmit += 1;
      if (sinceEmit >= PROGRESS_ENTRY_STEP) {
        sinceEmit = 0;
        report();
      }

      if (!isDirectory) continue;
      if (record.pruned === true) {
        pruned += 1;
        continue;
      }
      if (record.depth >= maxDepth) {
        record.deepDirectory = true;
        truncated = true;
        truncationReason = truncationReason ?? 'depth';
        continue;
      }
      frontier.push({ dir: record.abs, depth: record.depth });
    }

    // The batch boundary, for the case where the batch was smaller than 256.
    report();

    if (truncated) break;

    // 6) a depth cut is only worth reporting when the cut directory was not empty.
    const deep = records.filter((record) => record.deepDirectory === true);
    if (deep.length > 0) {
      let deepCursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(concurrency, deep.length) }, async () => {
          while (deepCursor < deep.length) {
            const record = deep[deepCursor];
            deepCursor += 1;
            if (await hasVisibleChildren(record.abs, root, ignore)) truncated = true;
          }
        }),
      );
    }
  }

  // The closing walk event is forced: the throttle may have swallowed the last
  // batch, and a consumer switching from walk to rules needs that boundary.
  report(true);

  // Three states that must never share a value:
  //   `rawChildCount: 0`  — provably empty;
  //   `rawChildCount: n`  — n names on disk, `childCount` of them recorded;
  //   `rawChildCount: null` — never opened (pruned or cut off): unknown.
  // The earlier single `childCount` made "everything inside is ignored" look
  // identical to "nothing inside", which is how 41 recording directories were once
  // recommended for `remove`.
  for (const entry of entries) {
    if (entry.isDirectory !== true || entry.isSymlink === true) continue;
    if (entry.descended !== true) {
      entry.rawChildCount = null;
      entry.childCount = null;
      continue;
    }
    entry.rawChildCount = rawChildren.has(entry.path) ? rawChildren.get(entry.path) : null;
    entry.childCount = recordedChildren.has(entry.path) ? recordedChildren.get(entry.path) : null;
  }

  entries.sort((a, b) => (a.rel === b.rel ? 0 : a.rel < b.rel ? -1 : 1));

  return {
    entries,
    reason: truncationReason,
    truncated,
    stats: { entries: entries.length, files, directories, symlinks, bytes, unreadable, pruned },
  };
}

/**
 * True when a directory holds at least one entry the walk would have recorded.
 * @param {string} dir Absolute directory.
 * @param {string} root Absolute audit root.
 * @param {readonly string[]} ignore Glob patterns.
 * @returns {Promise<boolean>}
 */
async function hasVisibleChildren(dir, root, ignore) {
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const dirent of dirents) {
    const abs = path.join(dir, dirent.name);
    if (matchesAny(toPosix(path.relative(root, abs)), ignore)) continue;
    return true;
  }
  return false;
}
