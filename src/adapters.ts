import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { detach, powershell, powershellQuote, runCommand, shellQuote } from "./platform.ts";
import { ImpulseError } from "./errors.ts";
import type { ExecutionProfile, QuotaProtocol } from "./types.ts";

export interface LaunchDescriptor {
  schema_version: 1;
  ticket: import("./engine.ts").Ticket;
  task_name?: string;
  paths: import("./paths.ts").Paths;
  runner: { command: string[]; cwd: string };
  instructions?: string;
  instructions_file?: string;
  context_file: string;
  profile: ExecutionProfile;
  quota_protocol?: QuotaProtocol;
  keep_open: boolean;
}
export function substitute(command: string[], file: string): string[] { return command.map(arg => arg === "{launch_file}" ? file : arg); }
export function terminalTitle(descriptor: Pick<LaunchDescriptor, "task_name" | "ticket">): string {
  const name = (descriptor.task_name ?? descriptor.ticket.kind).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  const characters = Array.from(name || descriptor.ticket.kind);
  const label = characters.length > 80 ? characters.slice(0, 79).join("") + "…" : characters.join("");
  const shortId = descriptor.ticket.id.replace(/^(agent|run)_/, "").slice(0, 8);
  return `Impulse: ${label} [${shortId}]`;
}
// wt.exe splits unescaped semicolons even within a single argv element.
export function windowsTerminalArgument(value: string): string { return value.replaceAll(";", "\\;"); }
export async function launchTerminal(descriptor: LaunchDescriptor, file: string) {
  const profile = descriptor.profile;
  if (profile.terminal_profile) { await detach(substitute(profile.terminal_profile.command, file)); return; }
  const command = descriptor.runner.command;
  const title = terminalTitle(descriptor);
  const closeAborted = profile.session === "close-on-success" || descriptor.quota_protocol !== undefined;
  switch (profile.terminal) {
    case "konsole":
      if (process.platform !== "linux") throw new ImpulseError("UNSUPPORTED_TERMINAL", "Konsole requires Linux", 6);
      // Konsole's property parser has no escape for its semicolon separator.
      await detach(["konsole", "--separate", ...(closeAborted ? [] : ["--hold"]), "--workdir", descriptor.runner.cwd, "-p", `tabtitle=${title.replaceAll(";", "；")}`, "-e", ...command]); return;
    case "yakuake": {
      if (process.platform !== "linux") throw new ImpulseError("UNSUPPORTED_TERMINAL", "Yakuake requires Linux", 6);
      const qdbus = Bun.which("qdbus6") ?? Bun.which("qdbus") ?? "qdbus6";
      const base = [qdbus, "org.kde.yakuake"];
      let flatpak = false;
      try {
        const pid = runCommand([qdbus, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.GetConnectionUnixProcessID", "org.kde.yakuake"]);
        flatpak = existsSync(`/proc/${pid}/root/.flatpak-info`);
        if (flatpak) {
          const info = readFileSync(`/proc/${pid}/root/.flatpak-info`, "utf8");
          if (!info.includes("org.kde.yakuake")) throw new Error("Unexpected Flatpak owner");
        }
      } catch (error) { throw new ImpulseError("TERMINAL_UNAVAILABLE", `Start Yakuake in your desktop session first: ${String(error)}`, 6); }
      const session = runCommand([...base, "/yakuake/sessions", "org.kde.yakuake.addSession"]);
      const terminals = runCommand([...base, "/yakuake/sessions", "org.kde.yakuake.terminalIdsForSessionId", session]);
      const terminal = terminals.split(",")[0]!.trim();
      if (!/^\d+$/.test(session) || !/^\d+$/.test(terminal)) throw new Error("Yakuake returned an invalid session identity");
      runCommand([...base, "/yakuake/tabs", "org.kde.yakuake.setTabTitle", session, title]);
      const invocation = command.map(shellQuote).join(" ");
      // A Flatpak terminal profile can itself start a host shell. Check where this shell executes.
      const hostCommand = flatpak ? ["sh", "-c", `if test -f /.flatpak-info; then exec flatpak-spawn --host --watch-bus ${invocation}; else exec ${invocation}; fi`] : command;
      // exec replaces the tab's shell, so the tab closes when the runner exits.
      runCommand([...base, "/yakuake/sessions", "org.kde.yakuake.runCommandInTerminal", terminal, (closeAborted ? "exec " : "") + hostCommand.map(shellQuote).join(" ")]); return;
    }
    case "terminal-app": {
      if (process.platform !== "darwin") throw new ImpulseError("UNSUPPORTED_TERMINAL", "Terminal.app requires macOS", 6);
      const shell = (closeAborted ? "exec " : "") + command.map(shellQuote).join(" ");
      // argv is data to AppleScript, never interpolated into AppleScript source.
      runCommand(["osascript", "-e", 'on run argv\ntell application "Terminal"\nset launchedTab to do script (item 1 of argv)\nset custom title of launchedTab to (item 2 of argv)\nend tell\nend run', shell, title]); return;
    }
    case "windows-terminal": {
      if (process.platform !== "win32") throw new ImpulseError("UNSUPPORTED_TERMINAL", "Windows Terminal requires Windows", 6);
      const script = `& ${command.map(powershellQuote).join(" ")}`;
      const args = ["-w", "new", "new-tab", "--title", title, "--suppressApplicationTitle", "--startingDirectory", descriptor.runner.cwd, ...powershell(script)];
      await detach(["wt.exe", ...args.map(windowsTerminalArgument)]); return;
    }
    default: throw new ImpulseError("UNKNOWN_TERMINAL", `Unknown terminal ${profile.terminal}`, 6);
  }
}
export function assignmentInstructions(instructions: string, contextFile: string, executable: string[], fallback = false): string {
  const quota = fallback
    ? "This task has alternate harnesses. When progress can safely be handed off, use agent checkpoint --summary <completed work, verified external effects, and remaining work> in a standalone tool call that prints its marker unchanged. Verify that all external work has ended before saving. New tool actions invalidate the checkpoint for automatic handoff. Report explicit outcomes normally."
    : "If quota prevents completion, save progress and external-effect receipts, schedule an authorized retry with task next when the reset time is known, and report failed with the reason.";
  return `${instructions}\n\nImpulse assignment instructions:\nThis work belongs to a durable local run. Use the harness's native subagents for work within this session, including implementation, investigation and review helpers. If native subagents are unavailable, do the work in this session. Use impulse agent request only when the user explicitly requests a separate Impulse assignment; it opens another terminal session. Use the Impulse CLI for scheduling changes and explicit outcome reporting. The context file is ${JSON.stringify(contextFile)}. Pass --context with this path if your harness does not inherit IMPULSE_CONTEXT.\nCLI argument prefix: ${JSON.stringify(executable)}.\nWhen your assigned work is complete, execute agent finish --outcome success --summary <your summary>, or agent finish --outcome failed --summary <reason>, with this context. Report only work you actually completed. An exit from the terminal is not an outcome. The terminal remains available after the report.\n${quota}\nDo not use the completed assignment context for further work. User and harness permissions still apply.\n`;
}
