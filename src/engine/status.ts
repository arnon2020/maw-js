import { capture, isAgentCommand } from "../core/transport/ssh";
import { tmux } from "../core/transport/tmux";
import type { FeedEvent } from "../lib/feed";
import type { MawWS } from "../core/types";

interface AgentState {
  hash: string;
  changedAt: number;
  status: string;
  /** Track if agent was previously running (busy/ready) — for crash detection */
  wasRunning: boolean;
  /** Last synthetic event emission — drives the busy heartbeat */
  emittedAt?: number;
}

/** Track agents with recent real feed events (from Claude Code hooks).
 *  StatusDetector skips synthetic events for these — real events are authoritative. */
const realFeedLastSeen = new Map<string, number>();
const REAL_FEED_TTL = 60_000; // 60s — if real feed seen within this, skip synthetic

/** Call this when a real feed event arrives (from POST /api/feed). */
export function markRealFeedEvent(oracleName: string) {
  realFeedLastSeen.set(oracleName, Date.now());
}

export interface CrashedAgent {
  target: string;
  name: string;
  session: string;
}

interface SessionInfo {
  name: string;
  windows: { index: number; name: string; active: boolean }[];
}

/** Strip Claude Code status bar lines before hashing (they change constantly even when idle) */
function stripStatusBar(content: string): string {
  return content.split('\n').map(line => {
    const noAnsi = line.replace(/\x1b\[[0-9;]*m/g, '');
    // Normalize away leading whitespace AND blinking activity glyphs
    // (●✽✻·, braille spinners) — they toggle even while a pane is BLOCKED
    // on a dialog, and the glyph blinks by swapping with SPACES, so
    // indentation must be normalized too or the hash still flaps. Real
    // work keeps ticking timers/output, so change detection still catches
    // it after the glyph is gone.
    return noAnsi.replace(/^\s*[●○◐◑◒◓✶✻✽✢✳∗·˙⋆*⠁-⣿]*\s*/, '');
  }).filter(plain => {
    if (/^[\s─━]+$/.test(plain)) return false;
    if (/📁/.test(plain)) return false;
    if (/📡/.test(plain)) return false;
    if (/⏵/.test(plain)) return false;
    if (/^\s*❯\s*$/.test(plain)) return false;
    if (/current:.*latest:/.test(plain)) return false;
    if (/bypass permissions/.test(plain)) return false;
    if (/auto-accept/.test(plain)) return false;
    if (/^\s*$/.test(plain)) return false;
    return true;
  }).join('\n');
}

/**
 * Hybrid status detection: pane command + screen hash.
 * - Shell running + was previously busy/ready → crashed
 * - Not running claude (and wasn't running before) → idle
 * - Running claude + screen changing → busy
 * - Running claude + stable 15s → ready
 */
export class StatusDetector {
  private state = new Map<string, AgentState>();

  async detect(
    sessions: SessionInfo[],
    clients: Set<MawWS>,
    feedListeners: Set<(event: FeedEvent) => void>,
  ) {
    if (sessions.length === 0) return;

    const agents = sessions.flatMap(s =>
      s.windows.map(w => ({ target: `${s.name}:${w.index}`, name: w.name, session: s.name }))
    );

    const cmds = await tmux.getPaneCommands(agents.map(a => a.target));

    // Capture ALL panes — agent panes need hash-based status too on
    // deployments without Claude Code hooks (this one has none wired; the
    // feed never carries real PreToolUse/Stop, so "real hooks handle their
    // status" never happens). When real hooks DO exist, realFeedLastSeen
    // below suppresses the synthetic events per-oracle.
    const captures = await Promise.allSettled(
      agents.map(async a => ({ target: a.target, content: await capture(a.target, 20) }))
    );
    const contentMap = new Map<string, string>();
    for (const r of captures) {
      if (r.status === "fulfilled") contentMap.set(r.value.target, r.value.content);
    }

    const now = Date.now();
    for (const { target, name, session } of agents) {
      const cmd = (cmds[target] || "").toLowerCase();
      const isAgent = isAgentCommand(cmd);
      const isShell = /^(zsh|bash|sh|fish)$/.test(cmd.trim());

      const content = contentMap.get(target) || "";
      const hash = Bun.hash(stripStatusBar(content)).toString(36);
      const prev = this.state.get(target);

      let status: string;
      if (!isAgent && isShell && prev?.wasRunning) {
        status = "crashed";
      } else if (!isAgent) {
        status = "idle";
      } else if (!prev || hash !== prev.hash) {
        status = "busy";
      } else if (now - prev.changedAt < 15_000) {
        status = "busy";
      } else {
        status = "ready";
      }

      const changedAt = (!prev || hash !== prev.hash) ? now : prev.changedAt;
      const wasRunning = isAgent ? true : (prev?.wasRunning ?? false);
      const entry: AgentState = { hash, changedAt, status, wasRunning, emittedAt: prev?.emittedAt };
      this.state.set(target, entry);

      const transitioned = !!prev && status !== prev.status;
      // Busy heartbeat: clients derive status from feed events, so an agent
      // already busy before a client connects would look idle until its next
      // transition. Re-emitting busy every 30s keeps late joiners correct.
      const heartbeat = status === "busy" && now - (entry.emittedAt || 0) > 30_000;
      if (transitioned || heartbeat) {
        // Skip synthetic events for agents with recent real feed events —
        // real Claude Code hooks are more accurate than screen-hash polling.
        // Still update internal state (for crash detection), just don't emit.
        const oracleName = name.replace(/-oracle$/, "");
        const lastReal = realFeedLastSeen.get(oracleName) || 0;
        const hasRealFeed = now - lastReal < REAL_FEED_TTL;

        if (!hasRealFeed) {
          entry.emittedAt = now;
          const event: FeedEvent = {
            timestamp: new Date().toISOString(),
            oracle: oracleName,
            host: "local",
            event: status === "busy" ? "PreToolUse" : status === "ready" ? "Stop" : status === "crashed" ? "Error" : "SessionEnd",
            project: session,
            sessionId: "",
            message: status === "busy" ? "working" : status === "ready" ? "waiting" : status === "crashed" ? "crashed" : "idle",
            ts: now,
          };
          // feedListeners includes the engine's client-broadcast listener —
          // sending to clients here as well would deliver every event twice.
          for (const fn of feedListeners) fn(event);
        }
      }
    }

    this.pruneState(sessions);
  }

  /** Get status for a target */
  getStatus(target: string): string | null {
    return this.state.get(target)?.status ?? null;
  }

  /** Return agents currently in "crashed" state. */
  getCrashedAgents(sessions: SessionInfo[]): CrashedAgent[] {
    const result: CrashedAgent[] = [];
    for (const s of sessions) {
      for (const w of s.windows) {
        const target = `${s.name}:${w.index}`;
        const state = this.state.get(target);
        if (state?.status === "crashed") {
          result.push({ target, name: w.name, session: s.name });
        }
      }
    }
    return result;
  }

  /** Clear crashed state for a target (after restart). */
  clearCrashed(target: string) {
    const s = this.state.get(target);
    if (s) { s.wasRunning = false; s.status = "idle"; }
  }

  /** Remove entries for targets no longer in active sessions (#145). */
  pruneState(sessions: SessionInfo[]) {
    const activeTargets = new Set<string>();
    const activeOracles = new Set<string>();
    for (const s of sessions) {
      for (const w of s.windows) {
        activeTargets.add(`${s.name}:${w.index}`);
        activeOracles.add(w.name.replace(/-oracle$/, ""));
      }
    }
    for (const key of this.state.keys()) {
      if (!activeTargets.has(key)) this.state.delete(key);
    }
    const now = Date.now();
    for (const [oracle, ts] of realFeedLastSeen) {
      if (!activeOracles.has(oracle) || now - ts > 3_600_000) {
        realFeedLastSeen.delete(oracle);
      }
    }
  }
}
