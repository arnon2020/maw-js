import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { createTeamsApi } from "../src/api/teams";

function apiWith(options: {
  teams?: unknown[];
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  scanThrows?: boolean;
} = {}) {
  const home = "/home/test";
  const reads: string[] = [];
  const app = new Elysia({ prefix: "/api" }).use(createTeamsApi({
    scanTeams: async () => {
      if (options.scanThrows) throw new Error("scan failed");
      return (options.teams ?? []) as any;
    },
    homedir: () => home,
    join: (...parts: string[]) => parts.join("/"),
    readdirSync: ((path: string) => {
      const entries = options.dirs?.[path];
      if (!entries) throw new Error(`missing dir ${path}`);
      return entries;
    }) as any,
    readFileSync: ((path: string) => {
      reads.push(path);
      const value = options.files?.[path];
      if (value === undefined) throw new Error(`missing file ${path}`);
      return value;
    }) as any,
  }));
  return { app, home, reads };
}

const NOW = Date.UTC(2026, 0, 31, 3, 4, 5); // fixed clock for delete/purge tests
const STAMP = new Date(NOW).toISOString().replace(/[:.]/g, "-");
const DAY = 86_400_000;

function apiWithMut(options: {
  teams?: unknown[];
  existing?: string[]; // paths that existsSync reports as present
} = {}) {
  const home = "/home/test";
  const renames: Array<[string, string]> = [];
  const mkdirs: string[] = [];
  const existing = new Set(options.existing ?? []);
  const app = new Elysia({ prefix: "/api" }).use(createTeamsApi({
    scanTeams: async () => (options.teams ?? []) as any,
    homedir: () => home,
    join: (...parts: string[]) => parts.join("/"),
    existsSync: ((p: string) => existing.has(p)) as any,
    mkdirSync: ((p: string) => { mkdirs.push(p); }) as any,
    renameSync: ((a: string, b: string) => { renames.push([a, b]); }) as any,
    now: () => NOW,
  }));
  return { app, home, renames, mkdirs };
}

async function json(res: Response): Promise<any> {
  return await res.json();
}

describe("teams API default-suite coverage", () => {
  test("default router factory is constructible", () => {
    expect(createTeamsApi()).toBeInstanceOf(Elysia);
  });

  test("lists scanned teams with total", async () => {
    const teams = [{ name: "alpha" }, { name: "beta" }];
    const { app } = apiWith({ teams });

    const res = await app.handle(new Request("http://local/api/teams"));

    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ teams, total: 2 });
  });

  test("loads a team config from the home directory", async () => {
    const { app, reads } = apiWith({
      files: {
        "/home/test/.claude/teams/ops/config.json": JSON.stringify({ name: "ops", members: ["neo"] }),
      },
    });

    const res = await app.handle(new Request("http://local/api/teams/ops"));

    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ name: "ops", members: ["neo"] });
    expect(reads).toEqual(["/home/test/.claude/teams/ops/config.json"]);
  });

  test("missing or malformed team config returns 404", async () => {
    const missing = apiWith();
    let res = await missing.app.handle(new Request("http://local/api/teams/ghost"));
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "team not found" });

    const malformed = apiWith({
      files: { "/home/test/.claude/teams/bad/config.json": "{bad json" },
    });
    res = await malformed.app.handle(new Request("http://local/api/teams/bad"));
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "team not found" });
  });

  test("lists JSON tasks, skips malformed task files, and ignores non-JSON files", async () => {
    const { app, reads } = apiWith({
      dirs: {
        "/home/test/.claude/tasks/ops": ["001.json", "notes.txt", "bad.json", "002.json"],
      },
      files: {
        "/home/test/.claude/tasks/ops/001.json": JSON.stringify({ id: 1, title: "first" }),
        "/home/test/.claude/tasks/ops/bad.json": "not json",
        "/home/test/.claude/tasks/ops/002.json": JSON.stringify({ id: 2, title: "second" }),
      },
    });

    const res = await app.handle(new Request("http://local/api/teams/ops/tasks"));

    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      tasks: [{ id: 1, title: "first" }, { id: 2, title: "second" }],
      total: 2,
    });
    expect(reads).toEqual([
      "/home/test/.claude/tasks/ops/001.json",
      "/home/test/.claude/tasks/ops/bad.json",
      "/home/test/.claude/tasks/ops/002.json",
    ]);
  });

  test("missing tasks directory returns an empty task list", async () => {
    const { app } = apiWith();

    const res = await app.handle(new Request("http://local/api/teams/ghost/tasks"));

    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ tasks: [], total: 0 });
  });
});

describe("teams API delete", () => {
  test("rejects dotfile / path-shaped names", async () => {
    const { app, renames } = apiWithMut();
    const res = await app.handle(new Request("http://local/api/teams/.trash", { method: "DELETE" }));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: "invalid team name" });
    expect(renames).toEqual([]);
  });

  test("refuses to delete an alive team", async () => {
    const { app, renames } = apiWithMut({
      teams: [{ name: "ops", alive: true }],
      existing: ["/home/test/.claude/teams/ops"],
    });
    const res = await app.handle(new Request("http://local/api/teams/ops", { method: "DELETE" }));
    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: "team is alive — stop its sessions before deleting" });
    expect(renames).toEqual([]);
  });

  test("moves a stale team (and its tasks dir) to .trash", async () => {
    const { app, renames, mkdirs } = apiWithMut({
      teams: [{ name: "ops", alive: false }],
      existing: ["/home/test/.claude/teams/ops", "/home/test/.claude/tasks/ops"],
    });
    const res = await app.handle(new Request("http://local/api/teams/ops", { method: "DELETE" }));
    expect(res.status).toBe(200);
    const dest = `/home/test/.claude/teams/.trash/ops-${STAMP}`;
    expect(await json(res)).toEqual({ deleted: "ops", trashedTo: dest });
    expect(mkdirs).toEqual(["/home/test/.claude/teams/.trash"]);
    expect(renames).toEqual([
      ["/home/test/.claude/teams/ops", dest],
      ["/home/test/.claude/tasks/ops", `${dest}-tasks`],
    ]);
  });

  test("404 when the team dir does not exist", async () => {
    const { app, renames } = apiWithMut({ teams: [] });
    const res = await app.handle(new Request("http://local/api/teams/ghost", { method: "DELETE" }));
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "team not found" });
    expect(renames).toEqual([]);
  });
});

describe("teams API purge", () => {
  const TEAMS = [
    { name: "old-stale", alive: false, lastActivity: NOW - 40 * DAY },
    { name: "fresh-stale", alive: false, lastActivity: NOW - 2 * DAY },
    { name: "old-alive", alive: true, lastActivity: NOW - 40 * DAY },
    { name: "created-only", alive: false, createdAt: NOW - 90 * DAY },
  ];
  const EXISTING = [
    "/home/test/.claude/teams/old-stale",
    "/home/test/.claude/teams/fresh-stale",
    "/home/test/.claude/teams/old-alive",
    "/home/test/.claude/teams/created-only",
  ];

  test("rejects a bad olderThanDays", async () => {
    const { app } = apiWithMut();
    const res = await app.handle(new Request("http://local/api/teams/purge?olderThanDays=0", { method: "POST" }));
    expect(res.status).toBe(400);
  });

  test("dry run lists stale-and-old candidates without touching disk", async () => {
    const { app, renames } = apiWithMut({ teams: TEAMS, existing: EXISTING });
    const res = await app.handle(new Request("http://local/api/teams/purge?olderThanDays=30&dryRun=1", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      dryRun: true,
      candidates: ["old-stale", "created-only"],
      total: 2,
    });
    expect(renames).toEqual([]);
  });

  test("purges stale-and-old teams, skipping alive and recent ones", async () => {
    const { app, renames } = apiWithMut({ teams: TEAMS, existing: EXISTING });
    const res = await app.handle(new Request("http://local/api/teams/purge?olderThanDays=30", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ purged: ["old-stale", "created-only"], failed: [], total: 2 });
    expect(renames.map(([from]) => from)).toEqual([
      "/home/test/.claude/teams/old-stale",
      "/home/test/.claude/teams/created-only",
    ]);
  });
});
