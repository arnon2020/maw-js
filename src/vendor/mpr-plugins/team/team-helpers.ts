import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from "fs";
import { spawnSync } from "child_process";
import { join, dirname } from "path";
import { homedir } from "os";

// Exported for testing — override with _setDirs
export let TEAMS_DIR = join(homedir(), ".claude/teams");
export let TASKS_DIR = join(homedir(), ".claude/tasks");

/** @internal — for tests only */
export function _setDirs(teams: string, tasks: string) {
  TEAMS_DIR = teams;
  TASKS_DIR = tasks;
}

export interface TeamMember {
  name: string;
  role?: string;
  agentId?: string;
  agentType?: string;
  tmuxPaneId?: string;
  paneFingerprint?: string;
  paneSessionCreated?: number;
  color?: string;
  model?: string;
  backendType?: string;
}

export interface TeamConfig {
  name: string;
  description?: string;
  members: TeamMember[];
  createdAt?: number;
  leadSessionId?: string;
  leadClaimedAt?: number;
}

export interface TeamLeadClaim {
  found: boolean;
  claimed: boolean;
  oldLeadSessionId?: string;
  newLeadSessionId?: string;
  teammates: string[];
}

export function loadTeam(name: string): TeamConfig | null {
  const configPath = join(TEAMS_DIR, name, "config.json");
  if (!existsSync(configPath)) return null;
  try { return JSON.parse(readFileSync(configPath, "utf-8")); }
  catch { return null; }
}

function livePaneIds(): Set<string> {
  try {
    const result = spawnSync("tmux", ["list-panes", "-a", "-F", "#{pane_id}"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const stdout = typeof result.stdout === "string" ? result.stdout : "";
    if (result.status !== 0) return new Set();
    return new Set(stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

function isLiveMember(teamName: string, memberName: string): boolean {
  return Boolean(livePaneBindingFor(teamName, memberName));
}

function livePaneBindingFor(teamName: string, memberName: string): string | undefined {
  const member = loadTeam(teamName)?.members.find(m =>
    m.name === memberName || m.agentId === memberName || m.agentId === `${memberName}@${teamName}`
  );
  const livePaneId = member?.tmuxPaneId;
  if (!livePaneId || livePaneId === "in-process" || livePaneId === "" || !livePaneIds().has(livePaneId)) return undefined;
  if (member?.paneFingerprint === undefined && member?.paneSessionCreated === undefined) return livePaneId;

  const probe = spawnSync(
    "tmux",
    ["display-message", "-p", "-t", livePaneId, "#{@maw_pane_fingerprint}|||#{session_created}"],
    { encoding: "utf-8" },
  );
  if (probe.status !== 0) return undefined;
  const [fingerprintRaw = "", sessionCreatedRaw = ""] = String(probe.stdout ?? "").trim().split("|||");
  const sessionCreated = Number.parseInt(sessionCreatedRaw, 10);
  if (member?.paneFingerprint !== undefined && fingerprintRaw !== member.paneFingerprint) return undefined;
  if (member?.paneSessionCreated !== undefined && sessionCreated !== member.paneSessionCreated) return undefined;
  return livePaneId;
}

export function currentLeadSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CLAUDE_SESSION_ID
    || env.CODEX_THREAD_ID
    || env.OMX_SESSION_ID
    || env.ATUIN_SESSION
    || undefined;
}

export function teamTeammateNames(team: TeamConfig): string[] {
  return (team.members || [])
    .filter(m => m.agentType !== "team-lead" && m.role !== "lead" && m.name !== "team-lead")
    .map(m => m.name)
    .filter(Boolean);
}

export function isTeamLeadOrphaned(team: TeamConfig, currentSessionId = currentLeadSessionId()): boolean {
  return Boolean(team.leadSessionId && currentSessionId && team.leadSessionId !== currentSessionId);
}

export function claimOrphanedTeamLead(name: string, currentSessionId = currentLeadSessionId()): TeamLeadClaim {
  const configPath = join(TEAMS_DIR, name, "config.json");
  if (!existsSync(configPath)) return { found: false, claimed: false, teammates: [] };
  const team = loadTeam(name);
  if (!team) return { found: false, claimed: false, teammates: [] };

  const oldLeadSessionId = team.leadSessionId;
  const teammates = teamTeammateNames(team);
  if (!oldLeadSessionId || !currentSessionId || oldLeadSessionId === currentSessionId) {
    return { found: true, claimed: false, oldLeadSessionId, newLeadSessionId: currentSessionId, teammates };
  }

  const updated: TeamConfig = {
    ...team,
    leadSessionId: currentSessionId,
    leadClaimedAt: Date.now(),
  };
  writeFileSync(configPath, JSON.stringify(updated, null, 2));
  return {
    found: true,
    claimed: true,
    oldLeadSessionId,
    newLeadSessionId: currentSessionId,
    teammates,
  };
}

/**
 * Resolve ψ/ directory by walking UP from cwd looking for an oracle root
 * (marked by CLAUDE.md + ψ/). Falls back to cwd/ψ for backward compat when
 * no marker is found. Prevents rogue nested vaults when the CLI is run from
 * a sub-directory (#393 — Bug A).
 */
export function resolvePsi(): string {
  let dir = process.cwd();
  // Walk up looking for an oracle root (CLAUDE.md + ψ/ both present)
  while (true) {
    const psi = join(dir, "ψ");
    if (existsSync(psi) && existsSync(join(dir, "CLAUDE.md"))) return psi;
    const parent = dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  // Fallback: legacy behavior — cwd/ψ, callers mkdir as needed
  return join(process.cwd(), "ψ");
}

/**
 * Write a shutdown_request message to a teammate's inbox file.
 * This is the same protocol Claude Code uses internally via SendMessage.
 */
export function writeShutdownRequest(teamName: string, memberName: string, reason: string): boolean {
  const inboxPath = join(TEAMS_DIR, teamName, "inboxes", `${memberName}.json`);
  mkdirSync(join(TEAMS_DIR, teamName, "inboxes"), { recursive: true });
  let messages: any[] = [];
  if (existsSync(inboxPath)) {
    try { messages = JSON.parse(readFileSync(inboxPath, "utf-8")); } catch { messages = []; }
  }
  const livePaneId = livePaneBindingFor(teamName, memberName);
  if (livePaneId) {
    const requestId = `shutdown-${Date.now()}@${memberName}`;
    spawnSync("tmux", ["send-keys", "-t", livePaneId, "-l", JSON.stringify({ type: "shutdown_request", reason, request_id: requestId })], { stdio: "ignore" });
    spawnSync("tmux", ["send-keys", "-t", livePaneId, "Enter"], { stdio: "ignore" });
    return true;
  }
  const requestId = `shutdown-${Date.now()}@${memberName}`;
  messages.push({
    from: "maw-team-shutdown",
    text: JSON.stringify({ type: "shutdown_request", reason, request_id: requestId }),
    summary: `Shutdown request: ${reason}`,
    timestamp: new Date().toISOString(),
    read: false,
  });
  // lgtm[js/file-system-race] — PRIVATE-PATH: inbox under ~/.maw/teams/<team>/inboxes/, see docs/security/file-system-race-stance.md
  writeFileSync(inboxPath, JSON.stringify(messages, null, 2));
  return isLiveMember(teamName, memberName);
}

export function submitPendingInput(teamName: string, memberName: string): boolean {
  const livePaneId = livePaneBindingFor(teamName, memberName);
  if (livePaneId) {
    spawnSync("tmux", ["send-keys", "-t", livePaneId, "Enter"], { stdio: "ignore" });
    return true;
  }
  return false;
}

export interface LivePaneProbeOptions {
  pollMs?: number;
  timeoutMs?: number;
}

function livePaneCapture(teamName: string, memberName: string): string | undefined {
  const livePaneId = livePaneBindingFor(teamName, memberName);
  if (!livePaneId) return undefined;
  const probe = spawnSync("tmux", ["capture-pane", "-pt", livePaneId, "-S", "-80"], { encoding: "utf-8" });
  if (probe.status !== 0) return undefined;
  return String(probe.stdout ?? "");
}

export function probeLivePaneSettleDelay(teamName: string, memberName: string, expectedText: string, opts: LivePaneProbeOptions = {}): number {
  const pollMs = Math.max(10, opts.pollMs ?? 25);
  const timeoutMs = Math.max(pollMs, opts.timeoutMs ?? 2000);
  const start = Date.now();
  let seen = false;
  let lastSnapshot = "";

  while (Date.now() - start <= timeoutMs) {
    const snapshot = livePaneCapture(teamName, memberName);
    if (!snapshot) return Date.now() - start;
    if (snapshot.includes(expectedText)) {
      if (seen && snapshot === lastSnapshot) return Date.now() - start;
      seen = true;
      lastSnapshot = snapshot;
    } else {
      seen = false;
      lastSnapshot = "";
    }
    spawnSync("bash", ["-lc", `sleep ${pollMs / 1000}`], { stdio: "ignore" });
  }

  return Date.now() - start;
}

/**
 * Write a generic message to a teammate's inbox file.
 * Same protocol as writeShutdownRequest but with type: "message".
 */
export function writeMessage(teamName: string, memberName: string, from: string, text: string, opts: { stageOnly?: boolean } = {}): boolean {
  const livePaneId = livePaneBindingFor(teamName, memberName);
  if (livePaneId) {
    spawnSync("tmux", ["send-keys", "-t", livePaneId, "-l", text], { stdio: "ignore" });
    if (!opts.stageOnly) {
      spawnSync("tmux", ["send-keys", "-t", livePaneId, "Enter"], { stdio: "ignore" });
    }
    return true;
  }
  const inboxPath = join(TEAMS_DIR, teamName, "inboxes", `${memberName}.json`);
  let messages: any[] = [];
  if (existsSync(inboxPath)) {
    try { messages = JSON.parse(readFileSync(inboxPath, "utf-8")); } catch { messages = []; }
  }
  messages.push({
    from,
    text: JSON.stringify({ type: "message", content: text }),
    summary: text.slice(0, 80),
    timestamp: new Date().toISOString(),
    read: false,
  });
  mkdirSync(join(TEAMS_DIR, teamName, "inboxes"), { recursive: true });
  // lgtm[js/file-system-race] — PRIVATE-PATH: inbox under ~/.maw/teams/<team>/inboxes/, see docs/security/file-system-race-stance.md
  writeFileSync(inboxPath, JSON.stringify(messages, null, 2));
  return isLiveMember(teamName, memberName);
}

export function cleanupTeamDir(name: string) {
  const teamDir = join(TEAMS_DIR, name);
  const tasksDir = join(TASKS_DIR, name);
  if (existsSync(teamDir)) { try { rmSync(teamDir, { recursive: true }); } catch {} }
  if (existsSync(tasksDir)) { try { rmSync(tasksDir, { recursive: true }); } catch {} }
}
