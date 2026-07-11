import { Elysia } from "elysia";
import { readFileSync, readdirSync, renameSync, mkdirSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { scanTeams } from "../engine/teams";

export interface TeamsApiDeps {
  scanTeams?: typeof scanTeams;
  readFileSync?: typeof readFileSync;
  readdirSync?: typeof readdirSync;
  renameSync?: typeof renameSync;
  mkdirSync?: typeof mkdirSync;
  existsSync?: typeof existsSync;
  join?: typeof join;
  homedir?: typeof homedir;
  now?: () => number;
}

// Team dirs are user/agent-supplied names — allow word chars, dot, dash, "@",
// refuse dotfiles and anything path-shaped (blocks traversal + .trash itself).
const TEAM_NAME_RE = /^[A-Za-z0-9][\w.@-]*$/;

/** Move a team's dir (and its tasks dir) into ~/.claude/teams/.trash/ — recoverable delete. */
export function trashTeam(
  name: string,
  deps: TeamsApiDeps = {},
): { trashedTo: string } | { error: string; status: number } {
  const rename = deps.renameSync ?? renameSync;
  const mkdir = deps.mkdirSync ?? mkdirSync;
  const exists = deps.existsSync ?? existsSync;
  const joinPath = deps.join ?? join;
  const home = deps.homedir ?? homedir;
  const nowFn = deps.now ?? Date.now;

  const teamsDir = joinPath(home(), ".claude/teams");
  const teamDir = joinPath(teamsDir, name);
  if (!exists(teamDir)) return { error: "team not found", status: 404 };
  const trashDir = joinPath(teamsDir, ".trash");
  mkdir(trashDir, { recursive: true });
  const stamp = new Date(nowFn()).toISOString().replace(/[:.]/g, "-");
  const dest = joinPath(trashDir, `${name}-${stamp}`);
  rename(teamDir, dest);
  const tasksDir = joinPath(home(), ".claude/tasks", name);
  if (exists(tasksDir)) {
    try { rename(tasksDir, `${dest}-tasks`); } catch { /* tasks move is best-effort */ }
  }
  return { trashedTo: dest };
}

/**
 * Trash all stale teams whose last activity is older than the threshold.
 * Shared by the POST /teams/purge route and the serve-time TTL janitor.
 */
export async function runTeamsPurge(
  olderThanDays: number,
  opts: { dryRun?: boolean } = {},
  deps: TeamsApiDeps = {},
): Promise<
  | { dryRun: true; candidates: string[]; total: number }
  | { purged: string[]; failed: { name: string; error: string }[]; total: number }
> {
  const scan = deps.scanTeams ?? scanTeams;
  const nowFn = deps.now ?? Date.now;
  const cutoff = nowFn() - olderThanDays * 86_400_000;
  const teams = await scan();
  const candidates = teams.filter(t =>
    t.alive === false
    && TEAM_NAME_RE.test(t.name)
    && ((t as any).lastActivity || (t as any).createdAt || 0) < cutoff
  );
  if (opts.dryRun) {
    return { dryRun: true, candidates: candidates.map(t => t.name), total: candidates.length };
  }
  const purged: string[] = [];
  const failed: { name: string; error: string }[] = [];
  for (const t of candidates) {
    const r = trashTeam(t.name, deps);
    if ("trashedTo" in r) purged.push(t.name);
    else failed.push({ name: t.name, error: r.error });
  }
  return { purged, failed, total: purged.length };
}

export function createTeamsApi(deps: TeamsApiDeps = {}) {
  const scan = deps.scanTeams ?? scanTeams;
  const readFile = deps.readFileSync ?? readFileSync;
  const readDir = deps.readdirSync ?? readdirSync;
  const joinPath = deps.join ?? join;
  const home = deps.homedir ?? homedir;

  const teamsApi = new Elysia();

  teamsApi.get("/teams", async () => {
    const teams = await scan();
    return { teams, total: teams.length };
  });

  teamsApi.get("/teams/:name", ({ params, set }) => {
    const configPath = joinPath(home(), ".claude/teams", params.name, "config.json");
    try { return JSON.parse(readFile(configPath, "utf-8")); }
    catch { set.status = 404; return { error: "team not found" }; }
  });

  teamsApi.get("/teams/:name/tasks", ({ params }) => {
    const tasksDir = joinPath(home(), ".claude/tasks", params.name);
    try {
      const files = readDir(tasksDir).filter(f => f.endsWith(".json"));
      const tasks = files.map(f => {
        try { return JSON.parse(readFile(joinPath(tasksDir, f), "utf-8")); }
        catch { return null; }
      }).filter(Boolean);
      return { tasks, total: tasks.length };
    } catch { return { tasks: [], total: 0 }; }
  });

  // Purge all stale teams older than a threshold. ?olderThanDays=30 (default),
  // ?dryRun=1 to list candidates without touching disk.
  teamsApi.post("/teams/purge", async ({ query, set }) => {
    const days = Number(query.olderThanDays ?? 30);
    if (!Number.isFinite(days) || days < 1) {
      set.status = 400;
      return { error: "olderThanDays must be a number >= 1" };
    }
    const dryRun = query.dryRun === "1" || query.dryRun === "true";
    return await runTeamsPurge(days, { dryRun }, deps);
  });

  // Recoverable delete: refuses alive teams (liveness re-checked against tmux
  // at request time — never trust a cached flag), moves dir to .trash.
  teamsApi.delete("/teams/:name", async ({ params, set }) => {
    const name = params.name;
    if (!TEAM_NAME_RE.test(name)) {
      set.status = 400;
      return { error: "invalid team name" };
    }
    const teams = await scan();
    const team = teams.find(t => t.name === name);
    if (team?.alive) {
      set.status = 409;
      return { error: "team is alive — stop its sessions before deleting" };
    }
    const r = trashTeam(name, deps);
    if ("error" in r) {
      set.status = r.status;
      return { error: r.error };
    }
    return { deleted: name, trashedTo: r.trashedTo };
  });

  return teamsApi;
}

export const teamsApi = createTeamsApi();
