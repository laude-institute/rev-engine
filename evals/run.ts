// Runs the review on every eval case several times and reports how often each
// labeled finding came back. Nothing is posted anywhere.
//
//   node evals/run.ts <run-name> [--runs 3] [--case <id>]... [--split tune|check] [--no-prior] [--model <id>] [--judge <id>] [--jobs 3] [--score-only]
//
// A case with earlier decisions gives them to the reviewer, the way the action
// would on a later review of the same pull request. --no-prior leaves them out,
// to compare.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Finding } from "../action/comments.ts";
import { endpointOf, readEnvFile, type Endpoint } from "../src/endpoint.ts";
import { createChat, emptyUsage } from "../src/llm.ts";
import type { ToolDefinition } from "../src/tools.ts";
import { parseCase, renderReport, scoreCase, withEarlierDecisions, type EvalCase, type RunResult } from "./lib.ts";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IMAGE = "rev-engine-prime:eval";
const REVIEW_TIMEOUT_MS = 20 * 60_000;

interface Options {
  name: string;
  runs: number;
  cases: string[];
  split?: "tune" | "check";
  /** Leave out the earlier decisions of cases that have them. */
  noPrior: boolean;
  model: string;
  judge: string;
  jobs: number;
  scoreOnly: boolean;
  /** Score the reviewer's merge verdict in place of the plain rules' advice. */
  mergeVerdict: boolean;
}

function parseArguments(argv: string[]): Options {
  const options: Options = { name: "", runs: 3, cases: [], model: "anthropic/claude-opus-5.5", judge: "anthropic/claude-sonnet-5", jobs: 3, scoreOnly: false, noPrior: false, mergeVerdict: false };
  for (let at = 0; at < argv.length; at += 1) {
    const flag = argv[at]!;
    const value = (): string => argv[++at] ?? "";
    if (flag === "--runs") options.runs = Number(value());
    else if (flag === "--case") options.cases.push(value());
    else if (flag === "--split") {
      const split = value();
      if (split !== "tune" && split !== "check") throw new Error('--split must be "tune" or "check"');
      options.split = split;
    }
    else if (flag === "--model") options.model = value();
    else if (flag === "--judge") options.judge = value();
    else if (flag === "--jobs") options.jobs = Number(value());
    else if (flag === "--score-only") options.scoreOnly = true;
    else if (flag === "--no-prior") options.noPrior = true;
    else if (flag === "--merge-verdict") options.mergeVerdict = true;
    else if (!flag.startsWith("-") && !options.name) options.name = flag;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (!/^[\w.-]+$/.test(options.name)) throw new Error("give the run a name made of letters, digits, dots and dashes");
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error("--runs must be a whole number of at least 1");
  if (!Number.isInteger(options.jobs) || options.jobs < 1) throw new Error("--jobs must be a whole number of at least 1");
  return options;
}

/** Cases in git, and cases about private repositories in a folder git ignores. */
async function loadCases(only: string[], split?: "tune" | "check"): Promise<EvalCase[]> {
  const cases: EvalCase[] = [];
  for (const folder of ["evals/cases", "evals/private"]) {
    const directory = join(root, folder);
    if (!existsSync(directory)) continue;
    for (const file of (await readdir(directory)).filter((name) => name.endsWith(".json")).sort()) {
      cases.push(parseCase(JSON.parse(await readFile(join(directory, file), "utf8")), `${folder}/${file}`));
    }
  }
  const missing = only.filter((id) => !cases.some((item) => item.id === id));
  if (missing.length) throw new Error(`no case named ${missing.join(", ")}`);
  const named = only.length ? cases.filter((item) => only.includes(item.id)) : cases;
  return split ? named.filter((item) => (item.split ?? "tune") === split) : named;
}

/** The model API the reviews and the judge call, from the shell or .env. */
function modelEndpoint(): Endpoint {
  return endpointOf({ ...readEnvFile(join(root, ".env")), ...process.env }, "MODEL");
}

const git = (directory: string, ...args: string[]) => exec("git", ["-C", directory, ...args], { maxBuffer: 256 * 1024 * 1024 });

/** A checkout of the case's head, with the base fetched, plus the diff and the pull request text. */
async function prepare(evalCase: EvalCase, directory: string, noPrior: boolean): Promise<void> {
  const cache = join(root, "runs/.cache/evals", evalCase.repo.replace("/", "__"));
  const remote = `https://github.com/${evalCase.repo}`;
  if (!existsSync(cache)) {
    await mkdir(dirname(cache), { recursive: true });
    await exec("git", ["clone", "--quiet", remote, cache]);
  }
  const repo = join(directory, "repo");
  if (!existsSync(repo)) {
    await exec("git", ["clone", "--quiet", cache, repo]);
    await git(repo, "fetch", "--quiet", remote, evalCase.head, evalCase.base);
    await git(repo, "checkout", "--quiet", evalCase.head);
  }
  await mkdir(join(directory, "pr"), { recursive: true });
  const { stdout } = await git(repo, "diff", `${evalCase.base}...${evalCase.head}`);
  await writeFile(join(directory, "pr/diff.patch"), stdout);
  await writeFile(join(directory, "pr/pr.json"), JSON.stringify({ title: evalCase.title, body: evalCase.body }));
  // The reviewer reads prior.json when it exists, so a run without earlier decisions must remove it.
  if (evalCase.prior && !noPrior) await writeFile(join(directory, "pr/prior.json"), JSON.stringify(evalCase.prior));
  else await rm(join(directory, "pr/prior.json"), { force: true });
}

async function review(evalCase: EvalCase, directory: string, out: string, options: Options, endpoint: Endpoint): Promise<void> {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const env: Record<string, string> = {
    RB_MODEL_BASE_URL: endpoint.baseUrl, RB_MODEL_API: endpoint.api,
    ...(Object.keys(endpoint.extraBody).length ? { RB_MODEL_EXTRA_BODY: JSON.stringify(endpoint.extraBody) } : {}),
    ...(Object.keys(endpoint.extraBodyByModel).length ? { RB_MODEL_EXTRA_BODY_BY_MODEL: JSON.stringify(endpoint.extraBodyByModel) } : {}),
    RB_NWO: evalCase.repo, RB_PR_NUMBER: String(evalCase.pr), RB_BASE: evalCase.base, RB_HEAD: evalCase.head,
    RB_CONFIG_MODEL: options.model, RB_CONFIG_FIT: options.model, ...(options.mergeVerdict ? { RB_CONFIG_MERGE_VERDICT: options.model } : {}), RB_DETAILS_OUT: "/work/out/details.json", RB_CONTEXT_OUT: "/work/out/context.json",
    RB_REPO: "/work/repo", RB_DIFF: "/work/pr/diff.patch", RB_PR_JSON: "/work/pr/pr.json", RB_PRIOR_JSON: "/work/pr/prior.json", RB_OUT: "/work/out/findings.json", RB_ATTEMPT: "1",
  };
  const args = [
    "run", "--rm", "-v", `${join(directory, "repo")}:/work/repo:ro`, "-v", `${join(directory, "pr")}:/work/pr:ro`, "-v", `${out}:/work/out`,
    "-e", "MODEL_API_KEY", ...Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]), IMAGE,
  ];
  const result = await exec("docker", args, { env: { ...process.env, MODEL_API_KEY: endpoint.apiKey }, timeout: REVIEW_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })
    .catch((error: { stderr?: string; message: string }) => ({ stderr: `${error.stderr ?? ""}\n${error.message}` }));
  await writeFile(join(out, "log.txt"), result.stderr ?? "");
}

const submitMatches: ToolDefinition = {
  type: "function",
  function: {
    name: "submit_matches",
    description: "Say which reported findings, if any, match each expected finding.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["matches"],
      properties: {
        matches: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "findings", "reason"],
            properties: {
              id: { type: "string", description: "The id of the expected finding." },
              findings: { type: "array", items: { type: "integer" }, description: "The numbers of the reported findings that match. Empty when none does." },
              reason: { type: "string", description: "One sentence." },
            },
          },
        },
      },
    },
  },
};

const JUDGE_SYSTEM = `You compare two lists of code review findings about the same pull request. For each expected finding, decide whether one of the reported findings describes the same underlying problem. Two findings match when a developer who fixed one would have fixed the other. The same symptom with a different cause is not a match, and neither is a different problem in the same lines. Wording, severity and line numbers may differ. A review sometimes splits one problem into two findings; list every reported finding that describes the expected problem or a part of it. Answer for every expected id by calling submit_matches.`;

type Chat = ReturnType<typeof createChat>;

async function match(evalCase: EvalCase, findings: Finding[], chat: Chat, judge: string): Promise<Record<string, number[]>> {
  const expected = evalCase.findings.filter((item) => item.label !== "unlabeled");
  if (!expected.length || !findings.length) return Object.fromEntries(expected.map((item) => [item.id, []]));
  const prompt = [
    `Pull request ${evalCase.repo}#${evalCase.pr}: ${evalCase.title}`,
    `Expected findings:\n${JSON.stringify(expected.map(({ id, what, file }) => ({ id, file, what })), null, 2)}`,
    `Reported findings:\n${JSON.stringify(findings.map((finding, number) => ({ number, file: finding.file, lines: `${finding.start_line}-${finding.end_line}`, title: finding.title, detail: finding.detail })), null, 2)}`,
  ].join("\n\n");
  const answer = await chat({
    model: judge, tools: [submitMatches], forceTool: "submit_matches", timeoutMs: 120_000, caller: "judge",
    messages: [{ role: "system", content: JUDGE_SYSTEM }, { role: "user", content: prompt }],
  });
  const submitted = JSON.parse(answer.tool_calls?.[0]?.function.arguments ?? "{}") as { matches?: unknown };
  // Some models hand the list in as a JSON string inside the arguments.
  let list = typeof submitted.matches === "string" ? JSON.parse(submitted.matches) as unknown : submitted.matches;
  if (list && typeof list === "object" && !Array.isArray(list)) list = (list as { matches?: unknown }).matches;
  if (!Array.isArray(list)) throw new Error(`the matching model answered without a list: ${JSON.stringify(submitted).slice(0, 200)}`);
  const entries = list as Array<{ id: string; findings?: unknown }>;
  return Object.fromEntries(expected.map((item) => {
    const indexes = entries.find((entry) => entry.id === item.id)?.findings;
    return [item.id, (Array.isArray(indexes) ? indexes : []).filter((index): index is number => Number.isInteger(index) && Boolean(findings[index as number]))];
  }));
}

async function readRun(evalCase: EvalCase, out: string, chat: Chat, judge: string): Promise<RunResult> {
  const empty: RunResult = { findings: [], fit: null, costUsd: 0, seconds: 0, matches: {} };
  try {
    const output = JSON.parse(await readFile(join(out, "findings.json"), "utf8")) as { usage?: { cost_usd?: number | null; time_in_ms?: number } };
    const details = JSON.parse(await readFile(join(out, "details.json"), "utf8")) as { findings: Finding[]; decided?: unknown[] };
    const fit = await readFile(join(out, "fit.json"), "utf8").then((text) => (JSON.parse(text) as { verdict: string }).verdict, () => null);
    const mergeVerdict = await readFile(join(out, "merge_verdict.json"), "utf8").then((text) => (JSON.parse(text) as { verdict: string }).verdict, () => null);
    const run = {
      ...empty, findings: details.findings, fit, mergeVerdict, costUsd: output.usage?.cost_usd ?? null, seconds: Math.round((output.usage?.time_in_ms ?? 0) / 1000),
      decided: Array.isArray(details.decided) ? details.decided.length : 0,
    };
    return { ...run, matches: await match(evalCase, details.findings, chat, judge) };
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Runs the jobs a few at a time. */
async function pool(jobs: Array<() => Promise<void>>, width: number): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, async () => {
    while (next < jobs.length) await jobs[next++]!();
  }));
}

const options = parseArguments(process.argv.slice(2));
const cases = await loadCases(options.cases, options.split);
if (!cases.length) throw new Error("no eval cases found in evals/cases or evals/private");
const endpoint = modelEndpoint();
const runRoot = join(root, "runs/evals", options.name);
const say = (message: string): void => console.error(`eval: ${message}`);

if (!options.scoreOnly) {
  say("building the image");
  await exec("docker", ["build", "--quiet", "--tag", IMAGE, root]);
  for (const evalCase of cases) await prepare(evalCase, join(runRoot, evalCase.id), options.noPrior);
  const jobs = cases.flatMap((evalCase) => Array.from({ length: options.runs }, (_, index) => async () => {
    say(`reviewing ${evalCase.id}, run ${index + 1}`);
    await review(evalCase, join(runRoot, evalCase.id), join(runRoot, evalCase.id, `run-${index + 1}`), options, endpoint);
  }));
  await pool(jobs, options.jobs);
}

const judgeUsage = emptyUsage();
const chat = createChat({ ...endpoint, effort: null, usage: judgeUsage });
const scores = [];
const raw: Record<string, RunResult[]> = {};
for (const evalCase of cases) {
  const directory = join(runRoot, evalCase.id);
  const runs = existsSync(directory) ? (await readdir(directory)).filter((name) => /^run-\d+$/.test(name)).sort() : [];
  // Earlier decided findings are scored in runs with and without them, so the two can be compared.
  const scored = withEarlierDecisions(evalCase);
  const results = await Promise.all(runs.map((run) => readRun(scored, join(directory, run), chat, options.judge)));
  for (const [index, result] of results.entries()) if (result.error) say(`${evalCase.id} ${runs[index]} left out: ${result.error}`);
  raw[evalCase.id] = results;
  scores.push(scoreCase(scored, results));
}

const withPrior = cases.some((evalCase) => evalCase.prior);
const settings = `Reviewer ${options.model}, matching by ${options.judge}, up to ${options.runs} run(s) per case.${withPrior ? ` Earlier decisions ${options.noPrior ? "left out" : "given to the reviewer"}.` : ""}`;
const report = renderReport(options.name, settings, scores, judgeUsage.costUsd);
await writeFile(join(runRoot, "report.md"), report);
await writeFile(join(runRoot, "results.json"), `${JSON.stringify(raw, null, 2)}\n`);
console.log(report);
say(`report written to runs/evals/${options.name}/report.md`);
