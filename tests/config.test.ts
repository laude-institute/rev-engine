import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MODEL, describeSettings, loadConfig } from "../src/config.ts";

const BASE = {
  RB_NWO: "owner/repo",
  RB_PR_NUMBER: "1938",
  RB_BASE: "a".repeat(40),
  RB_HEAD: "b".repeat(40),
  RB_OUT: "/work/out/findings.json",
  RB_MODEL_BASE_URL: "https://models.example.test/v1",
  MODEL_API_KEY: "test-key",
};

test("applies defaults when only the contract variables are set", () => {
  const config = loadConfig(BASE);
  assert.equal(config.prNumber, 1938);
  assert.equal(config.agent, "rev-engine-prime");
  assert.equal(config.repoDir, "/work/repo");
  assert.deepEqual(config.endpoint, { baseUrl: "https://models.example.test/v1", apiKey: "test-key", api: "chat", extraBody: {}, extraBodyByModel: {} });
  assert.deepEqual(config.models, [DEFAULT_MODEL]);
  assert.equal(config.verifierModel, DEFAULT_MODEL);
  assert.equal(config.verify, "lenient");
  assert.equal(config.budgetMs, 780_000);
  assert.equal(config.minSeverity, "low");
  assert.equal(config.fitModel, null);
  assert.equal(config.detailsOutPath, null);
  assert.equal(loadConfig({ ...BASE, RB_DETAILS_OUT: "/work/out/details.json" }).detailsOutPath, "/work/out/details.json");
});

test("reads the minimum severity and the fit model", () => {
  const config = loadConfig({ ...BASE, RB_CONFIG_MIN_SEVERITY: "high", RB_CONFIG_FIT: "vendor/fit" });
  assert.equal(config.minSeverity, "high");
  assert.equal(config.fitModel, "vendor/fit");
  assert.equal(config.fitOutPath, "/work/out/fit.json");
  assert.ok(describeSettings(config).includes("min_severity=high fit=vendor/fit"));
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_MIN_SEVERITY: "urgent" }), /RB_CONFIG_MIN_SEVERITY/);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_MODE: "robot" }), /RB_CONFIG_MODE/);
  assert.equal(loadConfig({ ...BASE, RB_CONFIG_MODE: "agent", RB_CONFIG_MAX_FINDINGS: "30" }).maxFindings, 30);
});

test("checks rejected findings again only when asked, from a given severity", () => {
  assert.equal(loadConfig(BASE).recheck, null);
  assert.ok(!describeSettings(loadConfig(BASE)).includes("recheck"), "the settings line of a run without it is unchanged");
  const config = loadConfig({ ...BASE, RB_CONFIG_RECHECK: "medium" });
  assert.equal(config.recheck, "medium");
  assert.ok(describeSettings(config).includes("verify=lenient recheck=medium second_look="));
  assert.equal(loadConfig({ ...BASE, RB_CONFIG_RECHECK: "off" }).recheck, null);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_RECHECK: "on" }), /RB_CONFIG_RECHECK/);
});

test("retries an empty review unless told not to", () => {
  assert.equal(loadConfig(BASE).retryEmpty, true);
  const config = loadConfig({ ...BASE, RB_CONFIG_RETRY_EMPTY: "off" });
  assert.equal(config.retryEmpty, false);
  assert.ok(describeSettings(config).includes("retry_empty=off"));
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_RETRY_EMPTY: "twice" }), /RB_CONFIG_RETRY_EMPTY/);
});

test("reads the reviewer settings from RB_CONFIG variables", () => {
  const config = loadConfig({
    ...BASE,
    RB_AGENT: "registered-name",
    RB_MODEL_BASE_URL: "https://example.com/v1/",
    RB_CONFIG_MODEL: "vendor/one, vendor/two",
    RB_CONFIG_VERIFIER: "vendor/three",
    RB_CONFIG_VERIFY: "strict",
    RB_CONFIG_EFFORT: "high",
    RB_CONFIG_VERIFIER_EFFORT: "low",
    RB_CONFIG_MAX_FINDINGS: "10",
    RB_CONFIG_TIME_BUDGET: "600",
  });
  assert.equal(config.agent, "registered-name");
  assert.equal(config.endpoint!.baseUrl, "https://example.com/v1");
  assert.deepEqual(config.models, ["vendor/one", "vendor/two"]);
  assert.equal(config.verifierModel, "vendor/three");
  assert.equal(config.verifierEffort, "low");
  assert.equal(loadConfig(BASE).verifierEffort, null);
  const settings = describeSettings(config);
  for (const value of ["vendor/one,vendor/two", "vendor/three", "strict", "effort=high", "verifier_effort=low", "10", "600"]) assert.ok(settings.includes(value), value);
  assert.ok(!describeSettings(loadConfig(BASE)).includes("verifier_effort"));
  assert.ok(!settings.includes("test-key"));
});

test("rejects missing or malformed inputs", () => {
  assert.throws(() => loadConfig({ ...BASE, RB_HEAD: "abc123" }), /RB_HEAD is not a 40-character commit SHA/);
  assert.throws(() => loadConfig({ ...BASE, MODEL_API_KEY: "" }), /missing MODEL_API_KEY/);
  assert.throws(() => loadConfig({ ...BASE, RB_PR_NUMBER: "abc" }), /RB_PR_NUMBER/);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_VERIFY: "maybe" }), /RB_CONFIG_VERIFY/);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_MAX_FINDINGS: "0" }), /RB_CONFIG_MAX_FINDINGS/);
});

test("a seat may name one focus after its model", () => {
  const config = loadConfig({ ...BASE, RB_CONFIG_MODEL: "vendor/one, vendor/two@tests ,vendor/two@maintainability" });
  assert.deepEqual(config.models, ["vendor/one", "vendor/two", "vendor/two"]);
  assert.deepEqual(config.focuses, [null, "tests", "maintainability"]);
  assert.equal(config.verifierModel, "vendor/one");
  assert.ok(describeSettings(config).includes("model=vendor/one,vendor/two@tests,vendor/two@maintainability"));
  assert.deepEqual(loadConfig(BASE).focuses, [null]);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_MODEL: "vendor/one@speling" }), /unknown focus "speling"/);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_MODEL: "@tests" }), /seat with no model/);
});

test("turns on the swarm prototype, but not together with the naive baseline", () => {
  const config = loadConfig({ ...BASE, RB_CONFIG_SWARM: "on" });
  assert.equal(config.swarm, true);
  assert.ok(describeSettings(config).startsWith("swarm=on model="));
  assert.equal(loadConfig(BASE).swarm, false);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_SWARM: "yes" }), /RB_CONFIG_SWARM/);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_SWARM: "on", RB_CONFIG_NAIVE: "on" }), /cannot both be on/);
});

test("the claude-code engine takes a Claude Code login and Claude models only", () => {
  const { MODEL_API_KEY: _key, RB_MODEL_BASE_URL: _url, ...contract } = BASE;
  const CLAUDE = { ...contract, RB_CONFIG_ENGINE: "claude-code", RB_CONFIG_MODEL: "anthropic/claude-opus-5.5,opus@tests", CLAUDE_CODE_OAUTH_TOKEN: "token" };
  const config = loadConfig({ ...CLAUDE, RB_CONFIG_EFFORT: "xhigh", RB_CONFIG_FIT: "sonnet" });
  assert.equal(config.engine, "claude-code");
  assert.equal(config.endpoint, null);
  assert.deepEqual(config.models, ["anthropic/claude-opus-5.5", "opus"]);
  assert.ok(describeSettings(config).startsWith("engine=claude-code model=anthropic/claude-opus-5.5,opus@tests "));
  assert.equal(loadConfig(BASE).engine, "api");
  const { CLAUDE_CODE_OAUTH_TOKEN: _token, ...noLogin } = CLAUDE;
  assert.equal(loadConfig({ ...noLogin, ANTHROPIC_API_KEY: "key" }).engine, "claude-code");

  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_ENGINE: "codex" }), /RB_CONFIG_ENGINE must be api or claude-code/);
  assert.equal(loadConfig({ ...noLogin, ANTHROPIC_API_KEY: "key" }).claudeLogin, "api-key");
  assert.equal(config.claudeLogin, "token");
  // With neither set, claude uses its own CLI login.
  assert.equal(loadConfig(noLogin).claudeLogin, "cli");
  assert.equal(loadConfig(BASE).claudeLogin, null);
  const { RB_CONFIG_MODEL: _model, ...noModel } = CLAUDE;
  assert.throws(() => loadConfig(noModel), /needs RB_CONFIG_MODEL set to a Claude model/);
  assert.throws(() => loadConfig({ ...CLAUDE, RB_CONFIG_MODEL: "opus,openai/gpt-6-luna" }), /Claude models only, not openai\/gpt-6-luna/);
  for (const name of ["RB_CONFIG_VERIFIER", "RB_CONFIG_FOLLOW_UP", "RB_CONFIG_FIT", "RB_CONFIG_FIXES", "RB_CONFIG_MERGE_VERDICT"]) {
    assert.throws(() => loadConfig({ ...CLAUDE, [name]: "vendor/other" }), /Claude models only, not vendor\/other/, name);
  }
  assert.throws(() => loadConfig({ ...CLAUDE, RB_CONFIG_EFFORT: "minimal" }), /RB_CONFIG_EFFORT to be one of low, medium, high, xhigh, max/);
  assert.throws(() => loadConfig({ ...CLAUDE, RB_CONFIG_VERIFIER_EFFORT: "minimal" }), /RB_CONFIG_VERIFIER_EFFORT to be one of low, medium, high, xhigh, max/);
  assert.equal(loadConfig({ ...CLAUDE, RB_TRANSCRIPT_OUT: "/work/out/transcript.json" }).transcriptOutPath, "/work/out/transcript.json");
  assert.equal(describeSettings(loadConfig({ ...CLAUDE, RB_CONFIG_NAIVE: "on" })), "naive=on model=anthropic/claude-opus-5.5 mode=human max_findings=25 time_budget=780 engine=claude-code");
  assert.throws(() => loadConfig({ ...CLAUDE, RB_CONFIG_SWARM: "on" }), /does not support RB_CONFIG_SWARM/);
});

test("the model API is any OpenAI-compatible endpoint, named by its settings alone", () => {
  const { MODEL_API_KEY: _key, RB_MODEL_BASE_URL: _url, ...contract } = BASE;
  assert.throws(() => loadConfig({ ...contract, MODEL_API_KEY: "k" }), /missing RB_MODEL_BASE_URL/);
  assert.throws(() => loadConfig({ ...contract, RB_MODEL_BASE_URL: "https://example.test/v1" }), /missing MODEL_API_KEY/);
  // The older key name still works for OpenRouter only.
  assert.equal(loadConfig({ ...contract, RB_MODEL_BASE_URL: "https://openrouter.ai/api/v1/", OPENROUTER_API_KEY: "old" }).endpoint!.apiKey, "old");
  const config = loadConfig({ ...BASE, RB_MODEL_API: "responses", RB_MODEL_EXTRA_BODY: '{"usage":{"include":true}}' });
  assert.equal(config.endpoint!.api, "responses");
  assert.deepEqual(config.endpoint!.extraBody, { usage: { include: true } });
  assert.throws(() => loadConfig({ ...BASE, RB_MODEL_API: "completions" }), /RB_MODEL_API must be chat, responses or auto/);
  assert.throws(() => loadConfig({ ...BASE, RB_MODEL_EXTRA_BODY: "{" }), /RB_MODEL_EXTRA_BODY is not JSON/);
  assert.throws(() => loadConfig({ ...BASE, RB_MODEL_EXTRA_BODY: "[1]" }), /RB_MODEL_EXTRA_BODY must be a JSON object/);
  for (const url of ["example.test/v1", "ftp://example.test", "not a url"]) {
    assert.throws(() => loadConfig({ ...BASE, RB_MODEL_BASE_URL: url }), /RB_MODEL_BASE_URL must be an http or https URL/, url);
  }
});

test("the claude-code engine falls back to another OpenAI-compatible endpoint", () => {
  const { MODEL_API_KEY: _key, RB_MODEL_BASE_URL: _url, ...contract } = BASE;
  const CLAUDE = { ...contract, RB_CONFIG_ENGINE: "claude-code", RB_CONFIG_MODEL: "opus" };
  const FALLBACK = { RB_CONFIG_FALLBACK: "vendor/fallback", RB_FALLBACK_BASE_URL: "https://fallback.example.test/v1/", FALLBACK_API_KEY: "fb" };
  assert.equal(loadConfig(CLAUDE).fallback, null);
  assert.equal(loadConfig({ ...CLAUDE, RB_CONFIG_FALLBACK: "off" }).fallback, null);
  const config = loadConfig({ ...CLAUDE, ...FALLBACK });
  assert.deepEqual(config.fallback, { model: "vendor/fallback", baseUrl: "https://fallback.example.test/v1", apiKey: "fb", api: "chat", extraBody: {}, extraBodyByModel: {} });
  assert.match(describeSettings(config), /^engine=claude-code fallback=vendor\/fallback model=opus /);
  const { RB_FALLBACK_BASE_URL: _fallbackUrl, ...noUrl } = FALLBACK;
  assert.throws(() => loadConfig({ ...CLAUDE, ...noUrl }), /RB_CONFIG_FALLBACK: missing RB_FALLBACK_BASE_URL/);
  // The reviewer's own key is not the fallback's.
  assert.throws(() => loadConfig({ ...CLAUDE, ...FALLBACK, FALLBACK_API_KEY: "", MODEL_API_KEY: "k" }), /RB_CONFIG_FALLBACK: missing FALLBACK_API_KEY/);
  assert.throws(() => loadConfig({ ...CLAUDE, ...FALLBACK, RB_FALLBACK_BASE_URL: "not a url" }), /RB_FALLBACK_BASE_URL must be an http or https URL/);
  assert.throws(() => loadConfig({ ...BASE, ...FALLBACK }), /needs RB_CONFIG_ENGINE=claude-code/);
});

test("fixes are written only when a model is named for them", () => {
  assert.equal(loadConfig(BASE).fixModel, null);
  assert.equal(loadConfig({ ...BASE, RB_CONFIG_FIXES: " vendor/fixer " }).fixModel, "vendor/fixer");
});

test("a merge verdict is asked for only when a model is named for it", () => {
  const off = loadConfig(BASE);
  assert.equal(off.mergeVerdictModel, null);
  assert.ok(describeSettings(off).includes("fixes=off merge_verdict=off"));
  const on = loadConfig({ ...BASE, RB_CONFIG_MERGE_VERDICT: " vendor/judge " });
  assert.equal(on.mergeVerdictModel, "vendor/judge");
  assert.equal(on.mergeVerdictOutPath, "/work/out/merge_verdict.json");
  assert.ok(describeSettings(on).includes("merge_verdict=vendor/judge"));
});

test("Claude Code rejects incompatible bare model names in every pass", () => {
  const env = { ...BASE, RB_CONFIG_ENGINE: "claude-code", RB_CONFIG_MODEL: "opus", CLAUDE_CODE_OAUTH_TOKEN: "token" };
  for (const name of ["RB_CONFIG_MODEL", "RB_CONFIG_VERIFIER", "RB_CONFIG_FOLLOW_UP", "RB_CONFIG_FIT", "RB_CONFIG_FIXES", "RB_CONFIG_MERGE_VERDICT"]) {
    assert.throws(() => loadConfig({ ...env, [name]: "gpt-6-luna" }), /Claude models only/, name);
  }
  for (const model of ["opus", "sonnet", "haiku", "default", "best", "fable", "opusplan", "opus[1m]", "claude-sonnet-4-6", "anthropic/claude-opus-5.5"]) {
    assert.equal(loadConfig({ ...env, RB_CONFIG_MODEL: model }).models[0], model);
  }
});

test("OpenRouter API reviews stay on that endpoint despite unrelated Claude login and fallback credentials", () => {
  const config = loadConfig({ ...BASE, RB_MODEL_BASE_URL: "https://openrouter.ai/api/v1", ANTHROPIC_API_KEY: "synthetic-anthropic", CLAUDE_CODE_OAUTH_TOKEN: "synthetic-login", FALLBACK_API_KEY: "synthetic-fallback", RB_FALLBACK_BASE_URL: "https://fallback.example.test/v1" });
  assert.equal(config.engine, "api");
  assert.equal(config.endpoint!.baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(config.fallback, null);
});

test("reviews ask for every missing test unless a focused test scope is set", () => {
  assert.equal(loadConfig(BASE).tests, "thorough");
  assert.ok(!describeSettings(loadConfig(BASE)).includes("tests="), "the settings line of a run without it is unchanged");
  const config = loadConfig({ ...BASE, RB_CONFIG_TESTS: "focused" });
  assert.equal(config.tests, "focused");
  assert.match(describeSettings(config), /tests=focused/);
  assert.throws(() => loadConfig({ ...BASE, RB_CONFIG_TESTS: "some" }), /RB_CONFIG_TESTS/);
});
