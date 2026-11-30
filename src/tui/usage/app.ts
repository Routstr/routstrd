import { loadConfig } from "../../utils/daemon-client.ts";
import { annotateRecent, recentEstimateIndex } from "./recent-estimates.ts";
import { sessionsWorkerPath } from "./sessions-worker-path.ts";
import { createSessionsView, renderSessions, sessionsKey, filteredSessions } from "./sessions-view.ts";
import type { SessionsResult } from "./sessions-data.ts";
import { truncateAnsi } from "./terminal.ts";
import { getVisibleTabs } from "./constants.ts";
import type { Tab } from "./types.ts";
import { buildClientNaming, emptyClientNaming, fetchBalance, fetchClients, fetchMonthlyQuota, fetchNpubs, fetchPaymentStats, fetchStatus, fetchUsageSummary, hasAnyNpubs, isDaemonRunning, type BalanceInfo, type ClientInfo, type ClientNaming, type MonthlyQuota, type NpubEntry, type StatusInfo } from "./data.ts";
import {
  applyScrollToContent,
  clearPendingMotion,
  consumeMotionPrefix,
  exitSearchMode,
  isSearching,
  nextSearchResult,
  pageDown,
  pageUp,
  performSearch,
  prevSearchResult,
  scrollDown,
  scrollToBottom,
  scrollToTop,
  scrollUp,
  startSearch,
  vimState,
} from "./state.ts";
import {
  enterAlternateScreen,
  eraseDown,
  getHeight,
  getWidth,
  hideCursor,
  leaveAlternateScreen,
  moveCursor,
  showCursor,
} from "./terminal.ts";
import { COLORS } from "./constants.ts";
import { renderHeader, renderSearchBar, renderSeparator, renderTabContent, renderTabs, renderWindowBar } from "./render.ts";
import type { TabId, UpdateInfo, UsageStats } from "./types.ts";
import { createUpdatePoller } from "./update-poller.ts";
import { createWindowSelection } from "./window-selection.ts";

export async function runUsageTui(): Promise<void> {
  const running = await isDaemonRunning();
  if (!running) {
    console.log(`${COLORS.red}Error: routstrd daemon is not running.${COLORS.reset}`);
    console.log(`Run ${COLORS.green}routstrd start${COLORS.reset} first.`);
    process.exit(1);
  }

  const stdin = process.stdin;
  const stdout = process.stdout;
  const isInteractive = Boolean(stdout.isTTY && stdin.isTTY);

  const sessionsView = createSessionsView();
  let sessionsWorker: Worker | undefined;
  let sessionsLastLoad = 0;
  let recentEstimates = new Map<string, number>();
  let estimatesLocal = false;
  let sessionsReloadQueued = false;
  function loadSessions(force = false) {
    if (sessionsView.loading) { if (force) sessionsReloadQueued = true; return; }
    if (!force && Date.now() - sessionsLastLoad < 10000) return;
    sessionsView.loading = true;
    try {
      if (!sessionsWorker) {
        sessionsWorker = new Worker(sessionsWorkerPath());
        sessionsWorker.onmessage = (event: MessageEvent<SessionsResult>) => {
          const selectedPath = filteredSessions(sessionsView)[sessionsView.selected]?.path;
          sessionsView.result = event.data;
          recentEstimates = recentEstimateIndex(event.data.sessions.slice(0, 20));
          const selected = filteredSessions(sessionsView).findIndex(s => s.path === selectedPath);
          sessionsView.selected = Math.max(0, selected);
          sessionsView.loading = false;
          sessionsLastLoad = Date.now();
          if (sessionsReloadQueued) { sessionsReloadQueued = false; loadSessions(true); }
          render();
        };
        sessionsWorker.onerror = () => {
          sessionsView.loading = false;
          recentEstimates.clear();
          sessionsView.result = { sessions: [], more: false, error: "Session worker failed; press R to retry" };
          sessionsWorker?.terminate(); sessionsWorker = undefined; render();
        };
      }
      sessionsWorker.postMessage(sessionsView.limit);
    } catch (error) {
      sessionsView.loading = false;
      sessionsView.result = { sessions: [], more: false, error: String(error) };
    }
  }
  let currentTab: TabId = "overview";
  let stats: UsageStats | null = null;
  let balance: BalanceInfo | null = null;
  let status: StatusInfo | null = null;
  let clients: ClientInfo[] = [];
  let npubs: NpubEntry[] = [];
  let naming: ClientNaming = emptyClientNaming();
  // Monthly cap for the signed-in npub; only the Overview tab renders it.
  let quota: MonthlyQuota | null = null;
  let visibleTabs: Tab[] = getVisibleTabs(false);
  let refreshInterval: ReturnType<typeof setInterval> | null = null;
  let autoRefresh = true;
  let cleanedUp = false;
  let fetching = false;

  // Selected time window and a per-window cache so switching is instant and
  // the 2s auto-refresh only recomputes the active window.
  const windowSelection = createWindowSelection();
  let fetchQueued = false;

  const UPDATE_CHECK_DELAY_MS = 3000;
  let updateInfo: UpdateInfo | null = null;
  const maybeCheckForUpdates = createUpdatePoller({
    publish: (info) => {
      updateInfo = info;
      render();
    },
  });

  if (isInteractive) {
    stdout.write(enterAlternateScreen() + hideCursor());
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf-8");
  }

  function cleanup(exitCode = 0) {
    if (cleanedUp) return;
    cleanedUp = true;
    if (refreshInterval) clearInterval(refreshInterval);
    sessionsWorker?.terminate();

    if (isInteractive) {
      stdin.setRawMode?.(false);
      stdin.pause();
      stdout.write(showCursor() + leaveAlternateScreen());
    } else {
      stdout.write(showCursor());
    }

    process.exit(exitCode);
  }

  process.on("SIGINT", () => cleanup(0));
  process.on("SIGTERM", () => cleanup(0));

  /**
   * Background fetch — async, never blocks rendering. Updates the state
   * variables only on success, then triggers a repaint. Overlapping calls
   * are skipped via the `fetching` guard so we don't race stale results.
   */
  async function fetchData(): Promise<void> {
    if (fetching) {
      // A fetch is already in flight; run once more afterwards so a window
      // switch (or refresh) that arrives mid-flight is never dropped.
      fetchQueued = true;
      return;
    }
    fetching = true;
    try {
      try { const config = await loadConfig(); estimatesLocal = !config.daemonUrl && !config.authUrl; }
      catch { estimatesLocal = false; }
      // Independent of visiting Sessions; parsing stays in the bounded worker.
      if (estimatesLocal || currentTab === "sessions") loadSessions();
      const requestedWindow = windowSelection.currentWindow;
      const running = await isDaemonRunning();
      if (!running) {
        stats = null;
        // No daemon reachable means no trustworthy cap either.
        quota = null;
      } else {
        // The monthly cap belongs to the signed-in npub and is a calendar-month
        // figure, so it is only fetched while its only consumer (Overview) is
        // active. Any other tab clears it: a stale cap must never outlive an
        // identity or config change.
        const wantsQuota = currentTab === "overview";
        // Fire all fetches concurrently — cuts the blocked window significantly.
        const [newStats, newBalance, newStatus, newClients, newQuota, newPayments] = await Promise.all([
          fetchUsageSummary(requestedWindow),
          fetchBalance(),
          fetchStatus(),
          fetchClients(),
          wantsQuota ? fetchMonthlyQuota() : Promise.resolve(null),
          fetchPaymentStats(requestedWindow),
        ]);
        if (newStats) {
          const accepted = windowSelection.accept(requestedWindow, { ...newStats, payments: newPayments });
          if (accepted) stats = accepted;
        }
        if (newBalance) balance = newBalance;
        if (newStatus) status = newStatus;
        if (newClients && newClients.length > 0) clients = newClients;
        quota = newQuota;

        const npubsVisible = hasAnyNpubs(clients);
        visibleTabs = getVisibleTabs(npubsVisible);
        if (currentTab === "npubs" && !npubsVisible) {
          currentTab = "clients";
          vimState.scrollPos = 0;
        }

        // Names/roles live on the auth proxy, not the usage summary. Only
        // fetch them when the Npubs tab is actually reachable, and keep the
        // last good list if the endpoint is temporarily unreachable.
        if (npubsVisible) {
          const newNpubs = await fetchNpubs();
          if (newNpubs.length > 0) npubs = newNpubs;
        }

        // Owner info (for "Name (client-id)" labels in the Recent tab) comes
        // from /clients + /npubs; both are empty in local mode.
        naming = buildClientNaming(clients, npubs);
      }
      render();
    } finally {
      fetching = false;
      if (fetchQueued) {
        fetchQueued = false;
        void fetchData();
      }
    }
  }

  /**
   * Synchronous paint — never awaits I/O. Reads the current state variables
   * and writes to stdout. Safe to call from key handlers without blocking.
   */
  function render(): void {
    const width = getWidth();
    const height = getHeight();

    if (!stats && currentTab !== "sessions") {
      stdout.write(
        moveCursor(1, 1) +
        eraseDown() +
        `${COLORS.red}Error: Could not fetch usage data.${COLORS.reset}\n` +
        `Make sure routstrd is running.\n` +
        `\nPress Q to quit.`
      );
      return;
    }

    const windowHelp = windowSelection.supportsWindows ? "[W] window" : windowSelection.notice;
    const footer = currentTab === "sessions" ? `${COLORS.dim}Q quit · R refresh · ←→ tabs · Enter details · Esc back · / filter · M more${COLORS.reset}` : `${COLORS.dim}Press [Q] to quit, [R] to refresh, ${windowHelp}, [A] to toggle auto-refresh${autoRefresh ? " (on)" : " (off)"}  scroll:${vimState.scrollPos}${COLORS.reset}${vimState.mode === "normal" ? `  ${COLORS.yellow}vim: hjkl/arrows, / search, g top, gg bottom${COLORS.reset}` : ""}`;
    let chrome = renderHeader(currentTab, width, visibleTabs, updateInfo ?? undefined) + renderTabs(currentTab, visibleTabs) + renderWindowBar(windowSelection.currentWindow, currentTab) + renderSeparator(width) + renderSearchBar();
    if (currentTab === "sessions") chrome = chrome.split("\n").map(line => truncateAnsi(line, width)).join("\n");
    const chromeLines = chrome.split("\n").length - 1;
    const footerSeparator = renderSeparator(width);
    const footerLines = footerSeparator.split("\n").length - 1;
    const contentViewportHeight = Math.max(1, height - chromeLines - footerLines - 1);

    const content = currentTab === "sessions" ? renderSessions(sessionsView, width, contentViewportHeight, naming).map(line => truncateAnsi(line, width)).join("\n") : renderTabContent(currentTab, stats ? { ...stats, entries: annotateRecent(stats.entries, recentEstimates, estimatesLocal && !sessionsView.loading) as typeof stats.entries } : stats!, balance, status, width, naming, windowSelection.currentWindow, contentViewportHeight, quota);
    const visibleContent = currentTab === "sessions" && !sessionsView.detail
      ? content.split("\n").slice(0, contentViewportHeight).join("\n")
      : applyScrollToContent(content, contentViewportHeight);
    const visibleLines = visibleContent === "" ? 0 : visibleContent.split("\n").length;
    // Pin the footer to the bottom even when a tab's content is short.
    const padLines = Math.max(0, contentViewportHeight - visibleLines);
    const footerBlock = (visibleContent ? "\n" : "") + "\n".repeat(padLines) + footerSeparator + (currentTab === "sessions" ? truncateAnsi(footer, width) : footer);

    stdout.write(moveCursor(1, 1) + eraseDown() + chrome + visibleContent + footerBlock);
  }

  const handleKey = (key: string) => {
    // Any key that is not `g` cancels a half-typed `gg`, so a prefix cannot
    // linger and complete against an unrelated later press. This runs before
    // the Sessions handler so keys the Sessions tab consumes also cancel a
    // pending prefix, rather than letting `g`, <sessions key>, `g` still read
    // as `gg`.
    if (key !== "g") clearPendingMotion();
    if (currentTab === "sessions" && key !== "\x03") {
      if (sessionsKey(sessionsView, key)) { vimState.scrollPos = sessionsView.detail ? vimState.scrollPos : 0; render(); return; }
      if (key === "m" || key === "M") { sessionsView.limit = Math.min(200, sessionsView.limit + 20); loadSessions(true); render(); return; }
    }
    // Sessions owns its filter; request search must never capture its keys.
    if (currentTab === "sessions" && (key === "/" || key === "?")) return;
    if (isSearching()) {
      if (key === "\x1b" || key === "\x1b[3~") {
        exitSearchMode();
        render();
        return;
      }
      if (key === "\r" || key === "\n") {
        if (stats?.entries) performSearch(vimState.searchQuery, stats.entries);
        exitSearchMode();
        render();
        return;
      }
      if (key === "\x7f" || key === "\x08") {
        vimState.searchQuery = vimState.searchQuery.slice(0, -1);
        if (stats?.entries) performSearch(vimState.searchQuery, stats.entries);
        render();
        return;
      }
      if (key === "\x03") {
        exitSearchMode();
        render();
        return;
      }
      if (key.length === 1 && key.charCodeAt(0) >= 32 && key.charCodeAt(0) < 127) {
        vimState.searchQuery += key;
        if (stats?.entries) performSearch(vimState.searchQuery, stats.entries);
        render();
      }
      return;
    }

    if (key === "q" || key === "Q" || key === "\u0003") return cleanup(0);
    if (key === "r" || key === "R") {
      if (estimatesLocal || currentTab === "sessions") loadSessions(true);
      void fetchData();
      return;
    }
    if (key === "a" || key === "A") {
      autoRefresh = !autoRefresh;
      render();
      return;
    }

    if (key === "w" || key === "W") {
      // Legacy daemons have no filtered summaries. Keep the all-time selector
      // and upgrade notice rather than repainting all-time data as filtered.
      if (!windowSelection.supportsWindows) {
        render();
        return;
      }
      const cached = windowSelection.cycle(key === "W" ? -1 : 1);
      if (cached) stats = cached;
      vimState.scrollPos = 0;
      render();
      void fetchData();
      return;
    }

    if (key === "j" || key === "\x1b[B" || key === "\x1bOB") {
      scrollDown();
      render();
      return;
    }
    if (key === "k" || key === "\x1b[A" || key === "\x1bOA") {
      scrollUp();
      render();
      return;
    }
    if (key === "l" || key === "\x1b[C" || key === "\x1bOC") {
      const currentIdx = visibleTabs.findIndex((t) => t.id === currentTab);
      currentTab = visibleTabs[(currentIdx + 1) % visibleTabs.length]!.id;
      vimState.scrollPos = 0;
      if (currentTab === "sessions") loadSessions();
      render();
      return;
    }
    if (key === "h" || key === "\x1b[D" || key === "\x1bOD") {
      const currentIdx = visibleTabs.findIndex((t) => t.id === currentTab);
      currentTab = visibleTabs[(currentIdx - 1 + visibleTabs.length) % visibleTabs.length]!.id;
      if (currentTab === "sessions") loadSessions();
      vimState.scrollPos = 0;
      render();
      return;
    }

    if (currentTab === "sessions") loadSessions();

    if (key === "g") {
      if (consumeMotionPrefix("g")) {
        scrollToBottom();
        render();
        return;
      }
      scrollToTop();
      render();
      return;
    }

    if (key === "\x02") { pageUp(); render(); return; }
    if (key === "\x06") { pageDown(); render(); return; }
    if (key === "\x15") { scrollUp(10); render(); return; }
    if (key === "\x04") { scrollDown(10); render(); return; }
    if (key === "\x1b[H" || key === "\x1b[1~" || key === "\x1bOH") { scrollToTop(); render(); return; }
    if (key === "\x1b[F" || key === "\x1b[4~" || key === "\x1bOF") { scrollToBottom(); render(); return; }
    if (key === "/") { startSearch(false); render(); return; }
    if (key === "?") { startSearch(true); render(); return; }
    if (key === "n") {
      if (vimState.searchReverse) prevSearchResult(stats?.entries.length || 0);
      else nextSearchResult(stats?.entries.length || 0);
      render();
      return;
    }
    if (key === "N") {
      if (vimState.searchReverse) nextSearchResult(stats?.entries.length || 0);
      else prevSearchResult(stats?.entries.length || 0);
      render();
      return;
    }
    if (key === "\x1b") { scrollToTop(); render(); return; }

    const tab = visibleTabs.find((t) => t.key === key);
    if (tab) {
      currentTab = tab.id;
      if (currentTab === "sessions") loadSessions();
      vimState.scrollPos = 0;
      render();
    }
  };

  if (isInteractive) stdin.on("data", handleKey);

  await fetchData();

  // Kick off the first update check after a short delay so the initial
  // data fetch isn't blocked by a network round-trip to npm.
  setTimeout(() => void maybeCheckForUpdates(), UPDATE_CHECK_DELAY_MS);

  refreshInterval = setInterval(() => {
    if (autoRefresh) {
      void fetchData();
    }
    void maybeCheckForUpdates();
  }, 2000);
}
