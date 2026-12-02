import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { QuotaProtocol } from "./types.ts";

export interface QuotaFailure {
  beforeWork: boolean;
  checkpoint?: string;
  resetAt?: number;
}

type Event = Record<string, unknown>;
const object = (value: unknown): Event => value && typeof value === "object" && !Array.isArray(value) ? value as Event : {};
const blocks = (value: unknown): Event[] => Array.isArray(value) ? value.map(object) : [];
const marker = (value: unknown) => typeof value === "string" ? /^"?IMPULSE_CHECKPOINT:([0-9a-f-]{36})"?$/.exec(value.trim())?.[1] : undefined;
const checkpointCommand = (command: unknown) => typeof command === "string" && /\bagent\s+checkpoint\s+--summary\s/.test(command);
const codexCap = (value: unknown) => typeof value === "string" && /^you['’]ve (?:hit|reached) your usage limit(?:[.!:\s]|$)/i.test(value);
const claudeCap = (value: unknown) => typeof value === "string" && /^you['’]ve hit your (?:5[- ]hour|weekly|7[- ]day|session) limit(?:[.!:\s]|$)/i.test(value);

/** Retain only quota and progress evidence. Tool input and results stay out of the run log. */
export async function inspectQuota(stream: Readable, protocol: QuotaProtocol, log: (text: string) => void): Promise<QuotaFailure | undefined> {
  let beforeWork = true, reliable = true, limited = false, checkpoint: string | undefined, rejection: number | null = null;
  const pending = new Map<string, boolean>();
  function activity() { beforeWork = false; checkpoint = undefined; }
  function started(item: Event, command: unknown) {
    activity();
    if (typeof item.id === "string") pending.set(item.id, checkpointCommand(command));
    else reliable = false;
  }
  function completed(id: unknown, stdout: unknown) {
    activity();
    const canCheckpoint = typeof id === "string" && pending.get(id);
    if (typeof id !== "string" || !pending.delete(id)) { reliable = false; return; }
    if (canCheckpoint && !pending.size) checkpoint = marker(stdout);
  }
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let event: Event;
    try { event = object(JSON.parse(line)); } catch { reliable = false; continue; }
    if (protocol === "claude-code") {
      const content = blocks(object(event.message).content);
      switch (event.type) {
        case "system": break;
        case "rate_limit_event": {
          const info = object(event.rate_limit_info);
          rejection = info.status === "rejected" && info.isUsingOverage === false && ["five_hour", "seven_day"].includes(String(info.rateLimitType))
            ? Number.isSafeInteger(info.resetsAt) && (info.resetsAt as number) > 0 ? info.resetsAt as number : 0 : null;
          break;
        }
        case "assistant":
          if (event.error) break;
          beforeWork = false;
          for (const block of content) {
            if (block.type === "text" && typeof block.text === "string") log(block.text);
            else if (block.type === "tool_use" && pending.size === 0) started(block, block.name === "Bash" ? object(block.input).command : undefined);
            else if (block.type !== "thinking" && block.type !== "redacted_thinking") { activity(); reliable = false; }
          }
          break;
        case "user":
          if (content.length === 1 && content[0]?.type === "tool_result") {
            const block = content[0];
            const result = blocks(block.content);
            completed(block.tool_use_id, !block.is_error ? typeof block.content === "string" ? block.content : result.length === 1 ? result[0]?.text : undefined : undefined);
          } else { activity(); reliable = false; }
          break;
        case "result":
          limited = event.is_error === true && rejection !== null && claudeCap(event.result);
          if (typeof event.result === "string") log(event.result);
          break;
        default: reliable = false;
      }
    } else {
      const item = object(event.item);
      switch (event.type) {
        case "thread.started": case "turn.started": break;
        case "item.started": case "item.updated":
          if (item.type === "command_execution") started(item, item.command);
          else if (item.type !== "reasoning") { activity(); reliable = false; }
          else beforeWork = false;
          break;
        case "item.completed":
          if (item.type === "command_execution") completed(item.id, item.exit_code === 0 ? item.aggregated_output : undefined);
          else if (item.type === "agent_message" || item.type === "reasoning") {
            beforeWork = false;
            if (item.type === "agent_message" && typeof item.text === "string") log(item.text);
          } else { activity(); reliable = false; }
          break;
        case "error":
          if (typeof event.message === "string") log(event.message);
          break;
        case "turn.completed": limited = false; break;
        case "turn.failed":
          limited = codexCap(object(event.error).message);
          break;
        default: reliable = false;
      }
    }
  }
  if (!limited) return;
  const safe = reliable && pending.size === 0;
  const resetAt = reliable && rejection && rejection * 1000;
  return { beforeWork: safe && beforeWork, ...(safe && checkpoint ? { checkpoint } : {}), ...(resetAt ? { resetAt } : {}) };
}
