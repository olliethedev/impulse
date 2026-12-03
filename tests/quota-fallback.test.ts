import { expect, test } from "bun:test";
import { Readable } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspectQuota } from "../src/quota.ts";
import { fixture } from "./helpers.ts";
import { defaultSettings } from "../src/config.ts";
import { assignmentHarness } from "../src/engine.ts";
import { shellQuote } from "../src/platform.ts";

const claudeRejection = { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", isUsingOverage: false, resetsAt: 1800000000 } };
const claudeResult = { type: "result", is_error: true, result: "You've hit your 5-hour limit · resets later" };
const codexFailure = { type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } };
const id = "01234567-89ab-cdef-0123-456789abcdef";
const marker = `"IMPULSE_CHECKPOINT:${id}"`;

test("requires a terminal account-cap signal and distinguishes it from ordinary rate limiting", async () => {
  const inspect = (protocol: "claude-code" | "codex", ...events: object[]) =>
    inspectQuota(Readable.from(events.map(event => JSON.stringify(event) + "\n")), protocol, () => {});
  expect(await inspect("claude-code", claudeRejection, claudeResult)).toEqual({ beforeWork: true, resetAt: 1800000000000 });
  expect(await inspect("claude-code", claudeResult)).toBeUndefined();
  expect(await inspect("claude-code", claudeRejection, { ...claudeResult, is_error: false })).toBeUndefined();
  expect(await inspect("codex", { type: "turn.failed", error: { message: "429 Too Many Requests" } })).toBeUndefined();
  expect(await inspect("codex", { type: "error", message: codexFailure.error.message })).toBeUndefined();
  expect(await inspect("codex", { type: "thread.started" }, codexFailure)).toEqual({ beforeWork: true });
});

test("accepts a checkpoint only as the last completed tool action", async () => {
  const inspect = (protocol: "claude-code" | "codex", ...events: object[]) =>
    inspectQuota(Readable.from(events.map(event => JSON.stringify(event) + "\n")), protocol, () => {});
  const command = "impulse agent checkpoint --summary Done";
  const tool = (id: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
  const reply = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "checkpoint", content: [{type: "text", text: marker}] }] } };
  const start = { type: "item.started", item: { type: "command_execution", id: "checkpoint", command } };
  const complete = { type: "item.completed", item: { ...start.item, exit_code: 0, aggregated_output: marker } };
  expect(await inspect("claude-code", tool("checkpoint"), reply, claudeRejection, claudeResult)).toMatchObject({ beforeWork: false, checkpoint: id });
  expect(await inspect("claude-code", tool("checkpoint"), reply, tool("next"), claudeRejection, claudeResult)).not.toHaveProperty("checkpoint");
  expect(await inspect("codex", start, complete, codexFailure)).toEqual({ beforeWork: false, checkpoint: id });
  expect(await inspect("codex", { ...start, item: { ...start.item, command: "cat file" } }, complete, codexFailure)).toEqual({ beforeWork: false });
  expect(await inspect("codex", start, complete, { ...start, item: { ...start.item, id: "next" } }, codexFailure)).toEqual({ beforeWork: false });
});

test("hands off in order within one durable run and retries the preferred harness after its reset", () => {
  const f = fixture();
  try {
    const settings = defaultSettings();
    settings.harnesses.alternate = { command: ["alternate", "{launch_file}"], headless_command: ["alternate", "{launch_file}"], quota_protocol: "codex" };
    f.engine.applySettings(settings);
    const task = f.engine.register(f.definition("", '[work]\nkind="agent"\ninstructions="Do work"'), { harness: "claude-code", session: "headless", fallback_harnesses: ["alternate", "codex"] });
    const first = f.tick()[0]!, run = f.engine.claim(first, "first", 42, "boot");
    const firstAgent = f.engine.agent(first.id);
    f.engine.next(undefined, f.engine.after("24h"), firstAgent.context);
    const due = f.engine.task(task.id).next;
    const marker = f.engine.checkpoint(firstAgent.context, "Opened pull request 42");
    f.engine.ended(first, "first", 1, null, false, { beforeWork: false, checkpoint: marker.split(":")[1]!, resetAt: f.now() + 60000 });
    expect(f.engine.run(run.id).status).toBe("running");
    expect(() => f.engine.checkpoint(firstAgent.context, "Stale")).toThrow("already ended");
    const second = f.tick()[0]!;
    const secondRun = f.engine.claim(second, "second", 43, "boot");
    const secondAgent = f.engine.agent(second.id);
    expect(secondRun.id).toBe(run.id);
    expect(assignmentHarness(secondRun, secondAgent).harness).toBe("alternate");
    expect(secondAgent.instructions).toContain("Opened pull request 42");
    f.engine.ended(second, "second", 1, null, false, { beforeWork: true });
    const third = f.tick()[0]!;
    f.engine.claim(third, "third", 44, "boot");
    const thirdAgent = f.engine.agent(third.id);
    expect(assignmentHarness(run, thirdAgent).harness).toBe("codex");
    expect(thirdAgent.instructions).toContain("Opened pull request 42");
    f.engine.finish(thirdAgent.context, "succeeded", "Done");
    expect(f.engine.run(run.id).status).toBe("succeeded");
    expect(f.engine.task(task.id).next).toEqual(due);
    expect(f.engine.agents(run.id).map(a => a.status)).toEqual(["failed", "failed", "succeeded"]);
    expect(f.engine.events(run.id).filter(e => e.type === "harness_fallback")).toHaveLength(2);

    const skipped = f.engine.manual(task.id);
    expect(f.tick()).toHaveLength(0);
    const afterSkip = f.tick()[0]!;
    expect(assignmentHarness(skipped, f.engine.agent(afterSkip.id)).harness).toBe("alternate");
    f.engine.claim(afterSkip, "skipped", 45, "boot");
    f.engine.finish(f.engine.agent(afterSkip.id).context, "succeeded", "Done");
    f.advance(61000);
    const nextRun = f.engine.manual(task.id);
    expect(assignmentHarness(nextRun, f.engine.agent(f.tick()[0]!.id)).harness).toBe("claude-code");
  } finally { f.close(); }
});

test("holds the chain when replay safety is unknown and lets cancellation stop a queued handoff", () => {
  const f = fixture();
  try {
    const task = f.engine.register(f.definition("", '[work]\nkind="agent"\ninstructions="Do work"'), { harness: "claude-code", session: "headless", fallback_harnesses: ["codex"] });
    const ticket = f.tick()[0]!, run = f.engine.claim(ticket, "runner", 42, "boot");
    f.engine.checkpoint(f.engine.agent(ticket.id).context, "Old summary");
    f.engine.ended(ticket, "runner", 1, null, false, { beforeWork: false, checkpoint: id });
    expect(f.engine.run(run.id).status).toBe("failed");
    expect(f.engine.agents(run.id)).toHaveLength(1);
    f.engine.manual(task.id);
    const next = f.tick()[0]!, pending = f.engine.claim(next, "runner", 42, "boot");
    f.engine.ended(next, "runner", 1, null, false, { beforeWork: true });
    f.engine.stop(pending.id);
    expect(f.tick()).toHaveLength(0);
    expect(f.engine.run(pending.id).status).toBe("cancelled");
  } finally { f.close(); }
});

test("exhausted harnesses fail the run and preserve an accepted next time", () => {
  const f = fixture();
  try {
    const task = f.engine.register(f.definition("", '[work]\nkind="agent"\ninstructions="Do work"'), { harness: "claude-code", session: "headless", fallback_harnesses: ["codex"] });
    const first = f.tick()[0]!, run = f.engine.claim(first, "runner", 42, "boot");
    f.engine.next(undefined, f.engine.after("24h"), f.engine.agent(first.id).context);
    const next = f.engine.task(task.id).next;
    f.engine.ended(first, "runner", 1, null, false, { beforeWork: true });
    const final = f.tick()[0]!;
    f.engine.claim(final, "runner", 42, "boot");
    f.engine.ended(final, "runner", 1, null, false, { beforeWork: true });
    expect(f.engine.run(run.id).status).toBe("failed");
    expect(f.engine.task(task.id).next).toEqual(next);
    expect(f.tick()).toHaveLength(0);
  } finally { f.close(); }
});

test("adding an unused fallback profile preserves existing tasks and their explicit next times", () => {
  const f = fixture();
  try {
    const settings = defaultSettings();
    settings.harnesses.interactive = { command: ["interactive", "{launch_file}"] };
    f.engine.applySettings(settings);
    const task = f.engine.register(f.definition("", '[work]\nkind="agent"\ninstructions="Do work"'), { harness: "interactive" });
    f.engine.next(task.id, f.engine.after("24h"));
    const before = f.engine.task(task.id);
    settings.harnesses.alternate = { command: ["alternate", "{launch_file}"], headless_command: ["alternate", "{launch_file}"], quota_protocol: "codex" };
    f.engine.applySettings(settings);
    expect(f.engine.task(task.id)).toEqual(before);
  } finally { f.close(); }
});

test.skipIf(process.platform === "win32")("the CLI waits for the capped process to exit, then launches each configured harness", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "impulse-quota-")));
  const bin = join(home, "bin"), cli = [process.execPath, resolve("src/cli.ts")];
  const trace = join(home, "attempts");
  const env = { ...process.env, IMPULSE_HOME: home, IMPULSE_CONTEXT: "", CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"), PATH: `${bin}:${process.env.PATH}`, FIXTURE_IMPULSE_CLI: JSON.stringify(cli), FIXTURE_TRACE: trace };
  const invoke = async (...args: string[]) => {
    const child = Bun.spawn([...cli, ...args, "--json"], { cwd: home, env, stdout: "pipe", stderr: "inherit" });
    const output = await new Response(child.stdout).text();
    return { code: await child.exited, ...JSON.parse(output) };
  };
  const settings = join(home, "settings.toml"), definition = join(home, "task.toml");
  let runId: string | undefined;
  try {
    mkdirSync(bin);
    const harness = (kind: string) => [process.execPath, resolve("tests/fixtures/quota-harness.ts"), kind];
    for (const name of ["claude", "codex"]) writeFileSync(join(bin, name), `#!/bin/sh\nexec ${harness(name).map(shellQuote).join(" ")} "$@"\n`, { mode: 0o700 });
    const command = ["env", "CODEX_HOME=explicit-profile", ...harness("alternate"), "{launch_file}"];
    const terminal = [process.execPath, resolve("tests/fixtures/terminal.ts"), "{launch_file}"];
    writeFileSync(settings, Bun.TOML.stringify({ schema_version: 1, defaults: { terminal: "fixture" }, notifications: { desktop: false }, terminals: { fixture: { command: terminal } }, harnesses: { alternate: { command, headless_command: command, quota_protocol: "codex", quota_probe_command: harness("alternate-probe") } } })!);
    expect((await invoke("config", "apply", settings)).code).toBe(0);
    writeFileSync(definition, 'schema_version=1\nname="quota-test"\ncwd="."\n[work]\nkind="agent"\ninstructions="Check fallback"\n[first_run]\nkind="now"\n');
    const register = (...args: string[]) => invoke("task", "register", definition, "--harness", "claude-code", "--disabled", ...args);
    expect((await register("--session", "headless", "--fallback-harnesses", "codex,codex")).error.code).toBe("INVALID_PROFILE");
    const task = await register("--session", "headless", "--fallback-harnesses", "alternate,codex");
    expect(task.code).toBe(0);
    runId = (await invoke("task", "run", task.data.id)).data.id as string;
    for (let i = 0; i < 200 && !existsSync(join(home, "rejected")); i++) await Bun.sleep(25);
    await Bun.sleep(600);
    expect(readFileSync(join(home, "attempts"), "utf8")).toBe("claude\n");
    expect((await invoke("run", "show", runId)).data.status).toBe("running");
    writeFileSync(join(home, "release"), "");
    let result;
    for (let i = 0; i < 120; i++) {
      result = (await invoke("run", "show", runId)).data;
      if (result.finished_at) break;
      await Bun.sleep(50);
    }
    expect(result.status).toBe("succeeded");
    expect(result.agents.map((agent: { status: string }) => agent.status)).toEqual(["failed", "failed", "succeeded"]);
    expect(readFileSync(join(home, "attempts"), "utf8")).toBe("claude\nalternate\ncodex\n");
    expect(readFileSync(join(home, "alternate-profile"), "utf8")).toBe("explicit-profile");
    expect(readFileSync(join(home, "codex-profile"), "utf8")).toBe("default");
    const cleared = await invoke("task", "update", task.data.id, "--clear-fallback-harnesses");
    expect(cleared.data.profile.fallback_harnesses).toBeUndefined();
    await invoke("task", "update", task.data.id, "--session", "keep-open", "--fallback-harnesses", "alternate,codex");
    writeFileSync(trace, "");
    runId = (await invoke("task", "run", task.data.id)).data.id as string;
    for (let i = 0; i < 120; i++) {
      result = (await invoke("run", "show", runId)).data;
      if (result.finished_at) break;
      await Bun.sleep(50);
    }
    expect(result.status).toBe("succeeded");
    expect(result.agents.map((agent: { status: string }) => agent.status)).toEqual(["failed", "succeeded"]);
    expect(readFileSync(trace, "utf8")).toBe("claude-probe\nalternate-probe\nalternate\n");
  } finally {
    if (runId) await invoke("run", "stop", runId);
    await invoke("daemon", "stop");
    await Bun.sleep(700);
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
