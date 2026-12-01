// The model's part of a recheck: for each finding an earlier full review made, whether the commits pushed since fixed
// it. The commits are reviewed for new problems by the ordinary review, run on the same diff; this pass only answers
// about the old findings. The rules that turn both into a verdict are in action/recheck.ts.
import { runAgent } from "./agent.ts";
import type { Chat } from "./llm.ts";
import { fixCheckPrompt, FIX_CHECK_SYSTEM, submitFixChecks, type PullRequestInfo } from "./prompts.ts";
import type { Workspace } from "./tools.ts";

export type FixState = "fixed" | "partly_fixed" | "open";

/** An earlier finding, as the plan hands it over. The same shape as PriorFinding in action/recheck.ts, which is mounted apart from src. */
export interface PriorFinding {
  /** F1, F2 and so on. */
  id: string;
  file: string;
  start_line: number;
  end_line: number;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
}

export interface FixCheck {
  id: string;
  state: FixState;
  reason: string;
}

/** The model's answers for the earlier findings. A finding it did not answer counts as open. */
export function parseFixChecks(submission: unknown, prior: PriorFinding[]): FixCheck[] {
  const entries = Array.isArray((submission as { checks?: unknown } | null)?.checks) ? (submission as { checks: unknown[] }).checks : [];
  return prior.map((finding) => {
    const entry = entries.find((value) => (value as { id?: unknown } | null)?.id === finding.id) as { state?: unknown; reason?: unknown } | undefined;
    const state: FixState | null = entry?.state === "fixed" || entry?.state === "partly_fixed" || entry?.state === "open" ? entry.state : null;
    if (!state) return { id: finding.id, state: "open", reason: "The checker gave no answer for this finding." };
    return { id: finding.id, state, reason: typeof entry?.reason === "string" ? entry.reason.trim() : "" };
  });
}

export interface CheckFixesOptions {
  chat: Chat;
  model: string;
  pr: PullRequestInfo;
  prior: PriorFinding[];
  workspace: Workspace;
  deadline: number;
  maxTurns: number;
  log: (message: string) => void;
}

/**
 * Answers for every earlier finding. A finding the model does not answer is open. This throws when the pass fails,
 * because a recheck that cannot say whether the findings were fixed must not clear anything.
 */
export async function checkFixes(options: CheckFixesOptions): Promise<FixCheck[]> {
  const { model, prior, log } = options;
  if (!prior.length) return [];
  const minutes = Math.max(1, Math.round((options.deadline - Date.now()) / 60_000));
  const submission = await runAgent({
    chat: options.chat, model, system: FIX_CHECK_SYSTEM, prompt: fixCheckPrompt(options.pr, prior, minutes, options.maxTurns),
    workspace: options.workspace, submit: submitFixChecks, deadline: options.deadline, maxTurns: options.maxTurns, log,
    caller: `fix check (${model})`,
  });
  const checks = parseFixChecks(submission, prior);
  log(`fix check (${model}): ${checks.filter((check) => check.state === "fixed").length} of ${prior.length} earlier finding(s) fixed`);
  return checks;
}
