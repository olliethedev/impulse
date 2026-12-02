---
name: impulse
description: Schedule durable local scripts or agent assignments with the Impulse CLI. Use when the user asks to run work later, repeat work on a schedule, change or disable an existing Impulse task, or complete an assignment launched by Impulse.
---

# Impulse

Use `impulse --help` and `impulse doctor --json` to inspect this installation. Respect the user's requested scope and the harness's permissions. A schedule does not grant extra authority.

Before creating work, inspect `impulse task list --json` to avoid duplicates. Keep script definitions next to their scripts. Put project agent definitions in `.impulse/tasks/`; resolve `cwd` relative to the definition. For non-project work, use the `config/tasks` directory shown by `impulse doctor`.

New task folders may trigger workspace trust dialogs. Inspect `impulse config show --json`: an explicitly authorized host setting `[trust] roots = ["/absolute/projects"]` lets built-in Codex and Claude Code launches record exact project trust beneath those roots. This defaults off, preserves existing trust refusals, and does not change tool approval or sandbox settings. Only configure roots the user has authorized; task definitions cannot grant trust. Custom harnesses manage their own trust setup. Removing a root stops future additions; revoke existing trust in the harness configuration explicitly.

Every definition needs explicit first-run timing. Use calendar schedules for a clock time and completion intervals for elapsed time after the entire run, including its agents, succeeds. See [definitions](references/definitions.md) for examples.

Validate and preview a definition before registering it:

```sh
impulse task validate task.toml --json
impulse task preview task.toml --json
impulse task register task.toml --harness claude-code --json
```

`--harness` is required on registration: pass the harness the user wants (`codex`, `claude-code`, `pi`, or a custom harness listed by `impulse config show --json`); when unsure, ask or use the harness you are running in. Registration is idempotent by canonical file path, and re-registering does not change an existing task's harness; use `impulse task update TASK --harness NAME --json`. Editing the file does not apply it: use `impulse task update TASK --json`. Updates replace all upcoming timing and fence old run scheduling callbacks. Read `task show` to inspect applied configuration and drift.

Agent sessions follow the task's session mode (`impulse task show TASK --json`, `profile.session`; absent means `keep-open`). Set it with `--session keep-open|close-on-success|headless` on `task register` or `task update`, or as the host default. In `close-on-success`, the session closes as soon as you report success, so finish everything, including cleanup, before you report. In `headless`, nobody watches the session and permission prompts are denied; report your outcome before your final turn ends, and with Codex run long commands in the foreground.

When explicitly requested, set an agent task's fallback order with `--fallback-harnesses NAME[,NAME...]` on registration or update. Inspect supported custom harnesses in `config show`. Confirmed account-usage rejections can advance the chain after the owned process ends. Interactive fallback on Linux and macOS checks usage before the session starts. For headless mid-task handoff, use `agent checkpoint --summary TEXT` in a standalone tool call once all outstanding work has ended. Include verified external effects and the remaining work. Let the command print its marker unchanged. A later tool action invalidates it for automatic handoff. Inspect attempts with `run show`.

Pi launches use its configured model, skills, extensions and project-trust settings. Approve a project's local files in Pi before scheduling work that needs them. Impulse does not prepare Pi project trust or collect structured Pi observations; inspect its terminal when diagnosis reports unavailable evidence. Pi still reports outcomes with `agent finish`.

Rename with `impulse task rename TASK --name NAME --json`; do not remove and recreate the task. Renaming preserves the ID, history, timing, enabled state and active contexts, and changes only the local registered name. Update callers using the old name, or use its stable task ID. New terminal tabs include the current task name and a short assignment ID; already-open tabs keep their launch titles.

Within a launched script or agent, Impulse supplies a run context. Use `--context PATH` explicitly if a helper or harness does not inherit `IMPULSE_CONTEXT`. Schedule and outcome acknowledgments are durable only after the command succeeds.

```sh
impulse task next --after 24h --json
impulse task disable --json
impulse agent request --instructions "Investigate the failure and finish the pending work" --json
impulse agent finish --outcome success --summary "Describe the verified result" --json
```

Requests wait by default; `--no-wait` still attaches the agent to the same run. The request uses Impulse's configured harness and terminal. Agent requests are general instructions, not an automatic repair policy. When quota prevents completion, save progress and external-effect receipts. If a retry is authorized and its reset time is known, set the next time, then report `failed` with a truthful summary. Otherwise report the block without inventing a retry time.

Report `success` or `failed` with a truthful summary using `agent finish`. Exiting a terminal does not report an outcome. A completed assignment context cannot schedule or request more work. If a child failed and you completed a fallback, `agent handle ID --reason TEXT` preserves the failure while marking it handled. Otherwise its failure prevents whole-run success.

Start failure investigations with `run diagnose RUN --json` (or `--current` inside a run). It reports the runner, harness observations and their age, prior failure, missing evidence, preserved next time, and conditional recovery commands. Use `run show`, `run logs`, and `agent show` for further evidence. A failed turn, idle session, or zero observed tools does not establish that external work ended. Older launches and unsupported harnesses explicitly lack structured observations. Custom wrappers can optionally report progress with `agent observe --file FILE`; this never replaces `agent finish`.

On POSIX, new process-owned launches persist their complete process groups. When a runner disappears, Impulse releases its slot only after those groups have ended; Linux also checks processes carrying the assignment identity. The outcome stays `unconfirmed`, and existing next times remain intact. Legacy/incomplete launches, external lifecycles, Windows runner loss, and unavailable termination evidence remain uncertain. `doctor` separates executing capacity from uncertain assignments and identifies those needing operator verification.

After independently verifying all owned/external work has ended and the runner is absent, `run confirm-ended RUN --reason TEXT` moves uncertain work to ended/unconfirmed status. Then `agent resolve ID --outcome success|failed --reason TEXT` records the verified outcome. To continue the work rather than close it, `run resume RUN` starts a new run that reopens the agent's Claude Code or Codex session; `run diagnose` lists it when the session is known. Both are operator commands outside any run context. Preserve accepted next times and external-effect receipts; do not repeat work merely to clear a warning. Observations alone never trigger automatic retries or change models.

A full nested-agent limit returns exit 5 immediately: schedule future work or return control rather than waiting while holding every slot. There is no automatic execution cutoff.

All commands support `--json`. Errors have `ok:false` and an error code. Waited work can return `ok:true` with exit 10 (failed), 11 (unconfirmed), or 12 (interrupted/cancelled). Inspect the structured status. Use `--request-id KEY` when retrying a mutation after uncertain delivery; keep the input identical.

Task disabling affects future execution. `run stop RUN` cancels current work; `--force` is a separate explicit escalation. Never kill a shared terminal or harness server. Do not claim uncertain work succeeded or automatically repeat external effects.
