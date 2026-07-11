import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { createTeamCostsApi } from "../src/api/team-costs";

const LINE = (inTok: number, outTok: number, model = "claude-opus-4") => JSON.stringify({
  type: "assistant",
  message: { usage: { input_tokens: inTok, output_tokens: outTok, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 }, model },
  timestamp: "2026-07-11T00:00:00Z",
});

function apiWith(opts: {
  teams?: string[];
  dirs?: Record<string, string[]>;
  files?: Record<string, string>;
} = {}) {
  const reads: string[] = [];
  const app = new Elysia({ prefix: "/api" }).use(createTeamCostsApi({
    projectsDir: "/p",
    teamsDir: "/t",
    readdir: async (p: string) => {
      if (p === "/t") return opts.teams ?? [];
      const d = opts.dirs?.[p];
      if (!d) throw new Error(`missing dir ${p}`);
      return d;
    },
    readFile: async (p: string) => {
      reads.push(p);
      const f = opts.files?.[p];
      if (f === undefined) throw new Error(`missing file ${p}`);
      return f;
    },
    stat: async (p: string) => ({ mtimeMs: 1, size: (opts.files?.[p] ?? "").length, isDirectory: () => false }),
  }));
  return { app, reads };
}

async function json(res: Response): Promise<any> { return await res.json(); }

describe("team costs API", () => {
  test("attributes seat-dir transcripts to the team and skips unrelated dirs", async () => {
    const { app, reads } = apiWith({
      teams: ["alpha"],
      dirs: {
        "/p": ["-home-x-maw-alpha-seat-red", "-home-x-ghq-github-com-org-repo"],
        "/p/-home-x-maw-alpha-seat-red": ["s1.jsonl", "notes.txt"],
      },
      files: {
        "/p/-home-x-maw-alpha-seat-red/s1.jsonl": [LINE(100, 50), LINE(0, 0)].join("\n"),
      },
    });

    const res = await app.handle(new Request("http://local/api/teams/costs"));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.teams).toBe(1);
    const c = body.costs.alpha;
    // 2 assistant turns in one file: totals include cache tokens
    expect(c.totalTokens).toBe(100 + 50 + 2 * 1010);
    expect(c.outputTokens).toBe(50);
    expect(c.sessions).toBe(1);
    expect(c.members).toEqual(["red"]);
    expect(c.estCost).toBeCloseTo(0.04, 2); // opus: (2120/1e6)*15 + (50/1e6)*75
    // unrelated project dir never read
    expect(reads).toEqual(["/p/-home-x-maw-alpha-seat-red/s1.jsonl"]);
  });

  test("no teams → empty result, projects dir never listed", async () => {
    const { app } = apiWith({ teams: [] });
    const res = await app.handle(new Request("http://local/api/teams/costs"));
    expect(await json(res)).toEqual({ costs: {}, teams: 0 });
  });

  test("mtime+size cache skips re-reading unchanged files", async () => {
    const { app, reads } = apiWith({
      teams: ["alpha"],
      dirs: {
        "/p": ["-home-x-maw-alpha-seat-red"],
        "/p/-home-x-maw-alpha-seat-red": ["s1.jsonl"],
      },
      files: { "/p/-home-x-maw-alpha-seat-red/s1.jsonl": LINE(10, 5) },
    });
    await app.handle(new Request("http://local/api/teams/costs"));
    await app.handle(new Request("http://local/api/teams/costs"));
    expect(reads.length).toBe(1); // second request served from cache
  });
});
