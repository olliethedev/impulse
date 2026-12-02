import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const [kind, ...args] = process.argv.slice(2);
const cli = JSON.parse(process.env.FIXTURE_IMPULSE_CLI!) as string[];
const emit = (value: object) => console.log(JSON.stringify(value));
if (args.includes("--help")) { console.log("--permission-prompts <target>"); process.exit(0); }
if (args.includes("--version")) { console.log("2.1.269 (fixture)"); process.exit(0); }
appendFileSync("attempts", kind + "\n");

if (kind === "claude") {
  if (!args.includes("stream-json")) throw new Error("Expected Claude stream mode");
  emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", isUsingOverage: false, rateLimitType: "five_hour" } });
  emit({ type: "result", is_error: true, result: "You've hit your 5-hour limit · resets later" });
  writeFileSync("rejected", "");
  while (!existsSync("release")) await Bun.sleep(25);
  process.exit(1);
}

if (kind === "alternate") {
  const launch = JSON.parse(readFileSync(args[0]!, "utf8"));
  if (launch.quota_protocol !== "codex") throw new Error("Quota protocol missing from custom launch");
  emit({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } });
  process.exit(1);
}

if (!args.includes("--json")) throw new Error("Expected Codex stream mode");
const finish = Bun.spawn([...cli, "agent", "finish", "--outcome", "success", "--summary", "Finished by final harness"], { stdout: "ignore", stderr: "inherit" });
process.exit(await finish.exited);
