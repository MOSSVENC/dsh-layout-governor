/**
 * Browser half of the layout-governor bundle.
 *
 * One panel in the `main` column: the composition of the audited tree, the findings
 * of the last scan, and a live progress bar for the deliberate full scan. Every
 * number comes from a Host route; the panel never reads the disk, so the panel and
 * the `layout_audit` tool cannot disagree.
 *
 * One file because the Web loader hands a client bundle `require('react')` and
 * nothing else; pure helpers at the top are re-exported under `helpers`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-layout-governor',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useMemo, useState } = React;
    const h = React.createElement;

    const NS = 'dsh-layout-governor';
    const REPORT_ROUTE = '/api/layout-governor/report';
    const PROGRESS_ROUTE = '/api/layout-governor/progress';
    const HISTORY_ROUTE = '/api/layout-governor/history';
    /** History is a dashboard refresh: a few seconds is plenty and costs nothing. */
    const HISTORY_POLL_MS = 4_000;
    const VISIBLE_FINDINGS = 8;
    // 400 ms reads as motion on a three-minute scan and costs nothing on a quiet tree.
    // 250 ms: the progress route does no work, and a reader watching a three-minute
    // scan should see the numbers move, not step.
    const PROGRESS_POLL_MS = 250;
    /** Local readout cadence; the elapsed seconds tick even between poll answers. */
    const CLOCK_TICK_MS = 250;
    // Background ticks are bounded status scans, never the full one.
    const PANEL_POLL_MS = 60_000;
    const MAX_PATH = 62;

    /** Client context captured by `apply`; the panel never receives it as a prop. */
    let clientContext = null;

    /**
     * Panel state lives **outside** the component.
     *
     * Clicking another main view and coming back unmounts and remounts the panel. With
     * state inside the component, that remount reset the elapsed clock, blanked the
     * progress reading and dropped the report of a three-minute walk that was still
     * running on the host — the panel "forgot" a scan it had started. State that
     * describes a running job belongs to the job, not to the view showing it.
     */
    const panelState = {
      report: undefined,
      reportMode: undefined,
      fullReport: undefined,
      history: [],
      historyRoot: '',
      historyRunning: [],
      scanning: undefined,
      runId: 0,
      scanStartedAt: 0,
      progress: null,
      stale: false,
      throttled: false,
      message: '',
    };
    /** Re-render hooks for the one mounted panel (there is only ever one). */
    const panelListeners = new Set();

    /** Merge into the panel state and wake the view. */
    function publish(patch) {
      Object.assign(panelState, patch);
      for (const listener of panelListeners) listener();
    }

    /** Reset the store to its blank shape; used by the client tests. */
    function resetPanelState() {
      publish({
        report: undefined,
        reportMode: undefined,
        fullReport: undefined,
        history: [],
        historyRoot: '',
        historyRunning: [],
        scanning: undefined,
        runId: 0,
        scanStartedAt: 0,
        progress: null,
        stale: false,
        throttled: false,
        message: '',
      });
    }

    /**
     * Identifies the newest scan request. A slower earlier request must not clear the
     * busy state of a newer one: that is how a half-second status scan used to stamp
     * "not scanning" over a running three-minute walk, stop the progress poll, and let
     * the 60-second tick start yet another scan behind the user's back.
     */
    let runSeq = 0;

    /** Flat dictionaries: the locale registry stores key to template string. */
    const EN = {
      'panel.title': 'Layout governor',
      'panel.statusScan': 'Quick scan',
      'panel.fullScan': 'Full scan',
      'panel.progress': 'Scan progress',
      'panel.entries': '{count} entries scanned',
      'panel.rate': '{bytes}/s',
      'panel.rulesDone': 'rule {id} {index}/{total}',
      'panel.elapsed': '{seconds}s elapsed',
      'panel.progressWaiting': 'Waiting for the first progress reading',
      'panel.walking': 'walking the tree',
      'panel.modeFull': 'full',
      'panel.modeStatus': 'quick',
      'panel.failShort': 'fail',
      'panel.warnShort': 'warn',
      'panel.statScans': 'scans',
      'panel.statEntries': 'entries (last)',
      'panel.statWarn': 'warnings (last)',
      'panel.statLast': 'last run',
      'panel.trend': 'entries per scan',
      'panel.history': 'what was scanned',
      'panel.noHistory': 'No scan has run yet. Ask the Agent to audit a tree.',
      'panel.roots': 'directories audited',
      'panel.rules': 'which rules fire',
      'panel.noRules': 'nothing recorded yet',
      'panel.size': 'what the tree is made of',
      'panel.activity': 'scan activity',
      'panel.rootsUnit': 'directories',
      'panel.expand': 'Show details',
      'panel.collapse': 'Hide details',
      'panel.throttled': 'The host is throttling scans; the next tick retries.',
      'panel.failed': 'Scan failed',
      'panel.clean': 'No findings. The tree matches the policy.',
      'panel.composition': 'Space by class',
      'panel.findings': 'Findings',
      'panel.suggestion': 'Suggestion',
      'panel.rules': 'Rules',
      'panel.footer': 'Read-only scan · {files} files · {bytes} · {ms} ms',
      'panel.root': 'Root',
      'panel.showAll': 'Show all {count}',
      'panel.showLess': 'Show less',
      'panel.fixPlanHint':
        'The fix plan is generated, never executed: run layout-governor --fix-plan in a terminal.',
      'panel.autofixLive': 'Self-healing on: misplaced backups are moved into _archive automatically.',
      'panel.autofixDry': 'Self-healing on, dry run: the plan is reported but nothing moves.',
      'panel.bounded': 'Quick bounded scan (top of the tree) — use "Full scan" for the whole picture.',
      'panel.goal': 'Goal: the workspace keeps a map anyone can read — every top-level entry declared, every file with a home.',
      'panel.stale': 'refresh failed, showing the last scan',
      'panel.icon': 'Layout governor',

      'overall.fail': 'Needs action',
      'overall.warn': 'Worth a look',
      'overall.pass': 'Compliant',
      'class.regenerable': 'Regenerable',
      'class.backup': 'Backup',
      'class.protected': 'Protected',
      'class.canonical': 'Canonical',
      'class.unknown': 'Other',
    };

    const ZH = {
      'panel.title': '目录治理',
      'panel.statusScan': '快速扫描',
      'panel.fullScan': '全量扫描',
      'panel.progress': '扫描进度',
      'panel.entries': '已扫描 {count} 个条目',
      'panel.rate': '{bytes}/秒',
      'panel.rulesDone': '当前规则 {id} {index}/{total}',
      'panel.elapsed': '已用时 {seconds} 秒',
      'panel.progressWaiting': '正在等待第一份进度读数',
      'panel.walking': '正在遍历目录',
      'panel.modeFull': '全量',
      'panel.modeStatus': '快速',
      'panel.failShort': 'fail',
      'panel.warnShort': 'warn',
      'panel.statScans': '扫描次数',
      'panel.statEntries': '条目（最近）',
      'panel.statWarn': '警告（最近）',
      'panel.statLast': '最近耗时',
      'panel.trend': '每次扫描的条目数',
      'panel.history': '扫过哪里',
      'panel.noHistory': '还没有扫描记录。让 Agent 去审计一个目录。',
      'panel.roots': '扫过哪些目录',
      'panel.rules': '哪条规则在报',
      'panel.noRules': '还没有记录',
      'panel.size': '空间构成',
      'panel.activity': '扫描活跃度',
      'panel.rootsUnit': '个目录',
      'panel.expand': '展开详情',
      'panel.collapse': '收起详情',
      'panel.throttled': '宿主正在限速，下一个周期会自动重试。',
      'panel.failed': '扫描失败',
      'panel.clean': '没有发现问题，盘面与策略一致。',
      'panel.composition': '空间构成',
      'panel.findings': '问题清单',
      'panel.suggestion': '建议',
      'panel.rules': '规则',
      'panel.footer': '只读扫描 · {files} 个文件 · {bytes} · {ms} ms',
      'panel.root': '根目录',
      'panel.showAll': '展开全部 {count} 条',
      'panel.showLess': '收起',
      'panel.fixPlanHint': '修复方案只生成不执行：在终端跑 layout-governor --fix-plan 查看。',
      'panel.autofixLive': '自愈已开：位置错误的备份会被自动收进 _archive。',
      'panel.autofixDry': '自愈已开但为试运行：只出方案，不搬文件。',
      'panel.bounded': '本次是快速的有限扫描（只看树的浅层）——要看全貌请点「全量扫描」。',
      'panel.goal': '目标：让工作区始终有一张能读懂的地图——每个顶层条目都在册，每份文件都有一个家。',
      'panel.stale': '刷新失败，显示上一次结果',
      'panel.icon': '目录治理',

      'overall.fail': '需要处理',
      'overall.warn': '值得一看',
      'overall.pass': '合规',
      'class.regenerable': '可再生',
      'class.backup': '备份',
      'class.protected': '保护',
      'class.canonical': '正典',
      'class.unknown': '其它',
    };

    const SEVERITY_COLOR = { fail: '#d9424a', warn: '#d98324', info: '#5a7d9a' };
    /** Verdict to dictionary key, for the one-line summary above the composer. */
    const VERDICT_KEY = { fail: 'overall.fail', warn: 'overall.warn', pass: 'overall.pass', info: 'overall.warn' };
    const CLASS_COLOR = {
      regenerable: '#3f8f6b',
      backup: '#8a6fb0',
      protected: '#c2506b',
      canonical: '#3f74b0',
      unknown: '#8a8f98',
    };
    const ACCENT = 'var(--color-accent, #3f74b0)';
    const MUTED = 'var(--color-text-secondary, rgba(128,128,128,0.95))';
    const BORDER = 'rgba(127,127,127,0.24)';
    const MONO = 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)';

    /** Every style the panel uses, so no element carries literals of its own. */
    const STYLES = {
      // The body belongs in the main column. No `height: 100%`: the column sizes the
      // panel, and a hard 100% inside a slot is what clipped the old sidebar body.
      panel: {
        display: 'flex', flexDirection: 'column', gap: 10, padding: '14px 16px 18px',
        minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', overflowY: 'auto',
        fontSize: 12.5, color: 'inherit',
      },
      header: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 },
      // `minWidth: 0` on every text-bearing flex child is the fix for clipped rows: a
      // flex child defaults to `min-width: auto`, refuses to shrink, and overflows.
      bodyScroll: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 9, overflowWrap: 'anywhere' },
      title: { flex: '1 1 auto', minWidth: 0, fontSize: 12, fontWeight: 600 },
      iconButton: {
        padding: '2px 7px', border: `1px solid ${BORDER}`, borderRadius: 6, background: 'transparent',
        color: 'inherit', fontSize: 11, cursor: 'pointer', minWidth: 0,
      },
      body: { display: 'flex', flexDirection: 'column', gap: 9, minWidth: 0 },
      goalLine: { fontSize: 11.5, lineHeight: 1.5, color: MUTED, paddingBottom: 2, borderBottom: `1px solid ${BORDER}`, overflowWrap: 'anywhere' },
      progress: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      progressHead: { display: 'flex', flexWrap: 'wrap', gap: '2px 8px', alignItems: 'baseline', minWidth: 0 },
      progressRow: { display: 'flex', flexWrap: 'wrap', gap: '2px 10px', alignItems: 'baseline', minWidth: 0 },
      progressLabel: { flex: '0 1 auto', minWidth: 0, fontSize: 11.5, fontWeight: 600, overflowWrap: 'anywhere' },
      progressValue: { minWidth: 0, fontSize: 11, color: MUTED, fontFamily: MONO, overflowWrap: 'anywhere' },
      // Determinate is 6 px; the indeterminate bar is a thin 3 px stripe that still
      // carries live counters — a spinner alone would say nothing.
      progressTrack: { position: 'relative', borderRadius: 999, overflow: 'hidden', background: 'rgba(127,127,127,0.16)' },
      progressFill: {
        position: 'absolute',
        left: 0,
        top: 0,
        bottom: 0,
        borderRadius: 999,
        background: ACCENT,
        // Without this the bar steps by whole readings and reads as stutter; 240 ms
        // of linear easing below a 250 ms poll interval looks continuous.
        transition: 'width 240ms linear, opacity 240ms linear',
      },
      section: { display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 },
      label: { fontSize: 11, color: MUTED },
      empty: { fontSize: 11.5, color: MUTED },
      verdictRow: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', minWidth: 0 },
      verdictBadge: { fontSize: 11, fontWeight: 600, padding: '1px 7px', borderRadius: 999, color: '#fff' },
      verdictCounts: { fontSize: 11, color: MUTED, overflowWrap: 'anywhere' },
      barTrack: { display: 'flex', height: 8, borderRadius: 999, overflow: 'hidden', background: 'rgba(127,127,127,0.16)' },
      legend: { display: 'flex', flexWrap: 'wrap', gap: '2px 10px', fontSize: 11, color: MUTED, minWidth: 0 },
      legendItem: { display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 },
      legendSwatch: { width: 7, height: 7, borderRadius: 2 },
      findings: { display: 'flex', flexDirection: 'column', minWidth: 0 },
      row: { borderTop: `1px solid ${BORDER}`, padding: '7px 0' },
      rowButton: {
        display: 'flex', alignItems: 'flex-start', gap: 7, width: '100%', padding: 0, border: 'none',
        background: 'transparent', color: 'inherit', textAlign: 'left', cursor: 'pointer', font: 'inherit', minWidth: 0,
      },
      dot: { flex: '0 0 auto', width: 7, height: 7, marginTop: 5, borderRadius: '50%' },
      rowTitle: { flex: '1 1 auto', minWidth: 0, fontSize: 12, lineHeight: 1.45, overflowWrap: 'anywhere' },
      rowRule: { color: MUTED, marginLeft: 6, fontSize: 11 },
      chevron: { color: MUTED, fontSize: 11 },
      detail: { paddingLeft: 14, marginTop: 5, display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 },
      detailText: { fontSize: 11.5, lineHeight: 1.5, color: MUTED, overflowWrap: 'anywhere' },
      suggestion: { fontSize: 11.5, lineHeight: 1.5, overflowWrap: 'anywhere' },
      suggestionLabel: { fontSize: 11, letterSpacing: 0.2 },
      paths: { fontSize: 11, color: MUTED, fontFamily: MONO, lineHeight: 1.6, overflowWrap: 'anywhere' },
      toggle: {
        marginTop: 5, padding: 0, border: 'none', background: 'transparent', color: 'inherit',
        fontSize: 11, textDecoration: 'underline', cursor: 'pointer', textAlign: 'left', opacity: 0.75,
      },
      chips: { display: 'flex', flexWrap: 'wrap', gap: '3px 6px', fontSize: 10.5, color: MUTED, minWidth: 0 },
      chip: { padding: '0 5px', borderRadius: 4, border: `1px solid ${BORDER}` },
      error: { fontSize: 11.5, lineHeight: 1.5 },
      errorTitle: { fontWeight: 600 },
      errorMessage: { color: MUTED, wordBreak: 'break-word' },
      footer: { fontSize: 10.5, color: MUTED, lineHeight: 1.5, wordBreak: 'break-word' },
      hint: { fontSize: 10.5, color: MUTED, lineHeight: 1.5, overflowWrap: 'anywhere' },
    };

    /** Fill `{name}` placeholders in a dictionary template. */
    function interpolate(template, params) {
      if (params === undefined) return template;
      return template.replace(/\{(\w+)\}/g, (match, key) =>
        params[key] === undefined ? match : String(params[key]),
      );
    }

    /** A finite positive number, else 0: a missing progress field must not render NaN. */
    function count(value) {
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    }

    /** Format a byte count with a binary unit, one decimal above KiB. */
    function formatBytes(bytes) {
      const value = typeof bytes === 'number' && Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
      let index = 0;
      let scaled = value;
      while (scaled >= 1024 && index < units.length - 1) {
        scaled /= 1024;
        index += 1;
      }
      const digits = index === 0 || scaled >= 100 ? 0 : 1;
      return `${scaled.toFixed(digits)} ${units[index]}`;
    }

    /** Bytes per second from a cumulative count; the `/s` comes from the dictionary. */
    function formatRate(bytes, elapsedMs) {
      const elapsed = count(elapsedMs);
      return formatBytes(elapsed > 0 ? count(bytes) / (elapsed / 1000) : 0);
    }

    /** Seconds for the elapsed label: one decimal below a minute, whole above. */
    /** Group digits: 176089 reads as 176,089 at a glance; six digits do not. */
    function formatCount(value) {
      const number = count(value);
      return number < 10_000 ? String(number) : number.toLocaleString('en-US');
    }

    /** Timestamp for a row: `19:22` today, `11-21 19:22` otherwise. */
    function formatWhen(iso) {
      if (typeof iso !== 'string' || iso === '') return '-';
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '-';
      const pad = (value) => String(value).padStart(2, '0');
      const today = new Date();
      const sameDay =
        date.getFullYear() === today.getFullYear() &&
        date.getMonth() === today.getMonth() &&
        date.getDate() === today.getDate();
      const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
      return sameDay ? time : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
    }

    function formatElapsed(elapsedMs) {
      const seconds = count(elapsedMs) / 1000;
      return seconds < 60 ? seconds.toFixed(1) : String(Math.round(seconds));
    }

    /**
     * The bar is determinate only when a report for *this* root gives the entry
     * total — and only when that report saw the whole tree.
     *
     * The panel paints from a *bounded* status scan by default (about 700 entries),
     * so using its total as the denominator for a deliberate 171k-entry walk would
     * peg the bar at 100 % within the first second and then sit there. A truncated
     * report is not a denominator; an untruncated one is.
     */
    function progressTotal(progress, report, reportMode) {
      // A bounded status report is never a denominator: opening the panel produces one
      // with a few hundred entries, and using it pegged a 171k-entry walk at 100 %
      // within the first second — the bar looked frozen because it was full.
      if (reportMode !== 'full') return undefined;
      if (report?.stats?.truncated === true) return undefined;
      const total = report?.stats?.entries;
      if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return undefined;
      const left = progress?.root;
      const right = report?.root;
      if (typeof left === 'string' && typeof right === 'string' && left !== right) return undefined;
      return total;
    }

    /** Shorten an absolute path for a narrow pane, keeping the tail. */
    function shortPath(value) {
      const text = String(value ?? '');
      return text.length <= MAX_PATH ? text : `…${text.slice(-(MAX_PATH - 1))}`;
    }

    /** Which findings the panel currently shows: the first page, or all of them. */
    function pageFindings(findings, expanded, limit = VISIBLE_FINDINGS) {
      const all = Array.isArray(findings) ? findings : [];
      if (expanded === true) return { shown: all, hidden: 0 };
      return { shown: all.slice(0, limit), hidden: Math.max(0, all.length - limit) };
    }

    /**
     * A translator that prefers the Client locale service and degrades to the
     * embedded English copy when the registry rejects a key.
     */
    function makeTranslator(ctx) {
      const local = (key, params) => interpolate(EN[key] ?? key, params);
      try {
        const locale = ctx?.locale;
        if (locale !== undefined && typeof locale.bind === 'function') {
          const bound = locale.bind(NS);
          return (key, params) => {
            let text;
            try {
              text = bound(key, params);
            } catch {
              return local(key, params);
            }
            if (typeof text !== 'string' || text === '' || text === key) return local(key, params);
            return text;
          };
        }
      } catch {
        // The locale service is optional for a panel that must still render.
      }
      return local;
    }

    /** POST one Host route and unwrap its `{ ok, value }` envelope. */
    async function postRoute(route, body) {
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
        throw new Error(payload?.error?.message ?? 'unexpected response');
      }
      return payload.value;
    }

    /**
     * Fetch one report. `mode: 'status'` is the bounded scan (~1 s) and is the
     * default; `'full'` is the deliberate one. `open` is a presence signal, not a
     * scan request: the Host stops background work once nobody is looking.
     */
    async function fetchReport(options = {}) {
      // A probe carries no scan request: the Host only records presence for it, so
      // it can neither cost a walk nor eat the scan throttle.
      if (options.probe === true) {
        return postRoute(REPORT_ROUTE, { probe: true, open: options.open === true });
      }
      const body = { mode: options.mode === 'full' ? 'full' : 'status' };
      if (options.force === true) body.force = true;
      body.open = options.open === true;
      return postRoute(REPORT_ROUTE, body);
    }

    /** Read the progress route. A null value means no scan is running. */
    /**
     * Read the scan history. Read-only: the dashboard never asks the host to scan.
     * @returns {Promise<object|null>} `{ root, entries, running }` or null.
     */
    async function fetchHistory() {
      const value = await postRoute(HISTORY_ROUTE, {});
      return value !== null && typeof value === 'object' ? value : null;
    }

    async function fetchProgress(mode) {
      // `mode` matters: the Host keeps a separate record for the bounded status scan
      // and the deliberate full one, so a status reading can never be shown as the
      // progress of a three-minute walk (or wipe it).
      return (await postRoute(PROGRESS_ROUTE, { mode: mode === 'full' ? 'full' : 'status' })) ?? null;
    }

    /**
     * Live progress for a running full scan. A full audit of this workspace takes
     * minutes, so the bar shows motion with real numbers; without a denominator it
     * becomes a thin stripe that still prints live counters, never a bare spinner.
     */
    function ScanProgress({ progress, report, reportMode, t, now, fallbackStart }) {
      // `seen` counts names already discovered; `entries` only moves once a batch is
      // materialised. Following `seen` is what makes the number move during the stat
      // phase instead of sitting still for seconds.
      const entries = Math.max(count(progress?.seen), count(progress?.entries));
      const bytes = count(progress?.bytes);
      // The host's reading is the truth, but it arrives four times a second at best
      // and the walk can be quiet between batches. A local clock started at the same
      // moment keeps the seconds moving instead of freezing between updates.
      const startedAt = count(progress?.startedAt) || count(fallbackStart);
      const reportedMs = count(progress?.elapsedMs);
      const elapsedMs =
        startedAt > 0 && count(now) > 0 ? Math.max(reportedMs, count(now) - startedAt) : reportedMs;
      const total = progressTotal(progress, report, reportMode);
      // No denominator: fill by an *estimate* that only ever grows.
      //
      // A stripe that slides back and forth reads as a broken bar (it did — it looked
      // like dancing). This one is a monotonic ease over the first two minutes, capped
      // at 95 % so it never claims to be finished, and the real numbers underneath are
      // the authority. On completion the report replaces it.
      const estimate = Math.min(0.95, 1 - Math.exp(-elapsedMs / 75_000));
      const estimatedWidth = `${(estimate * 100).toFixed(1)}%`;
      const percent = total === undefined ? undefined : Math.max(0, Math.min(100, (entries / total) * 100));
      const waiting = progress === null || progress === undefined;
      return h(
        'div',
        { style: STYLES.progress, 'data-role': 'scan-progress' },
        h('div', { style: STYLES.progressHead },
          h('span', { style: STYLES.progressLabel }, t('panel.progress')),
          percent === undefined
            ? null
            : h('span', { style: STYLES.progressLabel }, `${Math.floor(percent)}%`),
          h('span', { style: STYLES.progressValue }, t('panel.elapsed', { seconds: formatElapsed(elapsedMs) })),
        ),
        h('div', {
          role: 'progressbar',
          'aria-label': t('panel.progress'),
          'aria-valuemin': 0,
          'aria-valuemax': total,
          'aria-valuenow': total === undefined ? undefined : entries,
          style: { ...STYLES.progressTrack, height: total === undefined ? 3 : 6 },
        },
          h('div', {
            style: {
              ...STYLES.progressFill,
              width: total === undefined ? estimatedWidth : `${percent}%`,
              opacity: total === undefined ? 0.75 : 1,
            },
          }),
        ),
        h('div', { style: STYLES.progressRow },
          waiting
            ? h('span', { style: STYLES.progressValue }, t('panel.progressWaiting'))
            : h('span', { style: STYLES.progressValue },
              t('panel.entries', { count: entries }), ' · ', formatBytes(bytes), ' · ',
              t('panel.rate', { bytes: formatRate(bytes, elapsedMs) }),
            ),
          progress === null || progress === undefined
            ? null
            : progress.ruleId === null || progress.ruleId === undefined
              ? h('span', { style: STYLES.progressValue }, t('panel.walking'))
              : h('span', { style: STYLES.progressValue },
              t('panel.rulesDone', {
                id: progress.ruleId,
                index: count(progress.ruleIndex),
                total: count(progress.ruleTotal),
              }),
            ),
        ),
      );
    }

    /** Verdict badge plus the three counters. */
    /**
     * The sidebar launcher: one small icon, nothing else. `sidebar.panellist` is a
     * list of panel icons — rendering the report here is what ate the sidebar.
     */
    function PanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block' },
      },
        h('path', {
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinejoin: 'round',
          d: 'M2.4 3.2h11.2M2.4 8h11.2M2.4 12.8h6.4',
        }),
        h('circle', { cx: 13.2, cy: 12.8, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      );
    }

    /**
     * The dashboard: where the Agent has been auditing, and what it found. Read-only by
     * contract — scanning is a tool call, not a button, so a human never operates this.
     */
    /**
     * Panel CSS, injected once.
     *
     * Modelled on `dsh-context`'s pulse card: a gradient-accented header, a four-up
     * stat grid, and tallies with a micro bar. Colours come from the app's design
     * tokens (`--dsw-alias-*`, `--color-*`) so light and dark themes both work, which
     * inline styles with hex literals cannot do.
     */
    const PANEL_CSS = `
.lg-root{--lg-violet:var(--color-violet-500,var(--dsw-alias-state-business-primary,#7c5cff));--lg-cyan:var(--color-teal-500,var(--dsw-alias-brand-primary,#12a5a5));display:flex;flex-direction:column;gap:10px;padding:10px;min-width:0;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:12px}
.lg-header{position:relative;display:grid;grid-template-columns:minmax(190px,1fr) auto;gap:10px 20px;padding:14px 16px 13px;border-radius:14px;overflow:hidden;border:1px solid color-mix(in srgb,var(--lg-violet) 22%,var(--dsw-alias-border-l2));background:radial-gradient(circle at 8% 0%,color-mix(in srgb,var(--lg-violet) 14%,transparent),transparent 42%),linear-gradient(115deg,color-mix(in srgb,var(--lg-cyan) 5%,transparent),transparent 55%),var(--dsw-alias-bg-layer-1);box-shadow:0 8px 28px color-mix(in srgb,var(--lg-violet) 7%,transparent)}
.lg-header::after{content:"";position:absolute;inset:auto 0 0;height:2px;opacity:.72;background:linear-gradient(90deg,var(--lg-violet),var(--lg-cyan),transparent 88%)}
.lg-heading{min-width:0}
.lg-eyebrow{font-size:9px;font-weight:750;letter-spacing:.18em;color:var(--lg-violet)}
.lg-title-row{display:flex;align-items:center;gap:9px;min-width:0;margin-top:3px}
.lg-title{margin:0;font-size:20px;line-height:1.2;letter-spacing:-.025em}
.lg-beacon{display:inline-flex;align-items:center;gap:2px;height:20px}
.lg-beacon i{display:block;width:3px;border-radius:3px;background:linear-gradient(var(--lg-cyan),var(--lg-violet));animation:lg-beacon 1.8s ease-in-out infinite}
.lg-beacon i:first-child{height:8px}
.lg-beacon i:nth-child(2){height:18px;animation-delay:.18s}
.lg-beacon i:nth-child(3){height:12px;animation-delay:.36s}
@keyframes lg-beacon{0%,100%{opacity:.55;transform:scaleY(.65)}50%{opacity:1;transform:scaleY(1)}}
.lg-sub{margin:5px 0 0;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.lg-stats{display:grid;grid-template-columns:repeat(4,minmax(62px,1fr));gap:6px;align-self:start;margin:0}
.lg-stat{padding:7px 9px 6px;border-radius:9px;border:1px solid color-mix(in srgb,var(--lg-violet) 13%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent);min-width:0}
.lg-stat dt{font-size:9px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-secondary)}
.lg-stat dd{margin:1px 0 0;font-size:20px;font-weight:720;line-height:1.1;font-variant-numeric:tabular-nums}
.lg-stat-scans dd{color:var(--lg-cyan)}
.lg-stat-warn dd{color:var(--dsw-alias-state-warning-primary,var(--lg-violet))}
.lg-body{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-width:0}
.lg-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:11px 12px 12px;display:flex;flex-direction:column;gap:7px;min-width:0}
.lg-card-title{display:flex;align-items:baseline;gap:7px;font-size:12px;font-weight:650}
.lg-count{margin-left:auto;font-size:10.5px;padding:1px 7px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.lg-tally{position:relative;display:flex;align-items:baseline;gap:7px;padding:2px 6px 5px;border-radius:6px;font-size:11px;min-width:0}
.lg-tally:nth-child(2n){background:color-mix(in srgb,var(--dsw-alias-label-secondary) 6%,transparent)}
.lg-dot{width:7px;height:7px;border-radius:50%;flex:none;align-self:center}
.lg-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,Menlo,monospace);font-size:11px}
.lg-num{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);font-size:11px}
.lg-tally-bar{position:absolute;left:6px;bottom:1px;height:2px;border-radius:1px;opacity:.45;background:var(--lg-violet)}
.lg-row{display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;gap:7px;align-items:baseline;padding:2px 6px 3px;border-radius:6px;font-size:11px;min-width:0}
.lg-row:nth-child(2n){background:color-mix(in srgb,var(--dsw-alias-label-secondary) 6%,transparent)}
.lg-time{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.lg-chip{font-size:9.5px;padding:0 5px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.lg-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lg-empty{padding:4px 2px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.lg-sizebar{display:flex;height:10px;border-radius:5px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);min-width:0}
.lg-seg{display:block;height:100%}
.lg-legend{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:10px;color:var(--dsw-alias-label-secondary);min-width:0}
.lg-legend-item{display:inline-flex;align-items:center;gap:4px;min-width:0}
.lg-swatch{width:7px;height:7px;border-radius:2px;flex:none}
.lg-heat{display:flex;flex-wrap:wrap;gap:3px;min-width:0}
.lg-cell{width:11px;height:11px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 14%,transparent);display:block}
.lg-cell-1{background:color-mix(in srgb,var(--lg-cyan) 30%,transparent)}
.lg-cell-2{background:color-mix(in srgb,var(--lg-cyan) 52%,transparent)}
.lg-cell-3{background:color-mix(in srgb,var(--lg-cyan) 74%,transparent)}
.lg-cell-4{background:var(--lg-cyan)}
@media (prefers-reduced-motion:reduce){.lg-beacon i{animation:none}}
`;

    /** Install {@link PANEL_CSS} once per page; a stub host simply skips it. */
    let stylesInstalled = false;
    function installStyles() {
      if (stylesInstalled || typeof document === 'undefined') return;
      try {
        const key = `${NS}/panel.css`;
        if (document.querySelector(`style[data-plugin-css=${JSON.stringify(key)}]`) !== null) {
          stylesInstalled = true;
          return;
        }
        const style = document.createElement('style');
        style.dataset.plugin = NS;
        style.dataset.pluginCss = key;
        style.textContent = PANEL_CSS;
        document.head.appendChild(style);
        stylesInstalled = true;
      } catch {
        // A host that cannot style is a host where the panel is merely uglier.
      }
    }

    /**
     * The dashboard, styled after `dsh-context`'s pulse card: an accented header with
     * eyebrow, title and live beacon, four stat tiles, then tallies and recent runs.
     *
     * It uses CSS classes and the app's design tokens instead of inline styles with
     * hardcoded hex colours — inline styles cannot express gradients, `color-mix`, or a
     * theme switch, which is why the first version looked like a spreadsheet.
     */
    function Dashboard() {
      const t = useMemo(() => makeTranslator(clientContext), []);
      const [, bump] = useState(0);
      installStyles();

      useEffect(() => {
        const listener = () => bump((value) => value + 1);
        panelListeners.add(listener);
        return () => {
          panelListeners.delete(listener);
        };
      }, []);

      // Reading only: a history fetch, never a report request.
      useEffect(() => {
        let alive = true;
        const tick = () => {
          fetchHistory()
            .then((value) => {
              if (alive && value !== null) {
                publish({ history: value.entries ?? [], historyRoot: value.root, historyRunning: value.running ?? [] });
              }
            })
            .catch(() => {});
        };
        tick();
        const handle = setInterval(tick, HISTORY_POLL_MS);
        return () => {
          alive = false;
          clearInterval(handle);
        };
      }, []);

      const rows = panelState.history;
      const running = panelState.historyRunning;
      const latest = rows[0];
      const root = panelState.historyRoot || latest?.root || '';

      const roots = [];
      for (const row of rows) {
        const found = roots.find((entry) => entry.root === row.root);
        if (found === undefined) roots.push({ root: row.root, row, count: 1 });
        else {
          found.count += 1;
          if (found.row.finishedAt < row.finishedAt) found.row = row;
        }
      }
      const peak = roots.reduce((max, entry) => Math.max(max, entry.row.entries), 0) || 1;

      const tiles = [
        ['lg-stat-scans', t('panel.statScans'), formatCount(rows.length)],
        ['lg-stat-entries', t('panel.statEntries'), formatCount(latest?.entries ?? 0)],
        ['lg-stat-warn', t('panel.statWarn'), formatCount(latest?.warn ?? 0)],
        ['lg-stat-last', t('panel.statLast'), latest === undefined ? '–' : `${formatElapsed(latest.durationMs ?? 0)}s`],
      ];

      const tallies = roots.slice(0, 8).map((entry, index) =>
        h('div', { key: `root-${index}`, className: 'lg-tally', title: entry.root },
          h('span', { className: 'lg-dot', style: { background: SEVERITY_COLOR[entry.row.verdict] ?? SEVERITY_COLOR.info } }),
          h('span', { className: 'lg-name' }, entry.root),
          h('span', { className: 'lg-num' }, `${entry.count}× · ${formatCount(entry.row.entries)}`),
          h('span', {
            className: 'lg-tally-bar',
            style: { width: `${Math.max(4, (entry.row.entries / peak) * 100)}%` },
          }),
        ),
      );

      // Which rule fires, and what the tree is made of: the two blocks that turn the
      // panel from a log into a statistic. Both come from the newest complete report in
      // the history, so nothing here needs a scan of its own.
      const base = rows.find((row) => row.mode === 'full' && row.truncated !== true) ?? latest;
      const ruleRows = (base?.rules ?? [])
        .slice()
        .sort((a, b) => b.findings - a.findings)
        .slice(0, 9);
      const rulePeak = ruleRows.reduce((max, rule) => Math.max(max, rule.findings), 0) || 1;
      const ruleList = ruleRows.map((rule, index) =>
        h('div', { key: `rule-${index}`, className: 'lg-tally' },
          h('span', { className: 'lg-dot', style: { background: SEVERITY_COLOR.warn } }),
          h('span', { className: 'lg-name' }, rule.id),
          h('span', { className: 'lg-num' }, formatCount(rule.findings)),
          h('span', { className: 'lg-tally-bar', style: { width: `${Math.max(4, (rule.findings / rulePeak) * 100)}%` } }),
        ),
      );

      // Activity: one column per day for the last 8 weeks, shaded by how many scans
      // ran that day. Cheap to compute, and it answers "is it actually working".
      const days = [];
      const dayMs = 86_400_000;
      const today = new Date();
      for (let back = 55; back >= 0; back -= 1) {
        const day = new Date(today.getTime() - back * dayMs);
        const key = `${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`;
        const count = rows.filter((row) => {
          const when = new Date(row.finishedAt);
          return `${when.getFullYear()}-${when.getMonth()}-${when.getDate()}` === key;
        }).length;
        days.push({ key, count });
      }
      const dayPeak = days.reduce((max, day) => Math.max(max, day.count), 0) || 1;
      const heat = days.map((day, index) =>
        h('span', {
          key: `day-${index}`,
          className: `lg-cell lg-cell-${Math.min(4, Math.ceil((day.count / dayPeak) * 4))}`,
          title: `${day.key}: ${day.count}`,
        }),
      );

      const classes = base?.classes ?? [];
      const classTotal = classes.reduce((sum, item) => sum + item.bytes, 0) || 1;
      const classBar = classes.map((item, index) =>
        h('span', {
          key: `class-${index}`,
          className: 'lg-seg',
          style: {
            width: `${Math.max(1, (item.bytes / classTotal) * 100)}%`,
            background: CLASS_COLOR[item.id] ?? SEVERITY_COLOR.info,
          },
          title: `${item.id}: ${formatBytes(item.bytes)}`,
        }),
      );

      const recent = rows.slice(0, 12).map((row, index) =>
        h('div', { key: `row-${index}`, className: 'lg-row' },
          h('span', { className: 'lg-time' }, formatWhen(row.finishedAt)),
          h('span', { className: 'lg-chip' }, row.mode === 'full' ? t('panel.modeFull') : t('panel.modeStatus')),
          h('span', { className: 'lg-path' }, row.root),
          h('span', { className: 'lg-num' },
            `${formatCount(row.entries)} · ${row.fail}/${row.warn}`),
        ),
      );

      const live = running.map((record, index) =>
        h('div', { key: `live-${index}`, className: 'lg-card' },
          h('div', { className: 'lg-card-title' }, t('panel.scanning'), h('span', { className: 'lg-count' }, record.root)),
          h(ScanProgress, { progress: record, report: panelState.fullReport, reportMode: 'full', t, now: Date.now(), fallbackStart: record.startedAt }),
        ),
      );

      return h('div', { className: 'lg-root' },
        h('section', { className: 'lg-header' },
          h('div', { className: 'lg-heading' },
            h('div', { className: 'lg-eyebrow' }, 'LAYOUT GOVERNOR'),
            h('div', { className: 'lg-title-row' },
              h('h2', { className: 'lg-title' }, t('panel.title')),
              h('span', { className: 'lg-beacon' }, h('i', {}), h('i', {}), h('i', {})),
            ),
            h('p', { className: 'lg-sub' }, rows.length === 0 ? t('panel.noHistory') : `${roots.length} ${t('panel.rootsUnit')} · ${root}`),
          ),
          h('dl', { className: 'lg-stats' },
            tiles.map(([modifier, label, value], index) =>
              h('div', { key: `tile-${index}`, className: `lg-stat ${modifier}` },
                h('dt', {}, label),
                h('dd', {}, value),
              ),
            ),
          ),
        ),
        h('div', { className: 'lg-body' },
          live,
          h('section', { className: 'lg-card' },
            h('div', { className: 'lg-card-title' }, t('panel.roots'), h('span', { className: 'lg-count' }, formatCount(roots.length))),
            tallies.length === 0 ? h('div', { className: 'lg-empty' }, t('panel.noHistory')) : tallies,
          ),
          h('section', { className: 'lg-card' },
            h('div', { className: 'lg-card-title' }, t('panel.rules'), h('span', { className: 'lg-count' }, formatCount(ruleRows.length))),
            ruleList.length === 0 ? h('div', { className: 'lg-empty' }, t('panel.noRules')) : ruleList,
          ),
          h('section', { className: 'lg-card' },
            h('div', { className: 'lg-card-title' }, t('panel.size')),
            classes.length === 0 ? h('div', { className: 'lg-empty' }, t('panel.noRules')) : h('div', { className: 'lg-sizebar' }, classBar),
            h('div', { className: 'lg-legend' },
              classes.map((item, index) =>
                h('span', { key: `legend-${index}`, className: 'lg-legend-item' },
                  h('span', { className: 'lg-swatch', style: { background: CLASS_COLOR[item.id] ?? SEVERITY_COLOR.info } }),
                  `${item.id} ${formatBytes(item.bytes)}`,
                ),
              ),
            ),
          ),
          h('section', { className: 'lg-card' },
            h('div', { className: 'lg-card-title' }, t('panel.activity'), h('span', { className: 'lg-count' }, '8w')),
            h('div', { className: 'lg-heat' }, heat),
          ),
          h('section', { className: 'lg-card' },
            h('div', { className: 'lg-card-title' }, t('panel.history'), h('span', { className: 'lg-count' }, formatCount(rows.length))),
            recent.length === 0 ? h('div', { className: 'lg-empty' }, t('panel.noHistory')) : recent,
          ),
        ),
      );
    }

    return {
      name: NS,
      inject: ['slots', 'locale'],
      /**
       * Pure helpers and the presentational blocks, exported so the Node test can
       * render them without a browser. Nothing here reads the DOM or the network.
       */
      helpers: {
        interpolate,
        formatBytes,
        formatRate,
        formatElapsed,
        formatCount,
        formatWhen,
        progressTotal,
        shortPath,
        pageFindings,
        makeTranslator,
        panelPollMs: PANEL_POLL_MS,
        panelState,
        resetPanelState,
        installStyles,
        panelCss: PANEL_CSS,
        progressPollMs: PROGRESS_POLL_MS,
        components: { ScanProgress, Dashboard, PanelIcon },
      },
      apply(ctx) {
        clientContext = ctx;
        let t = (key) => key;
        try {
          t = makeTranslator(ctx);
          const locale = ctx.locale;
          if (locale !== undefined && typeof locale.register === 'function') {
            ctx.effect(() => locale.register(NS, 'en', EN), 'layout-governor: en dictionary');
            ctx.effect(() => locale.register(NS, 'zh', ZH), 'layout-governor: zh dictionary');
          }
        } catch {
          // Rendering falls back to the embedded English copy.
        }
        // Two registrations, because the shell splits the two jobs: `main` holds the
        // panel body, `sidebar.panellist` holds the icon that opens it.
        // Back where it belongs: the icon opens a read-only dashboard page. The strip
        // above the composer asked a human to press "scan" for a plugin whose scans are
        // the Agent's job, and the panel exists to be read, not operated.
        try {
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: NS, locale: NS }, Dashboard),
          );
        } catch {
          // A host without a main column still gets the launcher.
        }
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: NS, order: 40, label: () => t('panel.icon'), locale: NS },
            PanelIcon,
          ),
        );
      },
    };
  },
});
