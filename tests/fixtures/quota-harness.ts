import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const [kind, ...args] = process.argv.slice(2);
const cli = JSON.parse(process.env.FIXTURE_IMPULSE_CLI!) as string[];
const emit = (value: object) => console.log(JSON.stringify(value));
if (args.includes("--help")) { console.log("--permission-prompts <target>"); process.exit(0); }
if (args.includes("--version")) { console.log("2.1.269 (fixture)"); process.exit(0); }
const probe = args.includes("Reply with OK.") || kind === "alternate-probe";
if (probe && process.env.IMPULSE_CONTEXT) throw new Error("Quota probe received the assignment context");
appendFileSync(process.env.FIXTURE_TRACE!, kind + (probe && kind === "claude" ? "-probe" : "") + "\n");

if (kind === "claude") {
  if (!args.includes("stream-json")) throw new Error("Expected Claude stream mode");
  emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", isUsingOverage: false, rateLimitType: "five_hour" } });
  emit({ type: "result", is_error: true, result: "You've hit your 5-hour limit · resets later" });
  if (probe) process.exit(1);
  writeFileSync("rejected", "");
  while (!existsSync("release")) await Bun.sleep(25);
  process.exit(1);
}

if (kind === "alternate-probe") {
  emit({ type: "turn.completed" });
  process.exit(0);
}

if (kind === "alternate" || kind === "codex") writeFileSync(kind + "-profile", process.env.CODEX_HOME ?? "default");
if (kind === "alternate") {
  const launch = JSON.parse(readFileSync(args[0]!, "utf8"));
  if (launch.quota_protocol !== "codex") throw new Error("Quota protocol missing from custom launch");
  if (launch.profile.session === "headless") {
    emit({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } });
    process.exit(1);
  }
  if (!process.stdin.isTTY) throw new Error("The interactive fallback has no terminal");
}

if (kind === "codex" && !args.includes("--json")) throw new Error("Expected Codex stream mode");
const finish = Bun.spawn([...cli, "agent", "finish", "--outcome", "success", "--summary", "Finished by final harness"], { stdout: "ignore", stderr: "inherit" });
process.exit(await finish.exited);
