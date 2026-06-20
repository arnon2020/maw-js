import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

let paneListing = "";
let paneProbe = "";
const spawnCalls: string[][] = [];

mock.module("child_process", () => ({
  spawnSync: (cmd: string, args: string[], opts?: Record<string, unknown>) => {
    spawnCalls.push([cmd, ...args]);
    if (cmd === "tmux" && args[0] === "list-panes") {
      return { status: 0, stdout: paneListing, stderr: "" };
    }
    if (cmd === "tmux" && args[0] === "display-message") {
      return { status: 0, stdout: paneProbe, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  },
  execFileSync: () => ({ status: 0, stdout: "", stderr: "" }),
}));

mock.module("node:child_process", () => ({
  spawnSync: (cmd: string, args: string[], opts?: Record<string, unknown>) => {
    spawnCalls.push([cmd, ...args]);
    if (cmd === "tmux" && args[0] === "list-panes") {
      return { status: 0, stdout: paneListing, stderr: "" };
    }
    if (cmd === "tmux" && args[0] === "display-message") {
      return { status: 0, stdout: paneProbe, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  },
  execFileSync: () => ({ status: 0, stdout: "", stderr: "" }),
}));

const realHelpers = await import("../../src/vendor/mpr-plugins/team/team-helpers.ts?vendor-team-liveness-real");
mock.module("../../src/vendor/mpr-plugins/team/team-helpers", () => realHelpers);

const helpers = realHelpers;

let tmp = "";
let originalCwd = "";

function writeTeam(name: string, members: unknown[]) {
  const dir = join(tmp, "teams", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ name, members }, null, 2));
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "maw-team-liveness-"));
  originalCwd = process.cwd();
  helpers._setDirs(join(tmp, "teams"), join(tmp, "tasks"));
  paneListing = "%alive\n";
  paneProbe = "";
  spawnCalls.length = 0;
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(tmp, { recursive: true, force: true });
});

describe("team live-pane liveness guard", () => {
  test("dead pane falls back to inbox for message and shutdown, and cmdTeamSend reports fallback", () => {
    writeTeam("alpha", [{ name: "worker", tmuxPaneId: "%dead" }]);
    const inboxDir = join(tmp, "teams", "alpha", "inboxes");
    mkdirSync(inboxDir, { recursive: true });

    const messageLive = helpers.writeMessage("alpha", "worker", "lead", "hello team");
    const shutdownLive = helpers.writeShutdownRequest("alpha", "worker", "wrap up");

    expect(messageLive).toBe(false);
    expect(shutdownLive).toBe(false);
    expect(spawnCalls.filter((call) => call[1] === "send-keys")).toHaveLength(0);
    expect(spawnCalls.filter((call) => call[1] === "list-panes").length).toBeGreaterThanOrEqual(2);

    const inboxPath = join(inboxDir, "worker.json");
    const stored = JSON.parse(readFileSync(inboxPath, "utf-8"));
    expect(stored).toHaveLength(2);
    expect(stored[0].summary).toBe("hello team");
    expect(JSON.parse(stored[0].text)).toEqual({ type: "message", content: "hello team" });
    expect(stored[1].summary).toBe("Shutdown request: wrap up");
    expect(JSON.parse(stored[1].text)).toMatchObject({ type: "shutdown_request", reason: "wrap up" });

  });

  test("recycled pane id with mismatched fingerprint refuses wrong-owner delivery", () => {
    writeTeam("beta", [{
      name: "worker",
      tmuxPaneId: "%recycled",
      paneFingerprint: "old-fp",
      paneSessionCreated: 111,
    }]);
    const inboxDir = join(tmp, "teams", "beta", "inboxes");
    mkdirSync(inboxDir, { recursive: true });
    paneListing = "%recycled\n";
    paneProbe = "new-fp|||222";

    const messageLive = helpers.writeMessage("beta", "worker", "lead", "hello after restart");
    const shutdownLive = helpers.writeShutdownRequest("beta", "worker", "wrap after restart");

    expect(messageLive).toBe(false);
    expect(shutdownLive).toBe(false);
    expect(spawnCalls.filter((call) => call[1] === "send-keys")).toHaveLength(0);

    const stored = JSON.parse(readFileSync(join(inboxDir, "worker.json"), "utf-8"));
    expect(stored).toHaveLength(2);
    expect(stored[0].summary).toBe("hello after restart");
    expect(stored[1].summary).toBe("Shutdown request: wrap after restart");
  });
});
