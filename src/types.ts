export type FirstRun = { kind: "now" } | { kind: "at"; at: string } | { kind: "after"; delay: string } | { kind: "schedule" };
export type Schedule = { kind: "calendar"; cron: string; timezone: string } | { kind: "completion"; after: string };
export type Work = { kind: "script"; command: string[] } | { kind: "agent"; instructions: string };
export interface Definition {
  schema_version: 1;
  name: string;
  cwd: string;
  work: Work;
  first_run: FirstRun;
  schedule?: Schedule;
  policy: { catch_up: "once" | "skip"; overlap: "skip" | "queue_one"; hold_after_interruption: boolean;
    interruption_retry: { enabled: boolean; max_attempts: number; delay: string } };
  notifications: { on_success: boolean; on_failure: boolean; on_interruption: boolean };
  retention: { history?: string; logs?: string };
}
/** How an agent's session is shown: a tab left open, a tab closed after success, or no tab. */
export type SessionMode = "keep-open" | "close-on-success" | "headless";
export const sessionModes: readonly SessionMode[] = ["keep-open", "close-on-success", "headless"];
export type QuotaProtocol = "claude-code" | "codex";
export interface Profile { command: string[]; lifecycle?: "process" | "external"; headless_command?: string[]; quota_protocol?: QuotaProtocol; quota_probe_command?: string[] }
export interface Settings {
  schema_version: 1;
  defaults: { harness: string; terminal: string; session?: SessionMode };
  limits: { agents: number };
  retention: { history: string; logs: string };
  notifications: { desktop: boolean; command?: string[] };
  harnesses: Record<string, Profile>;
  terminals: Record<string, Profile>;
  trust?: { roots: string[] };
}
/** session is omitted for keep-open, so profiles from before session modes stay equal. */
export interface HarnessProfile { harness: string; harness_profile?: Profile }
export interface ExecutionProfile extends HarnessProfile { terminal: string; session?: Exclude<SessionMode, "keep-open">; terminal_profile?: Profile; fallback_harnesses?: HarnessProfile[] }
export interface TaskOverrides { harness?: string; terminal?: string; session?: SessionMode; fallback_harnesses?: string[] }
export type Outcome = "succeeded" | "failed" | "unconfirmed" | "interrupted" | "cancelled";
export type Status = "queued" | "launching" | "running" | "stopping" | "uncertain" | Outcome;
export const activeStatuses: Status[] = ["queued", "launching", "running", "stopping", "uncertain"];
export interface ClockSample { boot_id: string; at: number }
export interface Due { at: number; source: "first" | "calendar" | "completion" | "explicit" | "retry"; nominal?: string; elapsed?: ClockSample }
export interface Task {
  id: string; name: string; source: string; source_hash: string; definition: Definition;
  revision: number; registered_at: number; enabled: boolean; removed: boolean;
  overrides: TaskOverrides; profile: ExecutionProfile;
  next: Due | null; last_run: string | null; hold: boolean; zone: string;
  last_calendar_nominal: string | null;
  registered_clock?: ClockSample;
}
export interface Context { run_id: string; task_id: string; revision: number; agent_id?: string; token: string }
/** Harness progress is evidence, not an assignment outcome or proof that external work ended. */
export interface Observation {
  state: "active" | "idle" | "failed" | "unavailable";
  session_id?: string;
  turn_id?: string;
  active_tools?: number;
  error?: { code: string; message: string };
  note?: string;
}
export interface HarnessObservation extends Observation {
  source: "codex-app-server" | "claude-hooks" | "wrapper";
  at: number;
}
export interface Execution {
  status: Status; ticket: string; runner_nonce: string | null; pid: number | null;
  boot_id: string | null; heartbeat: number | null; launch_at: number | null;
  exit_code: number | null; ended_at: number | null; error: string | null;
  process_groups?: number[];
  process_start_ticks?: number;
  observation?: HarnessObservation;
  last_harness_failure?: HarnessObservation;
}
export interface Run {
  id: string; task_id: string; revision: number; definition: Definition; profile: ExecutionProfile;
  status: Status; created_at: number; finished_at: number | null; trigger: string;
  script: Execution | null; context: Context; cancel: boolean; force: boolean;
  root_agent: string | null; retry_attempt: number; next_mutation: boolean;
  finished_clock?: ClockSample;
}
export interface Agent extends Execution {
  id: string; run_id: string; parent_id: string | null; instructions: string; created_at: number;
  context: Context; summary: string | null; handled: { reason: string; at: number } | null;
  outcome: "succeeded" | "failed" | null;
  fallback_index?: number;
  superseded_by?: string;
  checkpoint?: { id: string; summary: string };
  /** The ended assignment whose harness session this agent continues. */
  resumes?: { run_id: string; agent_id: string; session_id: string };
}
export interface Event { id: string; run_id: string | null; task_id: string; type: string; at: number; detail: unknown }
export interface Notification { id: string; run_id: string; task_id: string; task_name: string; outcome: Outcome;
  summary: string; at: number; status: "pending" | "delivering" | "delivered" | "failed"; error: string | null;
  delivery?: { pid: number; boot_id: string; owner: string | null } }
export interface Lease { owner: string; generation: number; until: number; pid: number; boot_id: string; enabled: boolean; tick: number }
