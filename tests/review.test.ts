import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import type { Chat, ChatMessage } from "../src/llm.ts";
import { naiveReview } from "../src/naive.ts";
import { review, sweepRounds } from "../src/review.ts";

let dir = "";

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "review-test-"));
  await writeFile(join(dir, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
  await writeFile(join(dir, "diff.patch"), [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1 +1,2 @@",
    " export const a = 1;",
    "+export const b = 2;",
    "",
  ].join("\n"));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function configFor(env: Record<string, string> = {}) {
  return loadConfig({
    RB_NWO: "owner/repo", RB_PR_NUMBER: "1", RB_BASE: "a".repeat(40), RB_HEAD: "b".repeat(40),
    RB_OUT: join(dir, "out", "findings.json"), RB_MODEL_BASE_URL: "https://models.example.test/v1", MODEL_API_KEY: "test-key",
    RB_REPO: dir, RB_DIFF: join(dir, "diff.patch"), RB_PR_JSON: join(dir, "missing.json"),
    RB_CONFIG_MODEL: "test/model", RB_CONFIG_SECOND_LOOK: "off", ...env,
  });
}

/** A model that submits the given findings on every review, and counts the reviews. */
function reviewer(findings: unknown[]): { chat: Chat; reviews: () => number } {
  let count = 0;
  const chat: Chat = async () => {
    count += 1;
    const reply: ChatMessage = {
      role: "assistant", content: null,
      tool_calls: [{ id: `c${count}`, type: "function", function: { name: "submit_review", arguments: JSON.stringify({ findings }) } }],
    };
    return reply;
  };
  return { chat, reviews: () => count };
}

test("an empty review is retried once, and an empty retry is final", async () => {
  const { chat, reviews } = reviewer([]);
  const logs: string[] = [];
  const outcome = await review(configFor(), chat, (message) => logs.push(message));
  assert.equal(reviews(), 2);
  assert.deepEqual(outcome.findings, []);
  assert.ok(logs.includes("retry (test/model): 0 finding(s)"));
});

test("an empty review is not retried when the retry is off", async () => {
  const { chat, reviews } = reviewer([]);
  await review(configFor({ RB_CONFIG_RETRY_EMPTY: "off" }), chat, () => {});
  assert.equal(reviews(), 1);
});

test("an empty review is not retried when too little time is left", async () => {
  const { chat, reviews } = reviewer([]);
  const logs: string[] = [];
  await review(configFor({ RB_CONFIG_TIME_BUDGET: "60" }), chat, (message) => logs.push(message));
  assert.equal(reviews(), 1);
  assert.ok(logs.includes("retry skipped: too little review time is left"));
});

test("a review with findings is not retried", async () => {
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };
  const { chat, reviews } = reviewer([finding]);
  await review(configFor({ RB_CONFIG_VERIFY: "off" }), chat, () => {});
  assert.equal(reviews(), 1);
});

test("the log names each finding verification dropped", async () => {
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };
  const other = { ...finding, start_line: 1, end_line: 1, title: "Misnamed", detail: "a says nothing about its purpose." };
  const chat: Chat = async (request) => {
    const verifying = request.tools.some((tool) => tool.function.name === "submit_verdicts");
    const args = verifying
      ? { verdicts: [{ id: "s1-01", verdict: "confirmed" }, { id: "s1-02", verdict: "rejected" }] }
      : { findings: [finding, other] };
    const name = verifying ? "submit_verdicts" : "submit_review";
    return { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] };
  };
  const logs: string[] = [];
  const outcome = await review(configFor(), chat, (message) => logs.push(message));
  assert.equal(outcome.findings.length, 1);
  assert.ok(logs.includes("verification dropped s1-02 (rejected): a.ts:1 Misnamed"), logs.join("\n"));
});

/** A reviewer that proposes the given findings, and verifiers that answer each check in turn with the given verdicts. */
function checked(findings: unknown[], checks: Array<Array<{ id: string; verdict: string }> | Error>): { chat: Chat; asked: string[][]; efforts: Array<string | undefined> } {
  const asked: string[][] = [];
  const efforts: Array<string | undefined> = [];
  const chat: Chat = async (request) => {
    efforts.push(request.effort);
    const verifying = request.tools.some((tool) => tool.function.name === "submit_verdicts");
    if (!verifying) return { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "submit_review", arguments: JSON.stringify({ findings }) } }] };
    const prompt = request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    asked.push([...prompt.matchAll(/"id": "(s\d+-\d+)"/g)].map((match) => match[1]!));
    const answer = checks[asked.length - 1];
    if (!answer || answer instanceof Error) throw answer ?? new Error("no more checks expected");
    return { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "submit_verdicts", arguments: JSON.stringify({ verdicts: answer }) } }] };
  };
  return { chat, asked, efforts };
}

test("a rejected finding that is severe enough is checked again, and stays rejected only when rejected twice", async () => {
  const finding = (line: number, severity: string, title: string, detail: string) => ({ file: "a.ts", start_line: line, end_line: line, severity, kind: "defect", title, detail });
  const proposed = [
    finding(1, "medium", "Wrong value", "The constant should start at zero, as the callers count from there."),
    finding(2, "high", "Export clashes with the module's default", "Importers that take both get the wrong binding."),
    // A defect is never ranked low, so the small one is of another kind.
    { ...finding(2, "low", "Unused", "b is never read."), kind: "maintainability" },
  ];
  const first = [{ id: "s1-01", verdict: "rejected" }, { id: "s1-02", verdict: "rejected" }, { id: "s1-03", verdict: "rejected" }];

  // Without the setting, one rejection is final and the verifier is asked once.
  const plain = checked(proposed, [first]);
  assert.equal((await review(configFor(), plain.chat, () => {})).findings.length, 0);
  assert.equal(plain.asked.length, 1);

  // With it, the second check sees only the rejected findings of medium severity or above, and overturns one.
  const twice = checked(proposed, [first, [{ id: "s1-01", verdict: "confirmed" }, { id: "s1-02", verdict: "rejected" }, { id: "s1-03", verdict: "confirmed" }]]);
  const logs: string[] = [];
  const outcome = await review(configFor({ RB_CONFIG_RECHECK: "medium", RB_CONFIG_EFFORT: "high", RB_CONFIG_VERIFIER_EFFORT: "low" }), twice.chat, (message) => logs.push(message));
  assert.deepEqual(twice.efforts, [undefined, "low", "low"]);
  assert.ok(outcome.context.readers.some(({ caller }) => caller.startsWith("verifier second check (")));
  assert.deepEqual(twice.asked.map((ids) => [...new Set(ids)].sort()), [["s1-01", "s1-02", "s1-03"], ["s1-01", "s1-02"]]);
  assert.equal(outcome.findings.length, 1);
  assert.match(outcome.findings[0]!.message, /Wrong value/);
  assert.ok(logs.includes("recheck kept 1 of 2 rejected finding(s): s1-01 (confirmed)"), logs.join("\n"));
  assert.ok(logs.includes("verification kept 1 of 3 finding(s)"), logs.join("\n"));
  assert.ok(logs.some((line) => line.startsWith("verification dropped s1-02 (rejected)")), "what both checks rejected is dropped as before");

  // Nothing rejected at that severity: no second check.
  const none = checked(proposed, [[{ id: "s1-01", verdict: "confirmed" }, { id: "s1-02", verdict: "confirmed" }, { id: "s1-03", verdict: "rejected" }]]);
  assert.equal((await review(configFor({ RB_CONFIG_RECHECK: "medium" }), none.chat, () => {})).findings.length, 2);
  assert.equal(none.asked.length, 1);
});

test("a second check that fails leaves the first verdicts as they are", async () => {
  const proposed = [{ file: "a.ts", start_line: 1, end_line: 1, severity: "high", kind: "defect", title: "Wrong value", detail: "a is 1." }, { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." }];
  const first = [{ id: "s1-01", verdict: "rejected" }, { id: "s1-02", verdict: "confirmed" }];
  const failing = checked(proposed, [first, new Error("the model is away")]);
  const logs: string[] = [];
  const outcome = await review(configFor({ RB_CONFIG_RECHECK: "high" }), failing.chat, (message) => logs.push(message));
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.verified, true);
  assert.ok(logs.some((line) => line.startsWith("recheck failed, keeping the first verdicts: ")), logs.join("\n"));
});

test("the verification pass runs at its own effort when one is set, and the review at the engine's", async () => {
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };
  const asked = async (env: Record<string, string>): Promise<Array<[string, string | undefined]>> => {
    const efforts: Array<[string, string | undefined]> = [];
    const chat: Chat = async (request) => {
      const verifying = request.tools.some((tool) => tool.function.name === "submit_verdicts");
      efforts.push([verifying ? "verifier" : "review", request.effort]);
      const args = verifying ? { verdicts: [{ id: "s1-01", verdict: "confirmed" }] } : { findings: [finding] };
      const name = verifying ? "submit_verdicts" : "submit_review";
      return { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] };
    };
    await review(configFor(env), chat, () => {});
    return efforts;
  };
  assert.deepEqual(await asked({ RB_CONFIG_EFFORT: "high", RB_CONFIG_VERIFIER_EFFORT: "low" }), [["review", undefined], ["verifier", "low"]]);
  assert.deepEqual(await asked({ RB_CONFIG_EFFORT: "high" }), [["review", undefined], ["verifier", undefined]]);
});

test("the naive baseline makes one call with no tools but the submit tool", async () => {
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };
  const requests: Array<{ tools: number }> = [];
  const chat: Chat = async (request) => {
    requests.push({ tools: request.tools.length });
    return { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "submit_review", arguments: JSON.stringify({ findings: [finding] }) } }] };
  };
  const outcome = await naiveReview(configFor({ RB_CONFIG_NAIVE: "on" }), chat, () => {});
  assert.deepEqual(requests, [{ tools: 1 }]);
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.verified, false);
});

test("the sweep joins nearby changed lines into hunks, skips generated files and packs files into rounds", () => {
  const changed = new Map<string, Array<[number, number]>>([
    ["src/a.ts", [[1, 3], [6, 8], [40, 40]]],
    ["package-lock.json", [[1, 500]]],
    ["src/b.ts", [[10, 200]]],
    ["src/c.ts", [[5, 9]]],
  ]);
  assert.deepEqual(sweepRounds(changed), [
    "- src/a.ts: lines 1 to 8, line 40",
    "- src/b.ts: lines 10 to 200",
    "- src/c.ts: lines 5 to 9",
  ]);
  const small = new Map<string, Array<[number, number]>>([["a.ts", [[1, 2]]], ["b.ts", [[3, 3]]]]);
  assert.deepEqual(sweepRounds(small), ["- a.ts: lines 1 to 2\n- b.ts: line 3"]);
});

test("a repeat of an earlier decided finding is dropped, and one the verifier keeps names the earlier finding", async () => {
  const priorPath = join(dir, "prior.json");
  await writeFile(priorPath, JSON.stringify({ omitted: 0, entries: [
    { id: "P1", file: "a.ts", title: "b is unused.", decision: "wont_fix", round: 1, source: "x" },
    { id: "P2", file: "a.ts", title: "a is misnamed.", decision: "resolved", round: 1, source: "y" },
  ] }));
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };
  const other = { ...finding, start_line: 1, end_line: 1, title: "Misnamed", detail: "a says nothing about its purpose." };
  const chat: Chat = async (request) => {
    const verifying = request.tools.some((tool) => tool.function.name === "submit_verdicts");
    const args = verifying
      ? { verdicts: [
        { id: "s1-01", verdict: "confirmed", repeat_of: "P1", exception_holds: false },
        { id: "s1-02", verdict: "confirmed", repeat_of: "P2", exception_holds: true },
      ] }
      : { findings: [finding, other] };
    const name = verifying ? "submit_verdicts" : "submit_review";
    return { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] };
  };
  const outcome = await review(configFor({ RB_PRIOR_JSON: priorPath }), chat, () => {});
  assert.deepEqual(outcome.decided?.map((repeat) => repeat.repeatOf), ["P1"]);
  assert.equal(outcome.findings.length, 1);
  assert.match(outcome.findings[0]!.message, /earlier finding P2 from round 1, decided as resolved without a stated reason; the code at head shows the problem is still there\.$/);
});

test("a decisions file with only fit answers leaves the reviewer and verifier as they were", async () => {
  const priorPath = join(dir, "fit-only.json");
  await writeFile(priorPath, JSON.stringify({ entries: [], omitted: 0, fit: [{ round: 1, verdict: "fits", text: "Agreed.", source: "x" }] }));
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };
  const requests: Array<{ tools: string[]; prompt: string }> = [];
  const chat: Chat = async (request) => {
    const verifying = request.tools.some((tool) => tool.function.name === "submit_verdicts");
    requests.push({ tools: request.tools.map((tool) => JSON.stringify(tool.function.parameters)), prompt: String(request.messages[1]?.content) });
    const args = verifying ? { verdicts: [{ id: "s1-01", verdict: "confirmed" }] } : { findings: [finding] };
    return { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: verifying ? "submit_verdicts" : "submit_review", arguments: JSON.stringify(args) } }] };
  };
  const outcome = await review(configFor({ RB_PRIOR_JSON: priorPath }), chat, () => {});
  assert.equal(outcome.findings.length, 1);
  assert.ok(requests.every((request) => !request.prompt.includes("Earlier reviews of this pull request")));
  assert.ok(requests.every((request) => request.tools.every((tool) => !tool.includes("repeat_of"))));
});

test("fix suggestions retain time for the fit assessment", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const calls: string[] = [];
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };
  const chat: Chat = async (request) => {
    const name = request.tools.at(-1)!.function.name;
    calls.push(name);
    let args: unknown;
    if (name === "submit_fixes") {
      // Use the entire fix deadline, including the submission reserve.
      context.mock.timers.tick(request.timeoutMs + 100_000);
      args = { fixes: [{ id: "F1", start_line: 2, end_line: 2, replacement: "export const b = a + 1;" }] };
    } else if (name === "submit_fit") {
      args = { verdict: "fits", summary: "Fits the project.", reasons: [] };
    } else args = { findings: [finding] };
    return { role: "assistant", tool_calls: [{ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
  };
  const outcome = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_FIXES: "test/fix", RB_CONFIG_FIT: "test/fit", RB_CONFIG_TIME_BUDGET: "400" }), chat, () => {});
  assert.deepEqual(calls, ["submit_review", "submit_fixes", "submit_fit"]);
  assert.equal(outcome.fixes?.[0]?.replacement, "export const b = a + 1;");
  assert.equal(outcome.fit?.verdict, "fits");
  assert.equal(outcome.ranked[0]?.title, "Unused");
});

test("fix suggestions are skipped when only the fit budget remains", async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  const chat: Chat = async (request) => {
    const name = request.tools.at(-1)!.function.name;
    calls.push(name);
    const args = name === "submit_fit" ? { verdict: "fits", summary: "Fits.", reasons: [] } : { findings: [{ file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." }] };
    return { role: "assistant", tool_calls: [{ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
  };
  const outcome = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_FIXES: "test/fix", RB_CONFIG_FIT: "test/fit", RB_CONFIG_TIME_BUDGET: "200" }), chat, (line) => logs.push(line));
  assert.deepEqual(calls, ["submit_review", "submit_fit"]);
  assert.equal(outcome.fixes, undefined);
  assert.ok(logs.includes("fixes skipped: too little time is left"));
});


test("fix suggestions do not start inside the submission-only window", async () => {
  const logs: string[] = [];
  const { chat, reviews } = reviewer([{ file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." }]);
  const outcome = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_FIXES: "test/fix", RB_CONFIG_TIME_BUDGET: "95" }), chat, (line) => logs.push(line));
  assert.equal(reviews(), 1);
  assert.equal(outcome.fixes, undefined);
  assert.ok(logs.includes("fixes skipped: too little time is left"));
});

/** A model that answers each pass by the tool it is asked to submit with, and records the passes. */
function passes(answers: Record<string, unknown>): { chat: Chat; calls: string[] } {
  const calls: string[] = [];
  const chat: Chat = async (request) => {
    const name = request.tools.at(-1)!.function.name;
    calls.push(name);
    const args = answers[name];
    if (args === undefined) throw new Error(`no answer for ${name}`);
    return { role: "assistant", tool_calls: [{ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
  };
  return { chat, calls };
}

const UNUSED = { file: "a.ts", start_line: 2, end_line: 2, severity: "low", kind: "maintainability", title: "Unused", detail: "b is never read." };

test("the merge verdict weighs the final findings beside the fixes and the fit assessment, and changes none", async () => {
  const { chat, calls } = passes({
    submit_review: { findings: [UNUSED] },
    submit_fixes: { fixes: [] },
    submit_fit: { verdict: "fits", summary: "Fits.", reasons: [] },
    submit_merge_verdict: { verdict: "fix_first", summary: "The export is part of the public interface.", blocking: ["F1"] },
  });
  const logs: string[] = [];
  const outcome = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_FIXES: "test/fix", RB_CONFIG_FIT: "test/fit", RB_CONFIG_MERGE_VERDICT: "test/judge", RB_CONFIG_TIME_BUDGET: "600" }), chat, (line) => logs.push(line));
  assert.deepEqual([...calls].sort(), ["submit_fit", "submit_fixes", "submit_merge_verdict", "submit_review"]);
  assert.deepEqual(outcome.mergeVerdict, { verdict: "fix_first", summary: "The export is part of the public interface.", blocking: [0], model: "test/judge" });
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.ranked[0]?.title, "Unused");
  assert.equal(outcome.fit?.verdict, "fits");
  assert.ok(logs.includes("merge verdict (test/judge): fix_first"));
  assert.ok(outcome.context.readers.some((reader) => reader.caller === "merge verdict (test/judge)"));
});

test("a review with no findings asks for no merge verdict", async () => {
  const { chat, calls } = passes({ submit_review: { findings: [] } });
  const outcome = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_MERGE_VERDICT: "test/judge", RB_CONFIG_RETRY_EMPTY: "off" }), chat, () => {});
  assert.deepEqual(calls, ["submit_review"]);
  assert.equal(outcome.mergeVerdict, undefined);
});

test("a merge verdict that fails or is unusable leaves the review as it was", async () => {
  const failing = passes({ submit_review: { findings: [UNUSED] } });
  const logs: string[] = [];
  const failed = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_MERGE_VERDICT: "test/judge" }), failing.chat, (line) => logs.push(line));
  assert.equal(failed.findings.length, 1);
  assert.equal(failed.mergeVerdict, undefined);
  assert.ok(logs.some((line) => line.startsWith("merge verdict (test/judge) failed: ")));

  const unusable = passes({ submit_review: { findings: [UNUSED] }, submit_merge_verdict: { verdict: "fix_first", summary: "Something else is wrong.", blocking: ["F7"] } });
  const outcome = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_MERGE_VERDICT: "test/judge" }), unusable.chat, (line) => logs.push(line));
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.mergeVerdict, undefined);
  assert.ok(logs.includes("merge verdict (test/judge): the submission had no usable verdict"));
});

test("the merge verdict is skipped when too little time is left", async () => {
  const { chat, calls } = passes({ submit_review: { findings: [UNUSED] } });
  const logs: string[] = [];
  const outcome = await review(configFor({ RB_CONFIG_VERIFY: "off", RB_CONFIG_MERGE_VERDICT: "test/judge", RB_CONFIG_TIME_BUDGET: "120" }), chat, (line) => logs.push(line));
  assert.deepEqual(calls, ["submit_review"]);
  assert.equal(outcome.mergeVerdict, undefined);
  assert.ok(logs.includes("merge verdict skipped: too little time is left"));
});

test("a focused test scope reaches every review pass: seats, the second look, the retry and the follow-up", async () => {
  const sent: string[] = [];
  const record = (messages: ChatMessage[]) => sent.push(...messages.map((message) => typeof message.content === "string" ? message.content : ""));
  const empty: Chat = async (request) => {
    record(request.messages);
    return { role: "assistant", content: null, tool_calls: [{ id: `c${sent.length}`, type: "function", function: { name: "submit_review", arguments: JSON.stringify({ findings: [] }) } }] };
  };
  await review(configFor({ RB_CONFIG_TESTS: "focused", RB_CONFIG_SECOND_LOOK: "small" }), empty, () => {});
  const finding = { file: "a.ts", start_line: 2, end_line: 2, severity: "medium", kind: "defect", title: "b is wrong", detail: "It is.", confidence: 0.9 };
  const found: Chat = async (request) => {
    record(request.messages);
    return { role: "assistant", content: null, tool_calls: [{ id: `c${sent.length}`, type: "function", function: { name: "submit_review", arguments: JSON.stringify({ findings: [finding] }) } }] };
  };
  await review(configFor({ RB_CONFIG_TESTS: "focused", RB_CONFIG_SECOND_LOOK: "sweep-low", RB_CONFIG_FOLLOW_UP: "test/model", RB_CONFIG_VERIFY: "off" }), found, () => {});
  const text = sent.join("\n");
  for (const thorough of ["Several untested behaviors are several findings.", "- Tests that are missing or cannot fail,", "- New behavior with no test,", "a missing or weak test,", "cases the neighboring tests cover that the new tests lack"]) {
    assert.ok(!text.includes(thorough), `a focused review never asks: ${thorough}`);
  }
  for (const focused of ["Look for a test of the change's main success path", "- Missing tests for the main success path", "- A main success path or ordinary failure with no test, unless", "a missing test for the main success path or an ordinary failure", "and a main success path or ordinary failure with no test."]) {
    assert.ok(text.includes(focused), `a focused review asks: ${focused}`);
  }
});
