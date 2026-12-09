"use strict";

/**
 * Self-Evolution: cross-run adaptation (component-level).
 *
 * Proves that failure outcomes persisted by a prior run change the policy the
 * next run computes: KnowledgeStore -> analyzeFailurePatterns ->
 * recommendPolicy -> ObservationRecorder / FeedbackRecorder.
 *
 * Boundary: this suite does NOT call runPipeline and does NOT contact an LLM
 * provider. It verifies the evolution components and the artifacts they write,
 * not a full mock-provider Run A -> Run B pipeline execution.
 */

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { KnowledgeStore } = require("../../../src/evolution/knowledge");
const { analyzeFailurePatterns, categorizeFailure } = require("../../../src/evolution/analyzer");
const { recommendPolicy } = require("../../../src/evolution/policy");
const { ObservationRecorder } = require("../../../src/evolution/observation");
const { FeedbackRecorder } = require("../../../src/evolution/feedback");

const BASE_POLICY = { max_cycles: 3, timeout_sec: 600, max_retries: 3 };

// recommendPolicy only raises max_cycles at >= 3 test failures, so a single
// seeded failure would leave the policy unchanged and prove nothing.
function recordTestFailures(store, project, count) {
  for (let i = 1; i <= count; i++) {
    store.record({
      project, goal: "Fix add() function", status: "failure",
      cycles: 3, total_tokens: 1200, total_cost: 0.005,
      duration_ms: 8000, files_changed: 1, failure_category: "test",
      summary: `Cycle ${i}: test assertion failed`,
    });
  }
}

describe("Self-Evolution: cross-run adaptation", () => {
  let tmpRoot;
  let knowledgePath;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minitok-evo-e2e-"));
    knowledgePath = path.join(tmpRoot, "outcomes.json");
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("Run A persists failures, observation JSONL and a feedback artifact", () => {
    const store = new KnowledgeStore(knowledgePath);
    recordTestFailures(store, tmpRoot, 3);
    assert.strictEqual(store.size, 3);

    const { patterns } = analyzeFailurePatterns(store.getAll());
    const testPattern = patterns.find(p => p.category === "test");
    assert.ok(testPattern, "test failure pattern must be detected");
    assert.strictEqual(testPattern.count, 3);

    const obs = new ObservationRecorder(tmpRoot, "run-a-001");
    obs.initialize();
    obs.append({ cycle: 3, stage: "run_complete", action: "outcome_recorded", status: "failure" });
    assert.strictEqual(obs.count, 1);
    assert.ok(fs.existsSync(obs.runFilePath));
    assert.ok(fs.existsSync(obs.latestFilePath));

    const { recommended, reasons } = recommendPolicy(patterns, BASE_POLICY);
    const fb = new FeedbackRecorder(tmpRoot);
    const fbPath = fb.record({
      run_id: "run-a-001", status: "failure", failure_category: "test",
      failure_stage: "verification_failed", summary: "3 test failures in 3 cycles",
      repair_action: reasons.length > 0 ? reasons.join("; ") : null,
      applied_to_next_run: false, patterns,
      policy_recommendation: { recommended, reasons },
      observation_file: obs.runFilePath, observation_hash: obs.hash(),
    });
    assert.ok(fs.existsSync(fbPath));
    const saved = JSON.parse(fs.readFileSync(fbPath, "utf8"));
    assert.strictEqual(saved.applied_to_next_run, false);
    assert.strictEqual(saved.policy_recommendation.recommended.max_cycles, 4);
  });

  it("Run B adapts max_cycles from Run A failures and records the snapshot", () => {
    const store = new KnowledgeStore(knowledgePath);
    recordTestFailures(store, tmpRoot, 3);

    const { patterns } = analyzeFailurePatterns(store.recent(20));
    const { recommended: adaptedPolicy, reasons } = recommendPolicy(patterns, BASE_POLICY);

    assert.ok(reasons.length > 0, "adaptation must produce reasons");
    assert.ok(adaptedPolicy.max_cycles > BASE_POLICY.max_cycles,
      `max_cycles must increase: ${adaptedPolicy.max_cycles} > ${BASE_POLICY.max_cycles}`);

    const obs = new ObservationRecorder(tmpRoot, "run-b-002");
    obs.initialize();
    obs.append({
      cycle: 0, stage: "adaptation", action: "policy_adjusted",
      base_policy: BASE_POLICY, adapted_policy: adaptedPolicy, reasons, status: "ok",
    });
    obs.append({ cycle: 1, stage: "plan", action: "model_response", status: "ok" });
    obs.append({ cycle: 1, stage: "work", action: "model_response", status: "ok" });
    obs.append({ cycle: 1, stage: "verification", action: "gate_result", status: "ok" });
    obs.append({ cycle: 1, stage: "review", action: "model_response", status: "ok" });

    store.record({
      project: tmpRoot, goal: "Fix add() function", status: "success",
      cycles: adaptedPolicy.max_cycles, total_tokens: 1500, total_cost: 0.006,
      duration_ms: 10000, files_changed: 1,
      summary: "Run B succeeded with adapted policy",
      policy_snapshot: { base: BASE_POLICY, applied: adaptedPolicy, reasons },
    });
    assert.strictEqual(store.size, 4);

    const fb = new FeedbackRecorder(tmpRoot);
    const fbPath = fb.record({
      run_id: "run-b-002", status: "success", failure_category: null,
      failure_stage: null,
      summary: `Succeeded in ${adaptedPolicy.max_cycles} cycles (adapted from ${BASE_POLICY.max_cycles})`,
      repair_action: null, applied_to_next_run: false, patterns: [],
      policy_recommendation: { recommended: adaptedPolicy, reasons: [] },
      observation_file: obs.runFilePath, observation_hash: obs.hash(),
    });
    assert.ok(fs.existsSync(fbPath));
    const latestFb = fb.latest();
    assert.ok(latestFb, "latest feedback must exist");
    assert.strictEqual(latestFb.run_id, "run-b-002");
    assert.strictEqual(latestFb.status, "success");

    const lines = fs.readFileSync(obs.runFilePath, "utf8").trim().split("\n");
    assert.strictEqual(lines.length, 5);
    for (const line of lines) {
      const record = JSON.parse(line);
      assert.strictEqual(record.run_id, "run-b-002");
      assert.ok(record.ts);
      assert.ok(record.stage);
    }
    const adaptation = JSON.parse(lines[0]);
    assert.strictEqual(adaptation.stage, "adaptation");
    assert.strictEqual(adaptation.action, "policy_adjusted");
    assert.ok(adaptation.reasons.length > 0);
    assert.ok(adaptation.adapted_policy.max_cycles > adaptation.base_policy.max_cycles);
  });

  it("Run B outcome carries a policy_snapshot that Run A lacks", () => {
    const store = new KnowledgeStore(knowledgePath);
    recordTestFailures(store, tmpRoot, 3);

    const { patterns } = analyzeFailurePatterns(store.recent(20));
    const { recommended: adaptedPolicy, reasons } = recommendPolicy(patterns, BASE_POLICY);
    assert.ok(reasons.length > 0, "adaptation must produce reasons");

    store.record({
      project: tmpRoot, goal: "Fix add() function", status: "success",
      cycles: adaptedPolicy.max_cycles, total_tokens: 1500, total_cost: 0.006,
      duration_ms: 10000, files_changed: 1,
      summary: "succeeded with adapted policy",
      policy_snapshot: { base: BASE_POLICY, applied: adaptedPolicy, reasons },
    });

    const all = store.getAll();
    const runB = all.find(o => o.policy_snapshot);
    assert.ok(runB, "Run B must carry policy_snapshot");
    assert.ok(runB.policy_snapshot.applied.max_cycles > runB.policy_snapshot.base.max_cycles);
    assert.ok(runB.policy_snapshot.reasons.length > 0);

    const runA = all.find(o => !o.policy_snapshot);
    assert.ok(runA, "Run A exists without policy_snapshot");
    assert.strictEqual(runA.cycles, 3);
    assert.notStrictEqual(runB.cycles, runA.cycles, "Run B cycle budget must differ from Run A");
  });

  it("categorizeFailure classifies representative failure messages", () => {
    assert.strictEqual(categorizeFailure("AssertionError: expected 5 to equal 3"), "test");
    assert.strictEqual(categorizeFailure("timeout: operation timed out after 30s"), "timeout");
    assert.strictEqual(categorizeFailure("429 rate limit exceeded"), "api_error");
    assert.strictEqual(categorizeFailure("tsc error TS2345: incompatible type"), "type_error");
    assert.strictEqual(categorizeFailure("eslint: no-unused-vars"), "lint");
    assert.strictEqual(categorizeFailure("cannot find module './utils'"), "import");
    assert.strictEqual(categorizeFailure("SyntaxError: unexpected token"), "syntax");
  });

  it("timeout failures raise timeout_sec", () => {
    const patterns = [{ category: "timeout", count: 3, last_occurrence: new Date().toISOString() }];
    const { recommended, reasons } = recommendPolicy(patterns, BASE_POLICY);
    assert.ok(recommended.timeout_sec > BASE_POLICY.timeout_sec);
    assert.ok(reasons.some(r => r.toLowerCase().includes("timeout")));
  });

  it("api_error failures raise max_retries", () => {
    const patterns = [{ category: "api_error", count: 2, last_occurrence: new Date().toISOString() }];
    const { recommended, reasons } = recommendPolicy(patterns, BASE_POLICY);
    assert.ok(recommended.max_retries > BASE_POLICY.max_retries);
    assert.ok(reasons.some(r => r.toLowerCase().includes("retries")));
  });
});
