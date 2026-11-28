/**
 * The panel's data surface: two exact `/api` routes.
 *
 * `/report` produces the report the panel renders; `/progress` reads the scan that is
 * already running, so a panel can show a live status line without asking for a second
 * audit. The panel never parses the tree and never recomputes a verdict; keeping the
 * panel and the tool on the same producer is what makes "the sidebar says red, the
 * tool said pass" impossible.
 */

import path from 'node:path';

import { buildFixPlan } from '../engine/index.js';

/** Route path, registered on the shared connection channel. */
const REPORT_PATH = '/api/layout-governor/report';

/**
 * Progress path. A poll on this route must be safe every 400 ms: it reads one object
 * the runner mutates in place, and never starts, joins or caches a scan.
 */
const PROGRESS_PATH = '/api/layout-governor/progress';

/**
 * History path. Read-only: it answers "where has this been looking" from what the host
 * already recorded, so opening the dashboard never triggers a scan.
 */
const HISTORY_PATH = '/api/layout-governor/history';

/** A cold scan of a large tree is slow; the route gives up long before the socket does. */
const SCAN_TIMEOUT_MS = 600_000;

/**
 * Event fields copied into the progress record.
 *
 * The record is named `dirs` (what a panel draws) while the engine says `directories`
 * (what a rule sees), so the end-of-scan copy from `report.stats` needs one mapping
 * the event stream does not.
 */
const PROGRESS_FIELDS = [
  'phase', 'entries', 'files', 'bytes', 'dirs', 'seen', 'ruleId', 'ruleIndex', 'ruleTotal', 'elapsedMs',
];

/**
 * JSON response with the shared no-store policy.
 * @param {object} value Response body.
 * @param {number} [status] HTTP status.
 * @returns {Response} The response.
 */
function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}

/**
 * Create the writer for the shared progress record.
 *
 * The record lives in the host module and is mutated in place: a scan emits an event
 * per directory and per rule, and a panel polls it every 400 ms. A fresh snapshot per
 * event would tax the scan it describes, so the record is never replaced. One integer
 * — the run token — decides which scan owns it: a scan that settles after a newer one
 * began drops its own update instead of overwriting the newer numbers.
 *
 * @param {object} record The mutable record the `/progress` route reads.
 * @returns {{ begin: (root: string) => { onProgress: (event: unknown) => void, end: (report?: object) => object|undefined } }}
 *   A per-run writer pair.
 */
export function createProgressTracker(record) {
  let token = 0;

  return {
    /**
     * Start a fresh record for one scan, in place.
     * @param {string} root Absolute root being audited.
     * @returns {{ onProgress: (event: unknown) => void, end: (report?: object) => object|undefined }}
     *   `onProgress` goes to the engine, `end` closes the record when it settles.
     */
    begin(root) {
      token += 1;
      const current = token;
      record.running = true;
      record.root = root;
      record.phase = 'walk';
      record.entries = 0;
      record.files = 0;
      record.bytes = 0;
      record.dirs = 0;
      record.ruleId = null;
      record.ruleIndex = 0;
      record.ruleTotal = 0;
      record.elapsedMs = 0;
      record.startedAt = Date.now();
      record.finishedAt = null;
      return {
        /**
         * Fold one engine event into the record. It never throws: a scan must not be
         * able to fail because a bystander asked how it was doing.
         * @param {unknown} event Engine progress event.
         * @returns {void}
         */
        onProgress(event) {
          try {
            if (current !== token || event === null || typeof event !== 'object') return;
            for (const field of PROGRESS_FIELDS) {
              const value = event[field];
              if (value !== undefined && value !== null) record[field] = value;
            }
          } catch {
            // Observability is best-effort by definition; the scan owns the real work.
          }
        },
        /**
         * Close the record when the scan settles — from its report when there is one.
         *
         * The report's own stats are the authority for the end state: an engine build
         * without progress events (or a scan answered from the cache, which never
         * begins a run) still leaves the panel with the numbers that were produced.
         *
         * @param {object} [report] Resolved report, or nothing after a rejection.
         * @returns {object|undefined} The same report, so this can be a `then` handler.
         */
        end(report) {
          if (current !== token) return report;
          record.running = false;
          record.finishedAt = Date.now();
          record.elapsedMs = record.finishedAt - (record.startedAt ?? record.finishedAt);
          if (report === null || typeof report !== 'object') return report;
          record.phase = 'done';
          const stats = report.stats ?? {};
          for (const field of PROGRESS_FIELDS) {
            if (Number.isFinite(stats[field])) record[field] = stats[field];
          }
          if (Number.isFinite(stats.directories)) record.dirs = stats.directories;
          return report;
        },
      };
    },
  };
}

/**
 * Build the root guard both routes share.
 *
 * The body is untrusted. Without this check any caller could enumerate any readable
 * directory on the host through one POST; only the configured root and the open
 * workspaces are acceptable.
 *
 * @param {(() => string[])|undefined} allowedRoots Supplier bound to the row config.
 * @returns {(candidate: string) => boolean} True when the candidate is inside an allowed root.
 */
function createRootCheck(allowedRoots) {
  return function permitted(candidate) {
    if (typeof allowedRoots !== 'function') return true;
    const roots = allowedRoots();
    if (!Array.isArray(roots) || roots.length === 0) return true;
    return roots.some((base) => candidate === base || candidate.startsWith(`${base}${path.sep}`));
  };
}

/**
 * Read a request body as JSON, treating anything unparsable as no body at all.
 * @param {Request} request Incoming request.
 * @returns {Promise<unknown>} Parsed body, or `{}`.
 */
async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

/** Refusal for a root the profile does not own. */
const ROOT_NOT_PERMITTED = {
  code: 'layout-governor/root-not-permitted',
  message: 'That directory is not one of this profile\u2019s workspaces.',
};

/**
 * Create the report route handler.
 * @param {object} deps
 * @param {(root: string, options: object) => Promise<object>} deps.runAudit Cached audit runner.
 * @param {(requested: unknown) => string} deps.resolveRoot Root resolver bound to the row config.
 * @param {(() => string[])|undefined} [deps.allowedRoots] Roots a body may name.
 * @param {(open: boolean) => void} [deps.setPanelOpen] Told whether a panel is expanded.
 * @returns {(request: Request) => Promise<Response>} Fetch-shaped handler.
 */
function createReportHandler({ runAudit, resolveRoot, allowedRoots, setPanelOpen }) {
  const permitted = createRootCheck(allowedRoots);
  /** At most one scan per window: a POST must not become a disk stressor. */
  let lastCallAt = 0;
  const MIN_INTERVAL_MS = 2000;

  return async function handleReport(request) {
    const body = await readBody(request);

    // A presence-only ping answers "is anybody looking" and nothing else. It must
    // not scan, and it must not consume the throttle window: the panel's unmount
    // ping used to push `lastCallAt` forward, so reopening within two seconds made
    // the *first real* status scan come back 429 and the panel sat empty until the
    // reader clicked a button.
    if (body?.probe === true) {
      if (typeof setPanelOpen === 'function') setPanelOpen(body?.open === true);
      return json({ ok: true, value: null });
    }

    // The panel tells the Host whether it is expanded. Background scans are gated on
    // that, so a collapsed panel costs nothing — that is the difference between a
    // sidebar tool and a process-wide disk stressor.
    if (typeof setPanelOpen === 'function') setPanelOpen(body?.open === true);

    const now = Date.now();
    // `force` is the panel's deliberate refresh: it already bypasses the throttle and
    // must keep doing so. A forced *status* scan is still a bounded one, which is why
    // the flag only reaches the cache, never the walk.
    if (body?.force !== true && now - lastCallAt < MIN_INTERVAL_MS) {
      return json(
        {
          ok: false,
          error: { code: 'layout-governor/too-frequent', message: 'A scan just ran; wait a moment.' },
        },
        429,
      );
    }

    // No session behind an HTTP request: the resolver falls back to the open
    // workspace, which is what a panel is looking at.
    const root = resolveRoot(typeof body?.root === 'string' ? body.root : undefined);
    if (!permitted(root)) {
      return json({ ok: false, error: ROOT_NOT_PERMITTED }, 403);
    }
    lastCallAt = now;

    // `status` is the default because opening a panel is not a request to walk 171k
    // entries: the engine's `automatic` mode brings its own bounded budget and its
    // regenerable-subtree pruning. `stats.truncated` in the answer is what tells the
    // panel it is holding a slice, so no new field is needed to say so.
    const mode = body?.mode === 'full' ? 'full' : 'status';
    try {
      const report = await runAudit(root, {
        ...(mode === 'status' ? { automatic: true } : {}),
        force: body?.force === true,
        signal: AbortSignal.timeout(SCAN_TIMEOUT_MS),
      });
      return json({ ok: true, value: { ...report, fixPlan: buildFixPlan(report) } });
    } catch (error) {
      return json({
        ok: false,
        error: {
          code: 'layout-governor/scan-failed',
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  };
}

/**
 * Create the progress route handler.
 *
 * It answers "what is this root's scan doing right now" without doing any work: it
 * starts nothing, joins nothing, logs nothing and issues no stat of its own. That is
 * what makes a 400 ms poll of a three-minute audit free.
 *
 * @param {object} deps
 * @param {(requested: unknown) => string} deps.resolveRoot Root resolver bound to the row config.
 * @param {(() => string[])|undefined} [deps.allowedRoots] Roots a body may name.
 * @param {object} [deps.progress] The record the audit runner mutates in place.
 * @returns {(request: Request) => Promise<Response>} Fetch-shaped handler.
 */
function createProgressHandler({ resolveRoot, allowedRoots, progress }) {
  const permitted = createRootCheck(allowedRoots);

  return async function handleProgress(request) {
    const body = await readBody(request);
    const root = resolveRoot(typeof body?.root === 'string' ? body.root : undefined);
    if (!permitted(root)) {
      return json({ ok: false, error: ROOT_NOT_PERMITTED }, 403);
    }
    // One record per scan mode: asking for `status` must never hand back a full scan's
    // numbers, and asking for `full` must not answer with a bounded scan's. `null` says
    // "nothing is known about this root in this mode", which is also what a panel gets
    // before any audit — and it is never an invitation for this route to start one.
    const mode = body?.mode === 'full' ? 'full' : 'status';
    const record = progress?.[mode];
    const value = record !== undefined && record !== null && record.root === root ? { ...record } : null;
    return json({ ok: true, value });
  };
}

/**
/**
 * Create the history route handler.
 *
 * The dashboard must not need a scan to have something to show, so this route only
 * reads what already happened: the rows the host recorded, plus any scan in flight.
 * It starts nothing, so polling it is free.
 *
 * @param {object} deps Same dependencies as the report handler, plus `history`.
 * @returns {(request: Request) => Promise<Response>} Fetch-shaped handler.
 */
function createHistoryHandler({ resolveRoot, allowedRoots, history, progress }) {
  const permitted = createRootCheck(allowedRoots);

  return async function handleHistory(request) {
    const body = await readBody(request);
    const root = resolveRoot(typeof body?.root === 'string' ? body.root : undefined);
    if (!permitted(root)) {
      return json({ ok: false, error: ROOT_NOT_PERMITTED }, 403);
    }
    const rows = typeof history?.read === 'function' ? history.read() : [];
    const running = ['full', 'status']
      .map((mode) => progress?.[mode])
      .filter((record) => record?.running === true)
      .map((record) => ({ ...record }));
    return json({ ok: true, value: { root, entries: rows, running } });
  };
}

/**
 * Register the routes when the profile carries a connection channel.
 * @param {object} ctx Registrant context.
 * @param {object} deps Same dependencies as {@link createReportHandler}, plus
 *   `progress`: the record read by the progress route.
 * @returns {() => void} Disposer that removes both routes from this context.
 */
export function mountReportRoute(ctx, deps) {
  let dispose = null;
  ctx.inject(['connection'], (scoped) => {
    const connection = scoped.get('connection');
    if (connection === undefined || typeof connection.fetch?.register !== 'function') return;
    dispose = scoped.effect(
      () => {
        const unregister = [
          connection.fetch.register({
            path: REPORT_PATH,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: createReportHandler(deps),
          }),
          connection.fetch.register({
            path: PROGRESS_PATH,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: createProgressHandler(deps),
          }),
          connection.fetch.register({
            path: HISTORY_PATH,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: createHistoryHandler(deps),
          }),
        ];
        // The effect's disposer must undo both registrations: a half-unmounted pair
        // leaves a reloaded plugin answering the old route forever.
        return () => {
          for (const remove of unregister) {
            if (typeof remove === 'function') remove();
          }
        };
      },
      'layout-governor: panel routes',
    );
  });
  return () => {
    if (typeof dispose === 'function') dispose();
    else if (dispose !== null) Promise.resolve(dispose).catch(() => {});
  };
}
