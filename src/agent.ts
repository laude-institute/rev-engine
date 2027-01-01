// The tool loop: a model inspects the pull request with read tools, then
// hands back its result by calling a submit tool.
//
// Using a tool for the final answer works with any model that can call tools,
// and the arguments are checked as JSON before the loop accepts them.
import { MIN_FALLBACK_MS, claudeCodeSettings, runClaudeCode } from "./claude-code.ts";
import { ModelError, type Chat, type ChatMessage } from "./llm.ts";
import { readTools, type ToolDefinition, type Workspace } from "./tools.ts";

/**
 * Time kept back at the end for the model to write its submission. Ordinary
 * turns may not run into it, so one slow call cannot use up the whole deadline.
 */
export const WRAP_UP_MS = 100_000;
/** Conversation size, in characters, past which the model is told to submit. Bounds the cost of every later turn. */
export const MAX_CONTEXT_CHARS = 800_000;

/**
 * Requests to look again after the first submission, one per round, and how to join
 * the submissions. message(1) answers the first submission; null ends the review.
 */
export interface SecondLook {
  message: (round: number) => string | null;
  combine: (submissions: Array<Record<string, unknown>>) => Record<string, unknown>;
}

export interface AgentOptions {
  chat: Chat;
  model: string;
  system: string;
  prompt: string;
  workspace: Workspace;
  submit: ToolDefinition;
  /** Epoch milliseconds by which the submission must be in. */
  deadline: number;
  maxTurns: number;
  /** When set, each submission is answered with the next request, and the model submits again. */
  secondLook?: SecondLook;
  /** Names this run in the usage totals and the log, such as "s1" or "verifier". */
  caller?: string;
  /** Reasoning effort for this run, in place of the engine's. */
  effort?: string;
  /** Cuts off one model call sooner than the client's default, so a stalled call is retried sooner. */
  attemptTimeoutMs?: number;
  /** Time kept back for the submission, when a short deadline needs less than WRAP_UP_MS. */
  wrapUpMs?: number;
  log: (message: string) => void;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

interface JsonSchemaProperty {
  type?: unknown;
  enum?: unknown;
}

function matchesType(field: unknown, expected: unknown): boolean {
  const allowed = Array.isArray(expected) ? expected : typeof expected === "string" ? [expected] : [];
  if (!allowed.length) return true;
  return allowed.some((type) =>
    (type === "array" && Array.isArray(field)) ||
    (type === "null" && field === null) ||
    (type === "string" && typeof field === "string") ||
    (type === "number" && typeof field === "number") ||
    (type === "integer" && typeof field === "number" && Number.isInteger(field)) ||
    (type === "boolean" && typeof field === "boolean") ||
    (type === "object" && field !== null && typeof field === "object" && !Array.isArray(field)),
  );
}

function matchesSubmitSchema(value: Record<string, unknown>, submit: ToolDefinition): boolean {
  const schema = submit.function.parameters as {
    required?: unknown;
    properties?: Record<string, JsonSchemaProperty>;
    additionalProperties?: unknown;
  };
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === "string")
    : [];
  const properties = schema.properties ?? {};
  for (const key of required) {
    if (!Object.hasOwn(value, key)) return false;
  }
  for (const [key, field] of Object.entries(value)) {
    const prop = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (!prop) {
      if (schema.additionalProperties === false && schema.properties) return false;
      continue;
    }
    if (!matchesType(field, prop.type)) return false;
    if (Array.isArray(prop.enum) && !prop.enum.includes(field)) return false;
  }
  return true;
}

/** Some models answer in prose with a JSON block instead of calling the submit tool. */
function objectFromText(text: string, submit: ToolDefinition): Record<string, unknown> | null {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1]).reverse();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  const candidates = [...fenced, start >= 0 && end > start ? text.slice(start, end + 1) : undefined];
  for (const candidate of candidates) {
    const value = candidate ? parseObject(candidate) : null;
    if (value && matchesSubmitSchema(value, submit)) return value;
  }
  return null;
}

/**
 * The complete entries of a submission whose JSON was cut off, usually by the
 * output limit or the deadline: {"findings":[{...},{...},{"file":"a  gives the
 * first two. Null when no entry is complete.
 */
export function completeEntries(text: string): Record<string, unknown> | null {
  const list = /"([A-Za-z_]\w*)"\s*:\s*\[/.exec(text);
  if (!list) return null;
  const entries: unknown[] = [];
  let at = list.index + list[0].length;
  for (;;) {
    while (at < text.length && /[\s,]/.test(text[at]!)) at += 1;
    if (text[at] !== "{") break;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let index = at; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (char === "\\") index += 1;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}" && (depth -= 1) === 0) { end = index; break; }
    }
    const entry = end < 0 ? null : parseObject(text.slice(at, end + 1));
    if (!entry) break;
    entries.push(entry);
    at = end + 1;
  }
  return entries.length ? { [list[1]!]: entries } : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A short label for a tool call in the log, such as "read_file src/pool.ts". */
export function label(name: string, rawArguments: string): string {
  const args = parseObject(rawArguments);
  const target = typeof args?.path === "string" ? args.path : typeof args?.query === "string" ? JSON.stringify(args.query) : "";
  return `${name} ${target}`.trim().slice(0, 80);
}

/** What the model has handed in so far: whole submissions, and the complete entries of one that was cut off. */
interface Held {
  submissions: Array<Record<string, unknown>>;
  partial: Record<string, unknown> | null;
}

export async function runAgent(options: AgentOptions): Promise<Record<string, unknown>> {
  const claudeCode = claudeCodeSettings(options.chat);
  if (claudeCode) {
    try {
      return await runClaudeCode(options, claudeCode);
    } catch (error) {
      // A pass claude could not finish starts over on the fallback endpoint, in the time and turns that are left.
      // It needs room for at least its wrap-up, and two turns: one to look and one to submit.
      const turnsUsed = Number((error as { turnsUsed?: unknown }).turnsUsed) || 0;
      const maxTurns = options.maxTurns - turnsUsed;
      const room = Math.max(options.wrapUpMs ?? WRAP_UP_MS, MIN_FALLBACK_MS);
      if (!claudeCode.fallback || options.deadline - Date.now() < room || maxTurns < 2) throw error;
      const { chat, model } = claudeCode.fallback;
      options.log(`${options.caller ?? options.model}: claude failed (${error instanceof Error ? error.message : String(error)}); falling back to ${model} with ${maxTurns} turn(s) left`);
      // The effort is one of claude's levels, so the fallback is not given it.
      const { effort: _effort, ...rest } = options;
      return runAgent({ ...rest, chat, model, maxTurns });
    }
  }
  // What was handed in is kept, so a failure later on still returns that work.
  const held: Held = { submissions: [], partial: null };
  try {
    return await loop(options, held);
  } catch (error) {
    if (held.submissions.length && options.secondLook) {
      options.log(`${options.caller ?? options.model}: second look failed, keeping the submissions so far: ${describe(error)}`);
      return options.secondLook.combine(held.partial ? [...held.submissions, held.partial] : held.submissions);
    }
    if (!held.partial) throw error;
    options.log(`${options.caller ?? options.model}: failed after a cut-off submission, keeping its complete entries: ${describe(error)}`);
    return held.partial;
  }
}

async function loop(options: AgentOptions, held: Held): Promise<Record<string, unknown>> {
  const { chat, model, workspace, submit, deadline, maxTurns, secondLook, log } = options;
  // Several runs can share one model, so the log names the caller when there is one.
  const who = options.caller ?? model;
  const wrapUpMs = options.wrapUpMs ?? WRAP_UP_MS;
  const started = Date.now();
  const submitName = submit.function.name;
  const tools = [...readTools, submit];
  const messages: ChatMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.prompt },
  ];
  let wrappingUp = false;
  let forcedChoiceWorks = true;
  let contextChars = options.system.length + options.prompt.length;
  const push = (message: ChatMessage): void => {
    messages.push(message);
    contextChars += (message.content?.length ?? 0) + (message.tool_calls ?? []).reduce((sum, call) => sum + call.function.arguments.length, 0);
  };
  const wrapUp = (): void => {
    wrappingUp = true;
    push({ role: "user", content: `Stop investigating. Call ${submitName} now with what you have established so far.` });
  };

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`${model} ran out of time before submitting`);
    if (!wrappingUp && (turn === maxTurns || remaining <= wrapUpMs || contextChars > MAX_CONTEXT_CHARS)) wrapUp();

    // An ordinary turn must leave the wrap-up window untouched; the wrap-up turn gets all that is left.
    const request = {
      model, messages, tools, timeoutMs: wrappingUp ? remaining : remaining - wrapUpMs,
      ...(options.caller ? { caller: options.caller } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.attemptTimeoutMs ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
    };
    let reply: ChatMessage;
    try {
      reply = await chat(wrappingUp && forcedChoiceWorks ? { ...request, forceTool: submitName } : request);
    } catch (error) {
      const rejected = error instanceof ModelError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
      if (wrappingUp && forcedChoiceWorks && rejected) {
        // Not every provider accepts a forced tool choice. Ask again and let the model choose.
        forcedChoiceWorks = false;
        reply = await chat(request);
      } else if (!wrappingUp && !rejected && deadline - Date.now() > 10_000) {
        // A slow or failing call used up the investigation time. Ask for the submission instead of giving up.
        log(`${who}: turn ${turn} failed (${describe(error)}); asking for the submission`);
        wrapUp();
        continue;
      } else {
        throw error;
      }
    }
    push(reply);

    const calls = reply.tool_calls ?? [];
    const elapsed = Math.round((Date.now() - started) / 1000);
    log(`${who}: turn ${turn} at ${elapsed}s: ${calls.map((call) => label(call.function.name, call.function.arguments)).join(", ") || "text"}`);

    const submission = calls.find((call) => call.function.name === submitName);
    if (submission) {
      const value = parseObject(submission.function.arguments);
      held.partial = value ? null : completeEntries(submission.function.arguments) ?? held.partial;
      if (!value && held.partial && wrappingUp) {
        // There is no time to ask again, and another cut-off answer would lose these too.
        log(`${who}: the submission was cut off; keeping its complete entries`);
        return held.submissions.length && secondLook ? secondLook.combine([...held.submissions, held.partial]) : held.partial;
      }
      if (value) held.submissions.push(value);
      const next = value && secondLook && !wrappingUp && deadline - Date.now() > 2 * wrapUpMs ? secondLook.message(held.submissions.length) : null;
      if (value && !next) return secondLook && held.submissions.length > 1 ? secondLook.combine(held.submissions) : value;
      // Every call needs a result before the next turn. An unparsable submission is usually output cut off mid-JSON.
      const content = value
        ? JSON.stringify({ ok: true, status: "received, not final yet", next })
        : JSON.stringify({ ok: false, error: `the ${submitName} arguments were not valid JSON; call it again with fewer or shorter entries` });
      for (const call of calls) push({ role: "tool", tool_call_id: call.id, content });
      continue;
    }

    if (!calls.length) {
      const value = reply.content ? objectFromText(reply.content, submit) : null;
      if (value) {
        held.partial = null;
        held.submissions.push(value);
        const next = secondLook && !wrappingUp && deadline - Date.now() > 2 * wrapUpMs ? secondLook.message(held.submissions.length) : null;
        if (!next) return secondLook && held.submissions.length > 1 ? secondLook.combine(held.submissions) : value;
        push({ role: "user", content: next });
        continue;
      }
      push({ role: "user", content: `Continue. When you are done, call ${submitName}; do not answer in plain text.` });
      continue;
    }

    for (const call of calls) {
      push({ role: "tool", tool_call_id: call.id, content: await workspace.call(call.function.name, call.function.arguments) });
    }
  }
  throw new Error(`${model} did not submit within ${maxTurns} turns`);
}
