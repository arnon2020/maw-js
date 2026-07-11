import { Elysia } from "elysia";
import { promises as fsp } from "fs";
import { join } from "path";
import { homedir } from "os";

/**
 * Per-team cost attribution (#teams-costs).
 *
 * Self-contained on purpose: the fixed /api/costs (async + mtime cache) only
 * exists in the installed tree, so this module copies the safe pattern rather
 * than importing from costs.ts — no sync fs on the request path, per-file
 * mtime+size cache, and it only ever reads project dirs that match a team
 * seat pattern (a handful of files, not the whole ~/.claude/projects).
 *
 * Attribution: Claude Code team seats run in cwds that escape to project dirs
 * containing "maw-<team>-seat-<member>". Teams without seat dirs simply
 * report no cost data.
 */

const COST_PER_MTOK: Record<string, { input: number; output: number }> = {
  opus: { input: 15, output: 75 },
  sonnet: { input: 3, output: 15 },
  haiku: { input: 0.8, output: 4 },
};

function modelTier(model: string): string {
  if (model.includes("opus")) return "opus";
  if (model.includes("sonnet")) return "sonnet";
  if (model.includes("haiku")) return "haiku";
  return "sonnet"; // default
}

interface FileUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  turns: number;
  model: string;
}

export interface TeamCost {
  totalTokens: number;
  outputTokens: number;
  estCost: number;
  sessions: number;
  members: string[];
}

function scanContent(content: string): FileUsage | null {
  const lines = content.split("\n").filter(Boolean);
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheCreateTokens = 0, turns = 0;
  let model = "";
  for (const line of lines) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type !== "assistant" || !obj.message?.usage) continue;
    const u = obj.message.usage;
    inputTokens += u.input_tokens || 0;
    outputTokens += u.output_tokens || 0;
    cacheReadTokens += u.cache_read_input_tokens || 0;
    cacheCreateTokens += u.cache_creation_input_tokens || 0;
    turns++;
    if (obj.message.model && !model) model = obj.message.model;
  }
  if (turns === 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, turns, model };
}

function estCost(u: FileUsage): number {
  const rates = COST_PER_MTOK[modelTier(u.model)] || COST_PER_MTOK.sonnet;
  const totalInput = u.inputTokens + u.cacheReadTokens + u.cacheCreateTokens;
  return (totalInput / 1_000_000) * rates.input + (u.outputTokens / 1_000_000) * rates.output;
}

export interface TeamCostsDeps {
  projectsDir?: string;
  teamsDir?: string;
  readdir?: (p: string) => Promise<string[]>;
  readFile?: (p: string) => Promise<string>;
  stat?: (p: string) => Promise<{ mtimeMs: number; size: number; isDirectory(): boolean }>;
}

export function createTeamCostsApi(deps: TeamCostsDeps = {}) {
  const projectsDir = deps.projectsDir ?? join(homedir(), ".claude/projects");
  const teamsDir = deps.teamsDir ?? join(homedir(), ".claude/teams");
  const readdir = deps.readdir ?? ((p: string) => fsp.readdir(p));
  const readFile = deps.readFile ?? ((p: string) => fsp.readFile(p, "utf-8"));
  const stat = deps.stat ?? ((p: string) => fsp.stat(p));

  // Per-file usage cache keyed by mtime+size — transcripts are append-only,
  // so an unchanged (mtime, size) pair means the parse result is still valid.
  const fileCache = new Map<string, { mtimeMs: number; size: number; usage: FileUsage | null }>();

  async function scanFile(filePath: string): Promise<FileUsage | null> {
    let st: { mtimeMs: number; size: number } | null = null;
    try { st = await stat(filePath); } catch { return null; }
    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.usage;
    let usage: FileUsage | null = null;
    try { usage = scanContent(await readFile(filePath)); } catch { /* unreadable file → no usage */ }
    fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, usage });
    return usage;
  }

  /** Map project dir → { team, member } when it looks like a team seat cwd. */
  function seatOf(dir: string, teams: string[]): { team: string; member: string } | null {
    for (const team of teams) {
      const marker = `maw-${team}-seat-`;
      const idx = dir.indexOf(marker);
      if (idx >= 0) return { team, member: dir.slice(idx + marker.length) || "?" };
    }
    return null;
  }

  async function computeTeamCosts(): Promise<Record<string, TeamCost>> {
    let teams: string[] = [];
    try {
      teams = (await readdir(teamsDir)).filter(t => !t.startsWith("."));
    } catch { return {}; }
    if (teams.length === 0) return {};

    let dirs: string[] = [];
    try { dirs = await readdir(projectsDir); } catch { return {}; }

    const out: Record<string, TeamCost> = {};
    for (const dir of dirs) {
      const seat = seatOf(dir, teams);
      if (!seat) continue; // prefilter: only team-seat dirs are ever read
      let files: string[] = [];
      try {
        files = (await readdir(join(projectsDir, dir))).filter(f => f.endsWith(".jsonl"));
      } catch { continue; }
      const usages = await Promise.all(files.map(f => scanFile(join(projectsDir, dir, f))));
      for (const u of usages) {
        if (!u) continue;
        const c = out[seat.team] ?? (out[seat.team] = { totalTokens: 0, outputTokens: 0, estCost: 0, sessions: 0, members: [] });
        c.totalTokens += u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreateTokens;
        c.outputTokens += u.outputTokens;
        c.estCost += estCost(u);
        c.sessions++;
        if (!c.members.includes(seat.member)) c.members.push(seat.member);
      }
    }
    for (const c of Object.values(out)) c.estCost = Math.round(c.estCost * 100) / 100;
    return out;
  }

  const api = new Elysia();

  // Cost per team, attributed via seat-cwd transcripts. Cheap by construction:
  // only dirs matching a live team seat pattern are read, and files are cached.
  api.get("/teams/costs", async () => {
    const costs = await computeTeamCosts();
    return { costs, teams: Object.keys(costs).length };
  });

  return api;
}

export const teamCostsApi = createTeamCostsApi();
