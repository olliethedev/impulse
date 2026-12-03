import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { assignmentHarness, Engine, type Ticket } from "./engine.ts";
import { Store } from "./store.ts";
import { paths, type Paths } from "./paths.ts";
import { ImpulseError, message } from "./errors.ts";
import { alive, bootId, detach, elapsedClock, groupAlive, privateJson, processGroupsEnded, processStartTicks, selfCommand, stopChild, type ProcessHandle } from "./platform.ts";
import { assignmentInstructions, launchTerminal, substitute, type LaunchDescriptor } from "./adapters.ts";
import { deliverPending, prune, reapBackends } from "./maintenance.ts";
import { windowsCommand } from "./windows.ts";
import { terminalProcess, type TerminalProcess, type ExecutionExit } from "./terminal-process.ts";
import { prepareProjectTrust } from "./project-trust.ts";
import { activeStatuses, type Context, type ExecutionProfile } from "./types.ts";
import { observeCodex } from "./codex-observation.ts";
import { claudeSettings, supportsClaudeObservation } from "./claude-observation.ts";
import { quotaProtocol } from "./config.ts";
import { inspectQuota, type QuotaFailure } from "./quota.ts";

export async function startDaemon(engine: Engine) {
  const current = engine.lease();
  if (current?.enabled && current.until > Date.now() && current.boot_id === bootId() && alive(current.pid)) return current;
  const log = openSync(join(engine.store.paths.state, "daemon.log"), "a", 0o600);
  try { await detach([...selfCommand(), "_daemon", engine.store.paths.state, engine.store.paths.config], process.env, log); }
  finally { closeSync(log); }
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100); const lease = engine.lease();
    if (lease?.enabled && lease.until > Date.now() && lease.boot_id === bootId() && alive(lease.pid)) return lease;
  }
  throw new ImpulseError("DAEMON_UNAVAILABLE", `Scheduler did not start; inspect ${join(engine.store.paths.state, "daemon.log")}`, 6);
}
export function explicitPaths(state: string, config: string): Paths {
  return { state, config, db: join(state, "state.sqlite"), logs: join(state, "logs"), contexts: join(state, "contexts"), launches: join(state, "launches") };
}
export async function daemon(p: Paths) {
  // The shared scheduler can be started from any Codex account. Custom harnesses select their own profile.
  delete process.env.CODEX_HOME;
  const store = new Store(p), engine = new Engine(store, Date.now, elapsedClock), owner = randomUUID(), boot = bootId();
  const lease = engine.acquire(owner, process.pid, boot, alive); if (!lease) { store.close(); return; }
  let exiting = false;
  let delivery: Promise<void> | undefined, lastPrune = 0;
  process.on("SIGTERM", () => { exiting = true; }); process.on("SIGINT", () => { exiting = true; });
  try {
    while (!exiting) {
      engine.reconcile(boot, alive, processGroupsEnded);
      const tickets = engine.tick(owner, lease.generation, boot);
      for (const ticket of tickets) {
        try { await launch(engine, ticket); }
        catch (error) { engine.launchFailed(ticket, message(error)); }
      }
      if (!delivery) delivery = deliverPending(engine).catch(error => console.error(message(error))).finally(() => { delivery = undefined; });
      if (Date.now() - lastPrune > 3600000) { reapBackends(engine); prune(engine, undefined, true); lastPrune = Date.now(); }
      await Bun.sleep(500);
    }
  } catch (error) {
    if (!(error instanceof ImpulseError && error.code === "LEASE_LOST")) throw error;
  } finally { await delivery; store.close(); }
}
export async function supervise(p: Paths) {
  const store = new Store(p), engine = new Engine(store, Date.now, elapsedClock);
  try {
    await startDaemon(engine);
    while (true) {
      await Bun.sleep(3000);
      const lease = engine.lease();
      if (!lease?.enabled) break;
      if (lease.until < Date.now() || !alive(lease.pid)) await startDaemon(engine);
    }
  } finally { store.close(); }
}
async function launch(engine: Engine, ticket: Ticket) {
  const run = engine.run(ticket.run_id), p = engine.store.paths;
  const agent = ticket.kind === "agent" ? engine.agent(ticket.id) : null;
  const context = agent?.context ?? run.context;
  const contextFile = join(p.contexts, `${ticket.id}.json`);
  privateJson(contextFile, { ...context, paths: p });
  const file = join(p.launches, `${ticket.id}.json`);
  const { harness_profile: _primary, fallback_harnesses: _fallbacks, ...shared } = run.profile;
  const profile = { ...shared, ...assignmentHarness(run, agent) };
  const quota = agent?.fallback_index !== undefined && agent.id === run.root_agent ? quotaProtocol(profile) : undefined;
  const descriptor: LaunchDescriptor = { schema_version: 1, ticket, task_name: engine.task(run.task_id).name, paths: p, context_file: contextFile, profile, runner: { command: [...selfCommand(), "_runner", file], cwd: run.definition.cwd }, keep_open: !!agent && profile.session !== "headless", ...(quota ? { quota_protocol: quota } : {}), ...(agent ? { instructions: assignmentInstructions(agent.instructions, contextFile, selfCommand(), !!quota && profile.session === "headless") + sessionNote(profile) } : {}) };
  if (agent) {
    descriptor.instructions_file = join(p.launches, `${ticket.id}.instructions.md`);
    writeFileSync(descriptor.instructions_file, descriptor.instructions!, { mode: 0o600 });
  }
  privateJson(file, descriptor);
  if (agent && run.profile.session !== "headless") await launchTerminal(descriptor, file);
  else await detach(descriptor.runner.command);
}
/** Print-mode launches: no terminal, no bypass flags, so prompts that need an answer are denied. */
async function headlessCommand(engine: Engine, context: Context, descriptor: LaunchDescriptor, file: string, cwd: string, prompt: string, resume?: string): Promise<string[]> {
  const profile = descriptor.profile;
  if (profile.harness_profile) {
    engine.observe(context, { state: "unavailable", note: "Custom headless harness: optional agent observe reports are not yet available; its declared execution lifecycle still applies." });
    return substitute(profile.harness_profile.headless_command!, file);
  }
  if (profile.harness === "pi") {
    engine.observe(context, { state: "unavailable", note: "Pi has no structured observation adapter; inspect the run log. Explicit agent finish reports remain required." });
    return ["pi", "-p", prompt];
  }
  if (profile.harness === "claude-code") {
    const help = Bun.spawnSync(["claude", "--help"], { stdout: "pipe", stderr: "pipe", timeout: 15000 }).stdout.toString();
    const deny = help.includes("--permission-prompts") ? ["--permission-prompts", "none"] : [];
    const stream = descriptor.quota_protocol ? ["--output-format", "stream-json", "--verbose"] : [];
    const version = Bun.spawnSync(["claude", "--version"], { stdout: "pipe", stderr: "pipe", timeout: 15000 });
    if (version.exitCode === 0 && supportsClaudeObservation(version.stdout.toString())) {
      const session = resume ?? randomUUID(), settings = join(descriptor.paths.launches, `${descriptor.ticket.id}.claude-settings.json`);
      privateJson(settings, claudeSettings(selfCommand(), descriptor.context_file, session));
      engine.observe(context, { state: "unavailable", session_id: session, note: "Waiting for Claude observation hooks. User or managed policy can disable hooks." }, "claude-hooks");
      return ["claude", "-p", ...deny, ...stream, "--settings", settings, ...(resume ? ["--resume", session] : ["--session-id", session]), prompt];
    }
    engine.observe(context, { state: "unavailable", note: "This Claude Code version has no verified observation adapter; inspect the run log." }, "claude-hooks");
    return ["claude", "-p", ...deny, ...stream, ...(resume ? ["--resume", resume] : []), prompt];
  }
  engine.observe(context, { state: "unavailable", note: "Headless Codex has no private observation transport; inspect the run log." }, "codex-app-server");
  const stream = descriptor.quota_protocol ? ["--json"] : [];
  return resume ? ["codex", "exec", "resume", resume, prompt] : ["codex", "exec", ...stream, "--cd", cwd, prompt];
}
function quotaProbeCommand(profile: ExecutionProfile): string[] {
  if (profile.harness_profile?.quota_probe_command) return profile.harness_profile.quota_probe_command;
  const prompt = "Reply with OK.";
  if (profile.harness === "claude-code") {
    return ["claude", "-p", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--output-format", "stream-json", "--verbose", prompt];
  }
  return ["codex", "exec", "--json", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check", "--disable", "hooks", "--disable", "plugins", "-c", 'approval_policy="never"', "-c", "mcp_servers={}", prompt];
}
/** Tells the agent how its session ends in a mode other than keep-open. */
function sessionNote(profile: ExecutionProfile): string {
  if (profile.session === "close-on-success") return "\nSession mode close-on-success: this session closes as soon as you report success, unlike the note above. Finish all work, including cleanup, before you report success. A failed report leaves the session open.\n";
  if (profile.session !== "headless") return "";
  return `\nSession mode headless: nobody watches this session and permission prompts are denied. The session ends when your final turn ends, so report your outcome before you end it.\n${profile.harness === "codex" ? "Run long commands in the foreground: background processes end with your turn.\n" : ""}`;
}
function childExit(child: ChildProcess): Promise<{ code: number | null; error: string | null }> {
  return new Promise(resolve => {
    child.once("error", error => resolve({ code: null, error: message(error) }));
    child.once("close", (code, signal) => resolve({ code, error: signal ? `Exited from ${signal}` : null }));
  });
}
export async function runner(file: string) {
  const descriptor = JSON.parse(readFileSync(file, "utf8")) as LaunchDescriptor;
  const store = new Store(descriptor.paths), engine = new Engine(store, Date.now, elapsedClock), nonce = randomUUID(), ticket = descriptor.ticket;
  let log: number | undefined, child: ProcessHandle | undefined, server: ChildProcess | undefined, terminal: TerminalProcess | undefined;
  let external = false, sentGrace = false, sentForce = false, closing = false;
  const mode = descriptor.profile.session ?? "keep-open", headless = ticket.kind === "agent" && mode === "headless";
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let observer: ReturnType<typeof observeCodex> | undefined, codexSocket: string | undefined;
  const controlFile = join(descriptor.paths.launches, `${ticket.id}.control.json`);
  const outcomeFile = join(descriptor.paths.launches, `${ticket.id}.process-outcome.json`);
  const backendFile = join(descriptor.paths.launches, `${ticket.id}.backend.json`);
  const startTicks = processStartTicks(process.pid);
  async function waitForOwnedGroups() {
    const groups = [child?.pid, server?.pid].filter((pid): pid is number => !!pid);
    const context = { run_id: ticket.run_id, start_ticks: startTicks, ...(ticket.kind === "agent" ? { agent_id: ticket.id } : {}) };
    if (!external && process.platform !== "win32" && groups.length) while (!processGroupsEnded(groups, context)) await Bun.sleep(200);
  }
  /** Drop the record only once the backend is gone, so a surviving one stays reapable. */
  function releaseBackend() {
    if (!server?.pid || groupAlive(server.pid)) return;
    rmSync(backendFile, { force: true });
    if (codexSocket) rmSync(codexSocket, { force: true });
  }
  try {
    const run = engine.claim(ticket, nonce, process.pid, bootId());
    heartbeat = setInterval(() => {
      try {
        const state = engine.heartbeat(ticket, nonce);
        if (state.done && observer) { void observer.close(); observer = undefined; }
        if (state.cancel && !state.done && (child || server) && (!sentGrace || (state.force && !sentForce))) {
          if (!external) {
            if (process.platform === "win32") privateJson(controlFile, { force: state.force });
            else { if (server) stopChild(server, state.force, true); if (child) stopChild(child, state.force, true); }
          }
          sentGrace = true; sentForce ||= state.force;
        }
        // The agent reported success, its last action in this mode; end its session so the tab can close.
        if (mode === "close-on-success" && !closing && !external && child && engine.agent(ticket.id).status === "succeeded") {
          closing = true;
          const stop = (force: boolean) => {
            if (process.platform === "win32") privateJson(controlFile, { force });
            else { if (server) stopChild(server, force, true); if (child) stopChild(child, force, true); }
          };
          stop(false);
          setTimeout(() => { try { if (child?.pid && groupAlive(child.pid)) stop(true); } catch { /* Exit handling records what remains. */ } }, 10000).unref();
        }
      } catch (error) { console.error(`Impulse runner: ${message(error)}`); }
    }, 500);
    const context = ticket.kind === "agent" ? engine.agent(ticket.id).context : run.context;
    const env = { ...process.env, IMPULSE_CONTEXT: descriptor.context_file, IMPULSE_TASK_ID: context.task_id, IMPULSE_RUN_ID: context.run_id, ...(context.agent_id ? { IMPULSE_AGENT_ID: context.agent_id } : {}) };
    delete env.IMPULSE_AGENT_ID; if (context.agent_id) env.IMPULSE_AGENT_ID = context.agent_id;
    const script = ticket.kind === "script";
    if (!script && !headless && descriptor.quota_protocol) {
      const probe = quotaProbeCommand(descriptor.profile), cwd = mkdtempSync(join(tmpdir(), "impulse-quota-"));
      try {
        // The probe gets no task prompt, working files, or assignment context.
        const probeEnv: NodeJS.ProcessEnv = { ...env };
        delete probeEnv.IMPULSE_CONTEXT;
        const subprocess = spawn(probe[0]!, probe.slice(1), { cwd, env: probeEnv, detached: true, stdio: ["ignore", "pipe", "ignore"] });
        child = subprocess;
        const exited = childExit(subprocess);
        if (child.pid) engine.trackProcessGroups(ticket, nonce, [child.pid], startTicks);
        const quota = await inspectQuota(subprocess.stdout!, descriptor.quota_protocol, () => {}).catch(() => undefined);
        const result = await exited;
        await waitForOwnedGroups();
        if (quota?.beforeWork && result.code !== null && result.code !== 0 && !result.error) {
          engine.ended(ticket, nonce, result.code, null, false, quota);
          return;
        }
        if (child.pid) engine.quotaProbeEnded(ticket, nonce, child.pid);
        child = undefined;
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    }
    if (!script && !descriptor.profile.harness_profile) {
      const trust = await prepareProjectTrust(descriptor.profile.harness, run.definition.cwd, engine.settings().trust?.roots ?? [], env);
      if (trust) console.log(`Impulse trusted ${trust.projects.join(", ")} in ${trust.file}`);
    }
    const resumes = ticket.kind === "agent" ? engine.agent(ticket.id).resumes : undefined;
    const initialPrompt = resumes
      ? `Impulse resumed this session as a new run because the earlier one ended before you reported an outcome; its context no longer accepts reports. Read the assignment instructions in ${JSON.stringify(descriptor.instructions_file)}, which carry the new context. Check what you already completed, finish the remaining work, and report its explicit outcome using the new CLI context.`
      : `Read the assignment instructions in ${JSON.stringify(descriptor.instructions_file)}. Follow them to complete this Impulse assignment and report its explicit outcome using the supplied CLI context.`;
    let command: string[];
    if (script) {
      if (run.definition.work.kind !== "script") throw new Error("Script ticket has agent definition");
      command = run.definition.work.command; log = openSync(join(descriptor.paths.logs, `${run.id}.log`), "a", 0o600);
    } else if (headless) {
      log = openSync(join(descriptor.paths.logs, `${run.id}.log`), "a", 0o600);
      command = await headlessCommand(engine, context, descriptor, file, run.definition.cwd, initialPrompt, resumes?.session_id);
      external = descriptor.profile.harness_profile?.lifecycle === "external";
    } else if (descriptor.profile.harness_profile) {
      command = substitute(descriptor.profile.harness_profile.command, file);
      external = descriptor.profile.harness_profile.lifecycle === "external";
      engine.observe(context, { state: "unavailable", note: "Custom harness: optional agent observe reports are not yet available; its declared execution lifecycle still applies." });
    } else if (descriptor.profile.harness === "pi") {
      command = ["pi", initialPrompt];
      engine.observe(context, { state: "unavailable", note: "Pi has no structured observation adapter; inspect its terminal and owned work. Explicit agent finish reports remain required." });
    } else if (descriptor.profile.harness === "claude-code") {
      const version = Bun.spawnSync(["claude", "--version"], { stdout: "pipe", stderr: "pipe", timeout: 15000 });
      if (version.exitCode === 0 && supportsClaudeObservation(version.stdout.toString())) {
        const session = resumes?.session_id ?? randomUUID(), settings = join(descriptor.paths.launches, `${ticket.id}.claude-settings.json`);
        privateJson(settings, claudeSettings(selfCommand(), descriptor.context_file, session));
        command = ["claude", "--settings", settings, ...(resumes ? ["--resume", session] : ["--session-id", session]), initialPrompt];
        engine.observe(context, { state: "unavailable", session_id: session, note: "Waiting for Claude observation hooks. User or managed policy can disable hooks." }, "claude-hooks");
      } else {
        command = ["claude", ...(resumes ? ["--resume", resumes.session_id] : []), initialPrompt];
        engine.observe(context, { state: "unavailable", note: "This Claude Code version has no verified observation adapter; inspect its terminal and owned work." }, "claude-hooks");
      }
    }
    else {
      const help = Bun.spawnSync(["codex", "--help"], { stdout: "pipe", stderr: "pipe", timeout: 15000 });
      if (help.exitCode !== 0) throw new Error("Codex is unavailable; run impulse doctor");
      if (process.platform !== "win32" && help.stdout.toString().includes("--remote")) {
        // A private backend keeps cancellation scoped to this assignment, even on shared-daemon Codex versions.
        const socket = join(descriptor.paths.launches, `${randomUUID().slice(0, 8)}.sock`);
        if (Buffer.byteLength(socket) > 100) throw new Error("Impulse state path is too long for a private Codex socket; use a shorter IMPULSE_HOME");
        server = spawn("codex", ["app-server", "--listen", `unix://${socket}`], { cwd: run.definition.cwd, env, detached: true, stdio: ["ignore", "ignore", "inherit"] });
        // A detached backend does not receive the SIGHUP that closes this runner's terminal, and no
        // other state holds its pid; recording it before the socket wait keeps every exit reapable.
        if (server.pid) privateJson(backendFile, { pid: server.pid, runner: process.pid, boot_id: bootId(), socket });
        let serverError: string | undefined;
        server.on("error", error => { serverError = message(error); });
        for (let i = 0; i < 150 && !existsSync(socket) && !serverError && server.exitCode === null; i++) {
          if (engine.heartbeat(ticket, nonce).cancel) throw new Error("Cancelled during backend startup");
          await Bun.sleep(100);
        }
        if (!existsSync(socket)) throw new Error(serverError ?? "Private Codex backend did not start");
        codexSocket = socket;
        command = resumes ? ["codex", "resume", "--remote", `unix://${socket}`, "--cd", run.definition.cwd, resumes.session_id, initialPrompt] : ["codex", "--remote", `unix://${socket}`, "--cd", run.definition.cwd, initialPrompt];
      } else {
        command = resumes ? ["codex", "resume", "--cd", run.definition.cwd, resumes.session_id, initialPrompt] : ["codex", "--cd", run.definition.cwd, initialPrompt];
        external = help.stdout.toString().includes("shared local app-server");
        engine.observe(context, { state: "unavailable", note: "This Codex launch has no private observation transport; its process/external lifecycle still applies." }, "codex-app-server");
      }
    }
    if (engine.heartbeat(ticket, nonce).cancel) throw new Error("Cancelled before execution started");
    const invocation = process.platform === "win32" && !external ? windowsCommand(command, run.definition.cwd, join(descriptor.paths.launches, `${ticket.id}.process.json`), controlFile, outcomeFile) : command;
    let exit: Promise<ExecutionExit>;
    let quotaResult: Promise<QuotaFailure | undefined> | undefined;
    if (!script && !headless && process.platform !== "win32") { terminal = terminalProcess(invocation, run.definition.cwd, env); child = terminal.process; exit = terminal.exited; }
    else {
      const spawned = spawn(invocation[0]!, invocation.slice(1), { cwd: run.definition.cwd, env, detached: process.platform !== "win32", stdio: script || headless ? ["ignore", "pipe", "pipe"] : "inherit", windowsHide: script || headless });
      if (script || headless) {
        if (descriptor.quota_protocol && spawned.stdout) {
          quotaResult = inspectQuota(spawned.stdout, descriptor.quota_protocol, text => writeSync(log!, text + "\n")).catch(() => undefined);
        } else spawned.stdout?.on("data", bytes => writeSync(log!, bytes));
        spawned.stderr?.on("data", bytes => writeSync(log!, bytes));
      }
      child = spawned; exit = childExit(spawned);
    }
    // Record the complete group set only after the final spawn; an interrupted launch stays uncertain.
    if (!external && process.platform !== "win32" && child.pid) engine.trackProcessGroups(ticket, nonce, [child.pid, ...(server?.pid ? [server.pid] : [])], startTicks);
    if (codexSocket) observer = observeCodex(codexSocket, initialPrompt, observation => {
      try { engine.observe(context, observation, "codex-app-server"); }
      catch (error) {
        if (activeStatuses.includes(engine.agent(ticket.id).status)) console.error(`Impulse observer: ${message(error)}`);
      }
    }, resumes?.session_id);
    const result = await exit;
    await observer?.close(); observer = undefined;
    if (server) { try { stopChild(server, false, true); } catch { /* Reconciliation retains uncertainty below if needed. */ } }
    await waitForOwnedGroups();
    if (process.platform === "win32" && !external) {
      try {
        const proof = JSON.parse(readFileSync(outcomeFile, "utf8").replace(/^\uFEFF/, ""));
        if (typeof proof.exit_code === "number" || typeof proof.launch_error === "string") { result.code = proof.exit_code; result.error = proof.launch_error ?? null; }
        else external = true;
      } catch { external = true; }
    }
    engine.ended(ticket, nonce, result.code, result.error, external, await quotaResult);
  } catch (error) {
    console.error(`Impulse runner: ${message(error)}`);
    let uncertain = external && !!child?.pid;
    try {
      if (!external) { if (server) stopChild(server, false, true); if (child && process.platform !== "win32") stopChild(child, false, true); }
      await waitForOwnedGroups();
    } catch { uncertain = true; }
    try { engine.ended(ticket, nonce, null, message(error), uncertain); } catch { /* A duplicate ticket must not mutate its original runner. */ }
  } finally {
    await observer?.close(); terminal?.close(); if (heartbeat) clearInterval(heartbeat); releaseBackend(); if (log !== undefined) closeSync(log); store.close();
  }
  if (descriptor.keep_open && process.stdin.isTTY && !(mode === "close-on-success" && closing)) {
    console.log("\nImpulse assignment ended. This terminal remains open; press Enter to close the runner.");
    await new Promise<void>(resolve => { process.stdin.resume(); process.stdin.once("data", () => { process.stdin.pause(); resolve(); }); });
  }
}
