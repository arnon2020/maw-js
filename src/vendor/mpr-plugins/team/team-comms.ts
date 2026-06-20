import { writeFileSync, existsSync, readFileSync, mkdirSync } from "fs";
import { join } from "path";
import { loadTeam, writeMessage, TEAMS_DIR, submitPendingInput, probeLivePaneSettleDelay } from "./team-helpers";
import { loadOracleRegistry } from "./oracle-members";

export type TeamSendMode =
  | { mode: "broadcast"; message: string }
  | { mode: "single"; agent: string; message: string };

export function teamMessageTargets(teamName: string): string[] {
  const registry = loadOracleRegistry(teamName);
  const oracleTargets = registry?.members.map(m => m.oracle).filter(Boolean) ?? [];
  const liveTeam = loadTeam(teamName);
  const liveTargets = liveTeam?.members
    .filter(m => m.agentType !== "team-lead")
    .map(m => m.name) ?? [];
  return [...new Set([...oracleTargets, ...liveTargets])];
}

export function resolveTeamSendMode(args: string[], knownTargets: string[]): TeamSendMode {
  if (args.length === 0) throw new Error("usage: maw team send <team> <message>");
  if (args.length === 1) return { mode: "broadcast", message: args[0]! };

  const first = args[0]!;
  const tail = args.slice(1).join(" ");
  // Preserve the legacy single-agent form when the candidate is a known team
  // member, or when no membership registry exists and the command would have
  // historically fallen back to an async mailbox write.
  if (knownTargets.length === 0 || knownTargets.includes(first)) {
    return { mode: "single", agent: first, message: tail };
  }

  // Otherwise, treat all remaining argv as an unquoted broadcast message:
  // `maw team send myteam hello team` should not require shell quotes.
  return { mode: "broadcast", message: args.join(" ") };
}

// ─── maw team send <team> <agent> <message> ───

export function cmdTeamSend(teamName: string, agent: string, message: string) {
  if (!message) {
    throw new Error("usage: maw team send <team> <agent> <message>");
  }

  // Try CC team inbox first (live team), fallback to vault mailbox
  const team = loadTeam(teamName);
  if (team) {
    const member = team.members.find(m =>
      m.name === agent || m.agentId === agent || m.agentId === `${agent}@${teamName}`
    );
    const codexLike = /(^|[\s/_-])codex([\s/_-]|$)/i.test(member?.engine || member?.model || "");
    const live = writeMessage(teamName, agent, "maw-team-send", message, codexLike ? { stageOnly: true } : undefined);
    if (live && codexLike) {
      const settleMs = probeLivePaneSettleDelay(teamName, agent, message);
      console.log(`  \x1b[90mcodex settle probe:\x1b[0m ${settleMs}ms`);
      submitPendingInput(teamName, agent);
    }
    console.log(
      live
        ? `\x1b[32m✓\x1b[0m message sent to ${agent} in live team '${teamName}'`
        : `\x1b[32m✓\x1b[0m message written to teams/${teamName}/inboxes/${agent}.json (pane dead; live fallback)`,
    );
    return;
  }

  // Fallback: write to teams/<team>/inboxes/ for engine-agnostic async delivery
  const inboxPath = join(TEAMS_DIR, teamName, "inboxes", `${agent}.json`);
  mkdirSync(join(TEAMS_DIR, teamName, "inboxes"), { recursive: true });
  let messages: any[] = [];
  if (existsSync(inboxPath)) {
    try { messages = JSON.parse(readFileSync(inboxPath, "utf-8")); } catch { messages = []; }
  }
  messages.push({
    from: "maw-team-send",
    text: JSON.stringify({ type: "message", content: message }),
    summary: message.slice(0, 80),
    timestamp: new Date().toISOString(),
    read: false,
  });
  writeFileSync(inboxPath, JSON.stringify(messages, null, 2));
  console.log(`\x1b[32m✓\x1b[0m message written to teams/${teamName}/inboxes/${agent}.json (team not live)`);
}


// ─── maw team send <team> <message> (#1616 broadcast mode) ───

export async function cmdTeamBroadcast(teamName: string, message: string) {
  if (!message) {
    throw new Error("usage: maw team send <team> <message>");
  }

  const targets = teamMessageTargets(teamName);
  if (targets.length === 0) {
    throw new Error(`no members in team '${teamName}' — run: maw team oracle-invite <oracle> --team ${teamName}`);
  }

  console.log(`\x1b[36m⚡\x1b[0m broadcast to ${targets.length} member(s) in team '${teamName}':`);
  let delivered = 0;
  let failed = 0;
  const { cmdSend } = await import("maw-js/commands/shared/comm-send");
  const origExit = process.exit;
  try {
    for (const target of targets) {
      let exited = false;
      process.exit = ((code?: number) => {
        exited = true;
        throw new Error(`send exited${code === undefined ? "" : ` with ${code}`}`);
      }) as never;
      try {
        await cmdSend(target, message, false);
        if (exited) failed++;
        else delivered++;
      } catch (e: any) {
        failed++;
        console.error(`  \x1b[31m✗\x1b[0m ${target}: ${e?.message || "failed"}`);
      }
    }
  } finally {
    process.exit = origExit;
  }

  if (failed > 0) {
    throw new Error(`broadcast partial failure: ${delivered} delivered, ${failed} failed`);
  }
  console.log(`\x1b[32m✓\x1b[0m broadcast delivered to ${delivered} member(s)`);
}
