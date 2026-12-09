"use strict";

/**
 * Autonomous loop — orchestrates plan → implement → verify → iterate.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const providerModule = require("../llm/provider");
const { loadConfig, resolveProviderName } = require("../config/loader");
const { normalizeProvider } = require("../auth/aliases");
const { intel } = require("./intel");
const { plan } = require("./planner");
const { implement, applyChanges, DEFAULT_BLOCKED_EXTENSIONS } = require("./implementer");
const { verify } = require("./verifier");
const { verifyCommandAsync } = require("./check");
const { buildRepairTask } = require("./repair");
const { writeContract, writeContextManifest, readContract } = require("../state/contracts");
const { recordRunEvidence, createCycleEvidence, fileHashEntries, sha256, updateCycleEvidence } = require("../run-evidence");
const { createTerminalResult } = require("../goal/failure");
const { generateNextTask } = require("./next_task");
const { withTranscriptRecording } = require("./transcript");
const { compactText, DEFAULT_CONTEXT_BUDGET_CHARS } = require("../context/compaction");
const { KnowledgeStore } = require("../evolution/knowledge");
const { analyzeFailurePatterns, FailureAnalyzer } = require("../evolution/analyzer");
const { recommendPolicy, EscalationEngine } = require("../evolution/policy");
const { uploadEvolutionOutcome } = require("../evolution/upload");
const { ObservationRecorder } = require("../evolution/observation");
const { FeedbackRecorder } = require("../evolution/feedback");
const { authorizeEntitlement } = require("../entitlement/policy");
const { consumeTrialRun } = require("../entitlement/online");
const { EntitlementStore } = require("../entitlement/store");
const { ALLOWED_FIELDS } = require("../evolution/sanitize");
const { findEscalationModel } = require("../llm/models");
const { resolveServerUrl } = require("../cli/commands/server-config");
const { PREAUTHORIZED } = require("./authorization");
const git = require("../git/operations");
const readline = require("readline");
const os = require("os");

const INSTALLATION_TOKEN_DEFAULT = path.join(os.homedir(), ".minitok", "entitlement", "installation-token.json");

/**
 * Read the stored installation token (from minitok activate).
 * @param {object} [options]
 * @param {string} [options.entitlementDir] - Override entitlement directory
 * @returns {{ token: string, serverUrl: string } | null}
 */
function _loadUploadCredentials(options = {}) {
  try {
    const tokenFile = options.entitlementDir
      ? path.join(options.entitlementDir, "installation-token.json")
      : INSTALLATION_TOKEN_DEFAULT;
    const data = fs.readFileSync(tokenFile, "utf-8");
    const parsed = JSON.parse(data);
    if (!parsed.token || typeof parsed.token !== "string") return null;
    const serverUrl = resolveServerUrl();
    return { token: parsed.token, serverUrl };
  } catch {
    return null;
  }
}

/**
 * Restore the signal listeners that existed before a run.
 *
 * The handlers registered by the caller (both GUIs install SIGINT/SIGTERM
 * handlers before calling into the pipeline) were never removed, so re-adding
 * the snapshot produced a duplicate of every existing handler. Worse, each run
 * snapshotted the duplicates of the previous run, so the listener count doubled
 * per run (2, 4, 8, 16, ...): MaxListenersExceededWarning at the fourth task and
 * every handler running 2^N times on Ctrl+C. Normalize to the original multiset
 * instead of appending.
 */
function restoreSignalListeners(event, original, added) {
  process.removeListener(event, added);
  const pending = new Map();
  for (const handler of original) pending.set(handler, (pending.get(handler) || 0) + 1);
  for (const handler of process.listeners(event)) {
    const remaining = pending.get(handler) || 0;
    if (remaining === 0) process.removeListener(event, handler);
    else pending.set(handler, remaining - 1);
  }
  for (const [handler, missing] of pending) for (let i = 0; i < missing; i += 1) process.on(event, handler);
}

function getRepoContext(repoRoot, maxFiles = 50) {
  const lines = [];
  lines.push(`Repository: ${repoRoot}`);
  lines.push(`Branch: ${git.currentBranch(repoRoot) || "unknown"}`);
  lines.push(`Commit: ${git.headCommit(repoRoot) || "unknown"}`);
  lines.push(`Files: ${git.fileCount(repoRoot)}`);
  const recent = git.logRecent(repoRoot, 5);
  if (recent) lines.push(`Recent:\n${recent}`);

  // Read key files
  const keyFiles = ["package.json", "pyproject.toml", "README.md", "minitok.yml", "Cargo.toml", "go.mod"];
  for (const f of keyFiles) {
    const fp = path.join(repoRoot, f);
    if (fs.existsSync(fp)) {
      try {
        const content = fs.readFileSync(fp, "utf-8").slice(0, 2000);
        lines.push(`\n--- ${f} ---\n${content}`);
      } catch {}
    }
  }
  return lines.join("\n");
}

function compactContext(repoContext, budgetChars) {
  const result = compactText(repoContext, { budget_chars: budgetChars });
  if (result.compacted) {
    console.log(`  Context compacted: ${result.original_chars} -> ${result.final_chars} chars`);
  }
  return result.text;
}

function buildRoleOptions(role = {}, signal, timeoutMs) {
  const roleOptions = { model: role.model, signal };
  // A role budget travels with the request so the provider bounds its HTTP call
  // by it instead of the fixed default (see fetchWithTimeout).
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) roleOptions.timeout_ms = Number(timeoutMs);
  if (role.reasoning) {
    roleOptions.reasoning_effort = role.reasoning;
    roleOptions.thinking = role.reasoning;
  }
  if (role.thinking !== undefined) roleOptions.thinking = role.thinking;
  if (role.effort) roleOptions.effort = role.effort;
  if (role.thinking_budget) {
    roleOptions.thinking_budget = role.thinking_budget;
    roleOptions.thinking = { enabled: true, budget_tokens: role.thinking_budget };
  }
  return roleOptions;
}

function approvalRequest(changesResult, opts, now = Date.now()) {
  const timeout = Number(opts.approvalTimeoutMs) || 30 * 60 * 1000;
  return {
    type: "approval_request",
    run_id: opts.runId || null,
    nonce: crypto.randomBytes(24).toString("hex"),
    expires_at: now + timeout,
    files: (changesResult.changes || []).map(change => ({ action: change.action, file: change.file, digest: crypto.createHash("sha256").update(JSON.stringify(change)).digest("hex") })),
  };
}

function writeApprovalRequest(file, request) {
  const target = path.resolve(file);
  const temporary = `${target}.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  const payload = `${JSON.stringify(request)}\n`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, payload, { encoding: "utf8" });
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}

function validateApprovalResponse(response, request, now = Date.now()) {
  if (!request || request.type !== "approval_request" || typeof request.nonce !== "string" || (typeof request.run_id !== "string" && request.run_id !== null) || !Number.isFinite(request.expires_at)) return false;
  if (!response || typeof response !== "object" || Array.isArray(response)) return false;
  if (Object.keys(response).some(key => !["decision", "nonce", "run_id"].includes(key))) return false;
  if (response.decision !== "approve" && response.decision !== "reject") return false;
  if (typeof response.nonce !== "string" || response.nonce !== request.nonce) return false;
  if (response.run_id !== request.run_id) return false;
  if (now >= request.expires_at) return false;
  return true;
}

/**
 * Prompt user for confirmation of file changes.
 * Returns true if accepted, false if rejected.
 */
async function promptConfirmation(changesResult, opts) {
  if (opts.dryRun) return true;

  // --auto-accept is an explicit "do not wait for a human" instruction, so it has
  // to win over --approval-file. With the opposite order the combination waited
  // out the approval timeout (30 minutes by default) and then rejected every
  // change, which is exactly what the extension's autoApprove setting produced:
  // it passes both flags. The precedence is announced so the ignored file is
  // never a silent surprise.
  if (opts.autoAccept === true && opts.allowAutoAccept !== false) {
    if (opts.approvalFile) console.error("[warn] --auto-accept takes precedence over --approval-file; no approval request will be written.");
    return true;
  }

  if (opts.approvalFile) {
    const approvalPath = path.resolve(opts.approvalFile);
    // The approval file belongs to the workspace the operator launched the run
    // for, which is NOT always `repoRoot`: an isolated run executes inside a
    // disposable clone, so `repoRoot` is the clone. Validating the request path
    // against the clone rejected every path the CLI, the editor sidebar, the TUI
    // GUI and the MCP tools had been told to watch
    // (`<workspace>/.minitok/...`), so `minitok run --approval-file` failed
    // outright whenever isolation was in play. `approvalRoot` carries the
    // operator-visible workspace through that hop.
    const workspaceRoot = path.resolve(opts.approvalRoot || opts.repoRoot || process.cwd());
    const allowedRoot = path.join(workspaceRoot, ".minitok");
    const normalized = process.platform === "win32" ? approvalPath.toLowerCase() : approvalPath;
    const normalizedRoot = process.platform === "win32" ? allowedRoot.toLowerCase() : allowedRoot;
    if (!(normalized === normalizedRoot || normalized.startsWith(`${normalizedRoot}${path.sep}`))) throw new Error("approval_file must be under workspace/.minitok");
    const responsePath = `${approvalPath}.response`;
    const request = approvalRequest(changesResult, opts);
    fs.mkdirSync(path.dirname(approvalPath), { recursive: true });
    try { fs.rmSync(responsePath, { force: true }); } catch {}
    writeApprovalRequest(approvalPath, request);
    console.log(`MINITOK_APPROVAL_REQUEST ${JSON.stringify(request)}`);
    const deadline = Date.now() + (Number(opts.approvalTimeoutMs) || 30 * 60 * 1000);
    while (Date.now() < deadline) {
      // Honour cancellation. Without this the poll ignored :cancel / run_cancel /
      // SIGINT and kept the run (plus its MCP slot and diverted stdout) alive for
      // the whole timeout — 30 minutes by default.
      if (opts.signal?.aborted) {
        try { fs.rmSync(approvalPath, { force: true }); } catch {}
        return false;
      }
      try {
        const response = JSON.parse(fs.readFileSync(responsePath, "utf8"));
        if (!validateApprovalResponse(response, request)) {
          try { fs.rmSync(responsePath, { force: true }); } catch {}
          continue;
        }
        fs.rmSync(responsePath, { force: true });
        fs.rmSync(approvalPath, { force: true });
        return response.decision === "approve";
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    try { fs.rmSync(approvalPath, { force: true }); } catch {}
    return false;
  }

  const changes = changesResult.changes || [];
  if (changes.length === 0) return true;

  if (!process.stdin.isTTY) {
    console.error("No TTY detected. Refusing to accept file changes without --auto-accept.");
    return false;
  }

  // Display changes to user
  console.log("\nProposed file changes:");
  for (const c of changes) {
    console.log(`   ${c.action}: ${c.file}`);
  }
  console.log("");

  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question("   Accept these changes? [y/N] ", (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
    });
  });
}

/**
 * Derive a run's outcome from its cycles.
 *
 * `success` follows the FINAL cycle: a run whose last cycle was rejected is not a
 * success, even when an earlier cycle was approved. Goal-directed runs keep going
 * after an approval, so an APPROVE followed by a REJECT used to be reported as a
 * success in the contract, the process exit code and the evolution record while
 * the change set had not been delivered at all.
 *
 * `approved` records that at least one cycle reached APPROVE. It stays separate
 * from `success` because it is what the caller needs to tell "nothing worked"
 * from "paid work exists but the final review refused it" (the diff is preserved
 * at `.minitok/last-run.patch` instead of being merged).
 *
 * @param {Array<{status?: string, evidence?: {status?: string}}>} cycles
 * @returns {{ success: boolean, approved: boolean, last_cycle_status: string | null }}
 */
function summarizeRunOutcome(cycles) {
  const list = Array.isArray(cycles) ? cycles : [];
  const lastCycleStatus = list.length > 0 ? list[list.length - 1]?.status ?? null : null;
  const lastEvidenceStatus = list.at(-1)?.evidence?.status;
  const evidenceFailure = ["model_output_invalid", "implementation_invalid", "implementation_apply_failed", "verification_failed", "review_rejected", "merge_failed"].includes(lastEvidenceStatus);
  return {
    success: lastCycleStatus === "APPROVE" && !evidenceFailure,
    approved: list.some(cycle => cycle?.status === "APPROVE"),
    last_cycle_status: lastCycleStatus,
  };
}

async function runPipelineInWorkspace(task, opts = {}) {
  const startTime = Date.now();
  // Direct embedders may bypass the CLI/MCP wrappers; assign the id at the
  // canonical pipeline boundary so trial consumption is always idempotent.
  opts.runId = typeof opts.runId === "string" && opts.runId.trim() ? opts.runId.trim() : crypto.randomUUID();
  let rawRepoContext = null; // P1: computed once (see cycle loop below)
  const repoRoot = opts.repoRoot || process.cwd();
  const configPath = opts.configPath || path.join(repoRoot, "minitok.yml");
  const config = loadConfig(configPath, opts.overrides);
  // execution.research_enabled was accepted, env-mapped and written by `migrate`
  // but never read, so disabling research still ran the intel phase every cycle
  // (paid tokens) and still demanded intel provider credentials.
  const researchEnabled = config.execution?.research_enabled !== false;

  // --plan-adapter / --coding-adapter / --research-adapter / --review-adapter
  // select a role explicitly. Store the selection in both provider and adapter
  // fields so the resolver and status output agree, even when default_provider
  // is configured.
  const adapterOverrides = { plan: opts.planAdapter, work: opts.codingAdapter, intel: opts.researchAdapter, review: opts.reviewAdapter };
  for (const [role, adapter] of Object.entries(adapterOverrides)) {
    if (typeof adapter !== "string" || !adapter.trim()) continue;
    // A CLI role-adapter flag is an explicit role selection. Store it as the
    // role provider so default_provider cannot silently override the flag in
    // resolveProviderName(). Keep adapter for status/legacy compatibility.
    config.roles[role] = { ...config.roles[role], provider: adapter.trim(), adapter: adapter.trim() };
  }

  // security.blocked_extensions is a floor, not a replacement: the built-in list
  // (executables and scripts) may be extended by configuration but never
  // weakened. Before this the option reached no call site at all.
  const configuredBlocked = Array.isArray(config.security?.blocked_extensions) ? config.security.blocked_extensions : [];
  const blockedExtensions = [...new Set([...DEFAULT_BLOCKED_EXTENSIONS, ...configuredBlocked.filter(value => typeof value === "string" && value.trim()).map(value => value.trim().toLowerCase())])];

  // The verification gate is not always VERIFY_CMD.mjs: validation.script_path can
  // point anywhere in the repository, and a file the model may rewrite is not a
  // gate. Its path is resolved here (the only place that reads the config) and
  // handed to the write policy as an extra protected path.
  const protectedExtraPaths = typeof config.validation?.script_path === "string" && config.validation.script_path.trim() ? [config.validation.script_path.trim()] : [];
  const applyOptions = { blockedExtensions, protectedExtraPaths };

  // validation.* thresholds were accepted, env-mapped and documented but never
  // enforced.
  const confidenceThreshold = Number(config.validation?.confidence_threshold);
  const maxChangedFiles = Number(config.validation?.max_changed_files);
  const validationEnabled = config.validation?.enabled !== false;

  if (!git.isGitRepo(repoRoot)) {
    throw new Error(`Not a git repository: ${repoRoot}`);
  }

  // A contract still marked "running" before this run starts belongs to a
  // crashed predecessor run — mark it interrupted so it cannot survive forever.
  const previousContract = readContract(repoRoot);
  if (previousContract && previousContract.status === "running" && previousContract.updated_at) {
    writeContract(repoRoot, { ...previousContract, status: "interrupted" });
  }
  writeContract(repoRoot, { status: "running", goal: task, verify_command: config.validation?.script_path || "VERIFY_CMD.sh" });

  let gateResult = opts.entitlementResult || null;
  // Every preflight path runs after the durable contract enters `running`.
  // Keep these checks inside their own terminal-state boundary: entitlement,
  // provider availability, and server-authoritative trial consumption can all
  // fail before the cycle loop's catch block is installed.
  try {
  if (opts.authorization !== PREAUTHORIZED && !gateResult) {
    const { GateState } = require("../entitlement/gate");
    gateResult = await authorizeEntitlement({ entitlementDir: opts.entitlementDir, serverUrl: opts.serverUrl || resolveServerUrl() });
    if (!gateResult.allowed) {
      console.error(`\nEntitlement check failed: ${gateResult.message}`);
      if (gateResult.state === GateState.OFFLINE_GRACE) {
        console.warn("   Offline grace mode is temporary. Connect to the internet to renew.");
      }
      throw new Error(`Entitlement ${gateResult.state}: ${gateResult.message}`);
    }
    if (gateResult.state === GateState.OFFLINE_GRACE) {
      console.warn(`Warning: ${gateResult.message}`);
    }
  }

  var providersConfig = config.providers || {};
  var configuredProviderNames = Object.keys(providersConfig);
  var defaultProvider = config.default_provider || configuredProviderNames[0] || "";
  providerModule.configureRetries({
    maxRetries: config.execution?.max_retries === "unlimited" ? (Number(config.execution?.retry_hard_limit) || 5) : (Number(config.execution?.max_retries) || 5),
    backoffMs: (Number(config.execution?.retry_backoff_sec) || 1) * 1000,
    maxBackoffMs: (Number(config.execution?.retry_max_sec) || 30) * 1000,
  });
  var pricingFor = (providerName) => {
    const canonical = normalizeProvider(providerName);
    return providersConfig[providerName]?.pricing || providersConfig[canonical]?.pricing || null;
  };
  var createRoleProvider = (role) => {
    const providerName = resolveProviderName(config, role, opts.providerOverride) || defaultProvider;
    if (!providerName) throw new Error(`No provider configured for role '${role}'. Configure default_provider or providers.`);
    const canonicalName = normalizeProvider(providerName);
    const roleCfg = config.roles?.[role] || {};
    let provider = /** @type {any} */ (providerModule.createProvider(providerName, providersConfig[canonicalName] || providersConfig[providerName] || {}));
    if (roleCfg.fallback_model) {
      provider = new providerModule.FallbackProvider(provider, [roleCfg.fallback_model, ...(Array.isArray(roleCfg.fallback) ? roleCfg.fallback : [])]);
    }
    return { name: providerName, provider };
  };
  var roleProviders = {};
  // Optional transcript recording (transcript.enabled, default off): prompts
  // and provider responses stay out of every persisted artifact unless the
  // operator opts in. When enabled, the wrapper records each complete() call
  // into .minitok/transcripts/<run_id>.jsonl after redaction. Declared before
  // the provider try block (var, like roleProviders itself).
  var recordTranscript = config.transcript?.enabled === true && !opts.dryRun;
  var currentCycle = 0;
  for (const role of ["plan", "work", "review", "intel"]) {
    // The intel role is only needed when research is enabled; requiring its
    // credentials unconditionally made an unrelated missing key fatal.
    if (role === "intel" && !researchEnabled) continue;
    roleProviders[role] = createRoleProvider(role);
    if (recordTranscript) {
      roleProviders[role].provider = withTranscriptRecording(roleProviders[role].provider, {
        // Record into the operator-visible workspace, not the disposable
        // isolation clone: the clone (and its .minitok) is removed after the
        // run, which would take the transcript with it.
        workspaceRoot: opts.approvalRoot || repoRoot,
        runId: opts.runId,
        role,
        cycleProvider: () => currentCycle,
      });
    }
    if (!(await roleProviders[role].provider.isAvailable())) {
      throw new Error(`Provider '${roleProviders[role].name}' for role '${role}' is not available. Configure its credentials or choose another provider.`);
    }
  }

  // Provider availability is checked before consuming a server-authoritative
  // trial run. A failed provider setup must not burn quota.
  if (!opts.dryRun && gateResult?.trial && opts.trialEntitlement && !opts.trialRunConsumed) {
    const trialResult = await consumeTrialRun({
      serverUrl: opts.serverUrl || resolveServerUrl(),
      entitlementDir: opts.entitlementDir,
      _loadArtifact: () => new EntitlementStore(opts.entitlementDir).load(),
      idempotencyKey: opts.runId,
    });
    if (!trialResult.consumed) throw new Error(`Trial run unavailable: ${trialResult.message}`);
  }
  } catch (error) {
    const cancelled = error?.code === "RUN_CANCELLED" || opts.signal?.aborted;
    writeContract(repoRoot, { status: cancelled ? "cancelled" : "failed", goal: task, verify_command: config.validation?.script_path || "VERIFY_CMD.sh", error: error instanceof Error ? error.message : String(error) });
    throw error;
  }

  const hardCycleLimit = Math.max(1, Number(config.budget.max_cycles_hard_limit) || 100);
  const hardTokenLimit = Math.max(1, Number(config.budget.token_hard_limit) || 2000000);
  const maxCyclesSetting = opts.overrides?.budget?.max_cycles ?? config.budget.max_cycles;
  const maxCycles = maxCyclesSetting === "unlimited" || maxCyclesSetting === 0 || maxCyclesSetting == null ? Infinity : Math.min(Number(maxCyclesSetting) || 1, hardCycleLimit);
  const tokenSetting = opts.overrides?.budget?.token_budget ?? config.budget.token_budget;
  const tokenBudget = tokenSetting === "unlimited" || tokenSetting === 0 || tokenSetting == null ? Infinity : Math.min(Number(tokenSetting) || 1, hardTokenLimit);
  const originalGoal = task;
  const hardTimeoutMs = (Number(config.execution?.timeout_hard_limit_sec) || 86400) * 1000;
  const deadline = Date.now() + hardTimeoutMs;
  const budgetChars = config.execution?.context_budget_chars || DEFAULT_CONTEXT_BUDGET_CHARS;
  const results = { cycles: [], totalTokens: { input: 0, output: 0 }, totalCost: 0, goal: originalGoal, evolution: {} };
  let confirmationGranted = false; // Track whether user approved changes for this run
  let stagnantCycles = 0;
  let lastChangeSignature = "";
  let lastFailureCategory = undefined; // classified failure category for the current run's last failing cycle
  let humanEscalation = false;
  const recoveryRecords = [];
  let recoveryTaskGenerated = false;

  // Cycle evidence is derived from stage results; provider output, prompts, and
  // file contents never enter the persisted contract.
  const pushCycle = (cycleResult, details = {}) => {
    const planData = cycleResult.plan || {};
    const implementationData = cycleResult.implement || {};
    const rawChanges = details.changes !== undefined ? details.changes : implementationData.changes;
    const changesValid = rawChanges === undefined || Array.isArray(rawChanges);
    const changes = Array.isArray(rawChanges) ? rawChanges : [];
    const applyResult = details.applyResult || {};
    const checkEvidence = details.checkResult?.evidence || cycleResult.check || {};
    const reviewData = details.review || cycleResult.review || {};
    const implementationErrors = Array.isArray(applyResult.errors)
      ? applyResult.errors
      : implementationData.error ? [implementationData.error] : [];
    const planValid = planData.error == null && Array.isArray(planData.steps);
    const changedFiles = Array.isArray(changes)
      ? changes.map(change => change?.file).filter(file => typeof file === "string")
      : Array.isArray(implementationData.changed_files) ? implementationData.changed_files : [];
    const reviewVerdict = reviewData.verdict || "UNKNOWN";
    let evidenceStatus = details.status;
    if (!evidenceStatus) {
      if (planData.error) evidenceStatus = /json|truncat|no json/i.test(String(planData.error)) ? "model_output_invalid" : "planning_failed";
      else if (implementationData.error) evidenceStatus = "model_output_invalid";
      else if (!changesValid) evidenceStatus = "implementation_invalid";
      else if (!changes.length && details.implementationStarted) evidenceStatus = "implementation_invalid";
      else if (implementationErrors.length || changes.length > 0 && Number.isInteger(applyResult.applied) && applyResult.applied === 0) evidenceStatus = "implementation_apply_failed";
      else if (checkEvidence.status === "failed" || checkEvidence.status === "timeout") evidenceStatus = "verification_failed";
      else if (reviewVerdict === "REJECT" || reviewVerdict === "CHANGES_REQUESTED") evidenceStatus = "review_rejected";
      else if (reviewVerdict === "APPROVE" && checkEvidence.status === "passed") evidenceStatus = opts.isolatedWorkspace ? "merge_pending" : "completed";
      else evidenceStatus = "unknown";
    }
    cycleResult.evidence = createCycleEvidence({
      cycle: cycleResult.cycle,
      task: cycleResult.task || task,
      provider: details.provider || roleProviders.work?.name || roleProviders.plan?.name || null,
      model: details.model || null,
      plan: { valid: planValid, step_count: Array.isArray(planData.steps) ? planData.steps.length : 0, target_files: Array.isArray(planData.steps) ? planData.steps.map(step => step?.file).filter(file => typeof file === "string") : [] },
      implementation: {
        response_valid: details.responseValid !== false && !implementationData.error,
        changes_valid: changesValid,
        change_count: changes.length,
        changed_files: changedFiles,
        applied_count: Number.isInteger(applyResult.applied) ? applyResult.applied : 0,
        skipped_count: Number.isInteger(applyResult.skipped) ? applyResult.skipped : 0,
        error_count: implementationErrors.length,
        errors: implementationErrors,
        patch_signature: details.patchSignature || (changes.length ? sha256(JSON.stringify(changes.map(change => ({ file: change?.file, action: change?.action, content_hash: change?.content == null ? null : sha256(change.content) })))) : null),
        content_hashes: fileHashEntries(changes),
      },
      workspace: details.workspace || {},
      verification: { status: checkEvidence.status || "unknown", exit_code: checkEvidence.exit_code, command: checkEvidence.command, output: checkEvidence.output },
      review: { verdict: ["APPROVE", "REJECT", "CHANGES_REQUESTED"].includes(reviewVerdict) ? reviewVerdict : "UNKNOWN", confidence: reviewData.confidence, finding_count: Array.isArray(reviewData.findings) ? reviewData.findings.length : 0 },
      status: evidenceStatus,
    });
    results.cycles.push(cycleResult);
    return cycleResult;
  };

  // Model escalation + token hard guardrail.
  // Escalation moves the "work" adapter up the model-tier chain on repeated
  // failures or high-complexity errors (e.g. TYPE_ERROR), and halts the loop
  // with a human escalation signal when the token hard limit is approached —
  // instead of merely compressing context and retrying.
  const escfg = (config.execution && config.execution.escalation) || {};
  const failureAnalyzer = new FailureAnalyzer();
  const escalationEngine = new EscalationEngine({
    failureThreshold: Number(escfg.failure_threshold) || 2,
    tokenHardLimit: hardTokenLimit,
    tokenStopRatio: Number(escfg.token_stop_ratio) || 0.9,
    escalationModels: escfg.models || {},
    role: "work",
    // Role-aware: resolves the escalation model against the provider that owns
    // the failing role (plan/work/review), so a planning failure escalates the
    // plan role's own provider instead of always touching the work provider.
    modelResolver: (role, targetTier) => {
      const providerName = roleProviders[role]?.name
        || resolveProviderName(config, role, opts.providerOverride)
        || defaultProvider;
      const m = findEscalationModel(normalizeProvider(providerName), targetTier);
      return m ? m.id : null;
    },
  });

  /** Apply a model-tier escalation to the failing role. */
  const escalateRole = (role, targetTier, model) => {
    const roleCfg = config.roles[role] || (config.roles[role] = {});
    if (model) {
      roleCfg.model = model;
      console.log(`  Escalating ${role} model -> ${model} (tier: ${targetTier})`);
    } else {
      // No catalog model for this provider — enable reasoning/thinking instead.
      roleCfg.effort = "high";
      roleCfg.thinking = "enabled";
      roleCfg.thinking_budget = roleCfg.thinking_budget || 20000;
      console.log(`  Escalating ${role} to high-effort/reasoning mode (tier: ${targetTier})`);
    }
  };

  // Cost accumulation — uses optional per-provider pricing from minitok.yml
  // (providers.<name>.pricing = { input_per_mtok, output_per_mtok } in USD).
  const addCost = (role, tokens) => {
    const pricing = pricingFor(roleProviders[role]?.name);
    if (!pricing) return 0;
    const cost = providerModule._estimateCost(tokens, pricing).total;
    results.totalCost += cost;
    return cost;
  };

  // Self-evolution: adapt policy from past outcomes
  const knowledgeStore = new KnowledgeStore(opts.knowledgePath);
  const observationRecorder = new ObservationRecorder(opts.approvalRoot || repoRoot, opts.runId);
  observationRecorder.initialize();
  const feedbackRecorder = new FeedbackRecorder(opts.approvalRoot || repoRoot);
  const baseMaxCyclesSetting = Number.isFinite(maxCycles) ? maxCycles : hardCycleLimit;
  let adaptedMaxCycles = Math.min(maxCycles, hardCycleLimit);
  let adaptationReasons = [];
  if (knowledgeStore.size > 0) {
    const patterns = analyzeFailurePatterns(knowledgeStore.getAll());
    if (patterns.patterns.length > 0) {
      const { recommended, reasons } = recommendPolicy(patterns.patterns, {
        max_cycles: baseMaxCyclesSetting,
      });
      if (reasons.length > 0) {
        console.log("  Adaptive policy:");
        reasons.forEach(r => console.log(`     - ${r}`));
        adaptedMaxCycles = recommended.max_cycles;
        adaptationReasons = reasons;
        observationRecorder.append({
          cycle: 0,
          stage: "adaptation",
          action: "policy_adjusted",
          base_policy: { max_cycles: baseMaxCyclesSetting },
          adapted_policy: { max_cycles: adaptedMaxCycles },
          reasons,
          status: "ok",
        });
      }
    }
  }
  results.evolution.knowledge_size = knowledgeStore.size;
  results.evolution.policy_snapshot = {
    base: { max_cycles: baseMaxCyclesSetting },
    applied: { max_cycles: adaptedMaxCycles },
    reasons: adaptationReasons,
  };

  // Graceful shutdown on SIGINT/SIGTERM
  let _abortRequested = false;
  const _originalSigint = process.listeners("SIGINT").slice();
  const _originalSigterm = process.listeners("SIGTERM").slice();
  const _onSignal = (sig) => {
    _abortRequested = true;
    console.log(`\nReceived ${sig} - finishing current cycle then stopping...`);
  };
  process.on("SIGINT", _onSignal);
  process.on("SIGTERM", _onSignal);

  try {
  for (let cycle = 1; cycle <= adaptedMaxCycles; cycle++) {
    // Graceful shutdown check
    if (_abortRequested || opts.signal?.aborted) {
      console.log("Pipeline interrupted by signal.");
      break;
    }
    if (Date.now() >= deadline) {
      console.log("\nTimeout hard limit reached. Stopping.");
      break;
    }
    // Token budget cap - prevent runaway LLM usage.
    const totalUsed = results.totalTokens.input + results.totalTokens.output;
    if (totalUsed >= tokenBudget || totalUsed >= hardTokenLimit) {
      if (escalationEngine.shouldStop(totalUsed)) {
        // Hard guardrail: beyond context compression, stop and escalate to a human.
        humanEscalation = true;
        lastFailureCategory = "timeout";
        console.log(`\nToken HARD limit reached (${totalUsed.toLocaleString()} / ${hardTokenLimit.toLocaleString()}). Stopping and escalating to a human reviewer - not merely compressing context.`);
      } else {
        console.log(`\nToken budget reached (${totalUsed.toLocaleString()} / ${tokenBudget.toLocaleString()}). Stopping.`);
      }
      break;
    }

    console.log(`\nCycle ${cycle}/${adaptedMaxCycles}`);
    currentCycle = cycle;
    // Context compaction (token savings)
    // P1: repo context is static on the real (non-isolated) repo while the
    // pipeline edits the disposable clone — compute once per run instead of
    // paying ~5 git spawns every cycle.
    rawRepoContext ??= getRepoContext(repoRoot);
    const repoContext = compactContext(rawRepoContext, budgetChars);
    writeContextManifest(repoRoot, { goal: task, source: "pipeline", budget_chars: budgetChars, original_chars: rawRepoContext.length, final_chars: repoContext.length, files: ["package.json", "README.md", "minitok.yml"].filter(file => fs.existsSync(path.join(repoRoot, file))) });

    // project.name and project.stack are written by `minitok migrate` and mapped
    // from MINITOK_PROJECT_*, but no consumer read them. They label the prompts
    // the model sees, so a renamed or re-detected project reaches the planner.
    const projectLabel = [config.project?.name, config.project?.stack]
      .filter(value => typeof value === "string" && value.trim() && !["unknown", "generic"].includes(value.trim().toLowerCase()))
      .join(" · ");
    const promptContext = projectLabel ? `Project: ${projectLabel}\n${repoContext}` : repoContext;

    // roles.<role>.timeout_sec is the documented per-request budget;
    // execution.timeout_hard_limit_sec bounds it (a role may not exceed the
    // ceiling). Both keys were previously unused: every request inherited the
    // fixed five minute transport timeout.
    const timeoutCeilingMs = Math.max(1000, (Number(config.execution?.timeout_hard_limit_sec) || 86400) * 1000);
    const roleTimeoutMs = (role) => {
      const seconds = Number(config.roles?.[role]?.timeout_sec);
      return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, timeoutCeilingMs) : timeoutCeilingMs;
    };
    const roleOpts = (role) => buildRoleOptions(config.roles[role], opts.signal, roleTimeoutMs(role));

    opts.onProgress?.({ phase: "intel", state: "started", cycle });
    let intelResult = { intelligence: undefined, tokens: { input: 0, output: 0 } };
    if (researchEnabled) {
      console.log("  Gathering repository intelligence...");
      intelResult = await intel(roleProviders.intel.provider, task, promptContext, roleOpts("intel"));
      results.totalTokens.input += intelResult.tokens?.input || 0;
      results.totalTokens.output += intelResult.tokens?.output || 0;
      addCost("intel", intelResult.tokens);
      opts.onProgress?.({ phase: "intel", state: "completed", cycle, tokens: intelResult.tokens, total_tokens: results.totalTokens, total_cost: results.totalCost });
    } else {
      console.log("  Repository intelligence disabled (execution.research_enabled: false)");
      opts.onProgress?.({ phase: "intel", state: "skipped", cycle });
    }

    // Phase 2: Plan
    opts.onProgress?.({ phase: "plan", state: "started", cycle });
    console.log("  Planning...");
    const planResult = await plan(roleProviders.plan.provider, task, promptContext, { ...roleOpts("plan"), intelligence: intelResult.intelligence });
    results.totalTokens.input += planResult.tokens?.input || 0;
    results.totalTokens.output += planResult.tokens?.output || 0;
    addCost("plan", planResult.tokens);
    opts.onProgress?.({ phase: "plan", state: "completed", cycle, tokens: planResult.tokens, total_tokens: results.totalTokens, total_cost: results.totalCost });
    console.log(`     Plan: ${planResult.plan.error ? "ERROR: " + planResult.plan.error : "OK: " + (planResult.plan.steps?.length || 0) + " steps"}`);
    observationRecorder.append({
      cycle,
      stage: "plan",
      action: "model_response",
      provider: roleProviders.plan?.name || null,
      model: planResult.model || null,
      input_tokens: planResult.tokens?.input || 0,
      output_tokens: planResult.tokens?.output || 0,
      step_count: Array.isArray(planResult.plan.steps) ? planResult.plan.steps.length : 0,
      status: planResult.plan.error ? "invalid" : "ok",
    });

    if (planResult.plan.error) {
      const _pfCat = failureAnalyzer.categorize(planResult.plan.error || "");
      lastFailureCategory = _pfCat;
      const _pfRec = escalationEngine.recordCycleOutcome(originalGoal, { success: false, category: _pfCat, tokens: (intelResult.tokens?.input || 0) + (intelResult.tokens?.output || 0), role: "plan" });
      if (_pfRec.stop) { console.log(`\n${_pfRec.stopReason}`); if (_pfRec.humanEscalation) humanEscalation = true; break; }
      if (_pfRec.escalate) escalateRole(_pfRec.role, _pfRec.targetTier, _pfRec.model);
      pushCycle({ cycle, task, plan: planResult.plan, status: "plan_failed" }, { status: "model_output_invalid", responseValid: false });
      continue;
    }

    // Phase 3: Implement
    opts.onProgress?.({ phase: "work", state: "started", cycle });
    console.log("  Implementing...");
    const implResult = await implement(roleProviders.work.provider, planResult, promptContext, roleOpts("work"));
    results.totalTokens.input += implResult.tokens?.input || 0;
    results.totalTokens.output += implResult.tokens?.output || 0;
    addCost("work", implResult.tokens);
    opts.onProgress?.({ phase: "work", state: "completed", cycle, tokens: implResult.tokens, total_tokens: results.totalTokens, total_cost: results.totalCost });
    observationRecorder.append({
      cycle,
      stage: "work",
      action: "model_response",
      provider: roleProviders.work?.name || null,
      model: implResult.model || null,
      input_tokens: implResult.tokens?.input || 0,
      output_tokens: implResult.tokens?.output || 0,
      change_count: Array.isArray(implResult.changes?.changes) ? implResult.changes.changes.length : 0,
      files: (implResult.changes?.changes || []).map(c => c.file).filter(Boolean),
      status: implResult.changes?.error ? "invalid" : "ok",
    });

    if (implResult.changes.error) {
      console.log(`     Implement: ERROR: ${implResult.changes.error}`);
      const _icCat = failureAnalyzer.categorize(implResult.changes.error || "");
      lastFailureCategory = _icCat;
      const _icRec = escalationEngine.recordCycleOutcome(originalGoal, { success: false, category: _icCat, tokens: (intelResult.tokens?.input || 0) + (intelResult.tokens?.output || 0) + (planResult.tokens?.input || 0) + (planResult.tokens?.output || 0), role: "work" });
      if (_icRec.stop) { console.log(`\n${_icRec.stopReason}`); if (_icRec.humanEscalation) humanEscalation = true; break; }
      if (_icRec.escalate) escalateRole(_icRec.role, _icRec.targetTier, _icRec.model);
      pushCycle({ cycle, task, plan: planResult.plan, implement: implResult.changes, status: "impl_failed" }, { status: "model_output_invalid", responseValid: false });
      continue;
    }

    // Apply changes — require user confirmation on first file modification
    const changeList = Array.isArray(implResult.changes?.changes) ? implResult.changes.changes : [];
    // validation.max_changed_files is a real safety bound: an oversized change set
    // is refused BEFORE anything is written, instead of being reported after the
    // fact. Nothing was enforced before, so the documented limit was advisory.
    if (Number.isFinite(maxChangedFiles) && maxChangedFiles > 0 && changeList.length > maxChangedFiles) {
      console.log(`     ERROR: ${changeList.length} files changed, above validation.max_changed_files (${maxChangedFiles}). Nothing was applied.`);
      pushCycle({ cycle, task, plan: planResult.plan, implement: implResult.changes, status: "changes_exceeded_limit" }, { status: "implementation_invalid", implementationStarted: true, changes: changeList });
      break;
    }
    let applyResult;
    if (confirmationGranted || opts.dryRun) {
      // Already confirmed this run, or dry-run (no mutation)
      applyResult = applyChanges(repoRoot, implResult.changes, opts.dryRun, applyOptions);
    } else {
      const accepted = await promptConfirmation(implResult.changes, { ...opts, repoRoot });
      if (!accepted) {
        console.log("  Changes rejected by user. Stopping pipeline.");
        pushCycle({ cycle, task, plan: planResult.plan, implement: implResult.changes, status: "rejected_by_user" }, { status: "implementation_invalid", implementationStarted: true, changes: changeList });
        break;
      }
      confirmationGranted = true;
      applyResult = applyChanges(repoRoot, implResult.changes, opts.dryRun, applyOptions);
    }
    console.log(`     Applied: ${applyResult.applied} changes${applyResult.errors.length ? `, ${applyResult.errors.length} errors` : ""}`);

    // Phase 4: Check
    opts.onProgress?.({ phase: "verify", state: "started", cycle });
    if (!validationEnabled) console.log("  Verification disabled (validation.enabled: false).");
    else console.log("  Running verification command...");
    const checkResult = opts.dryRun
      ? { passed: true, evidence: { status: "skipped", command: "dry-run", output: "" } }
      : validationEnabled
        // Awaited, not execFileSync: this pipeline can also run inside the
        // long-lived host process (the MCP stdio server), where a synchronous gate
        // would freeze /health, /status and every other MCP session (and its
        // request timeout) for the whole gate run.
        ? await verifyCommandAsync(repoRoot, { script_path: config.validation?.script_path, timeout_ms: config.validation?.timeout_ms, environment_allowlist: config.validation?.environment_allowlist })
        : { passed: true, evidence: { status: "skipped", command: "validation.enabled=false", output: "Verification command skipped by configuration." } };
    opts.onProgress?.({ phase: "verify", state: "completed", cycle, passed: checkResult.passed, total_tokens: results.totalTokens, total_cost: results.totalCost });
    observationRecorder.append({
      cycle,
      stage: "verification",
      action: "gate_result",
      command: checkResult.evidence?.command || null,
      exit_code: checkResult.evidence?.exit_code ?? null,
      status: checkResult.passed ? "ok" : "failed",
    });

    // Phase 5: Review
    opts.onProgress?.({ phase: "review", state: "started", cycle });
    console.log("  Reviewing...");
    const verifyResult = await verify(roleProviders.review.provider, task, { changes: implResult.changes, check: checkResult }, repoRoot, roleOpts("review"));
    results.totalTokens.input += verifyResult.tokens?.input || 0;
    results.totalTokens.output += verifyResult.tokens?.output || 0;
    addCost("review", verifyResult.tokens);
    opts.onProgress?.({ phase: "review", state: "completed", cycle, tokens: verifyResult.tokens, total_tokens: results.totalTokens, total_cost: results.totalCost });
    observationRecorder.append({
      cycle,
      stage: "review",
      action: "model_response",
      provider: roleProviders.review?.name || null,
      model: verifyResult.model || null,
      verdict: verifyResult.review?.verdict || "UNKNOWN",
      confidence: verifyResult.review?.confidence ?? null,
      status: verifyResult.review?.verdict === "APPROVE" ? "ok" : "rejected",
    });
    const reviewVerdict = verifyResult.review.verdict || "UNKNOWN";
    const checkPassed = checkResult.passed;
    // validation.confidence_threshold was documented and unused. It is applied
    // only when the model reported a numeric confidence; a missing value keeps the
    // previous behaviour rather than silently failing a good review.
    const reportedConfidence = Number(verifyResult.review.confidence);
    const lowConfidence = reviewVerdict === "APPROVE" && Number.isFinite(confidenceThreshold) && confidenceThreshold > 0
      && Number.isFinite(reportedConfidence) && reportedConfidence < confidenceThreshold;
    const verdict = !checkPassed ? "VERIFICATION_FAILED" : lowConfidence ? "LOW_CONFIDENCE" : reviewVerdict;
    console.log(`     Review: ${verdict} (confidence: ${verifyResult.review.confidence || "N/A"})`);
    if (lowConfidence) console.log(`     Confidence ${reportedConfidence} is below validation.confidence_threshold (${confidenceThreshold}); continuing.`);

    const changeSignature = JSON.stringify({ status: verdict, files: implResult.changes?.changes?.map(change => change.file) || [] });
    if (changeSignature === lastChangeSignature || !(implResult.changes?.changes || []).length) stagnantCycles += 1;
    else stagnantCycles = 0;
    lastChangeSignature = changeSignature;
    if (stagnantCycles >= (config.budget.stagnation_limit || 3)) {
      console.log(`\nStagnation limit reached (${stagnantCycles} cycles). Stopping.`);
      break;
    }

    pushCycle({
      cycle,
      task,
      intelligence: intelResult.intelligence,
      plan: planResult.plan,
      implement: { summary: implResult.changes.summary, files_changed: implResult.changes.files_changed, changed_files: (implResult.changes.changes || []).map(change => change.file) },
      check: checkResult.evidence,
      review: verifyResult.review,
      verify: verifyResult.review,
      tokens: {
        input: (intelResult.tokens?.input || 0) + (planResult.tokens?.input || 0) + (implResult.tokens?.input || 0) + (verifyResult.tokens?.input || 0),
        output: (intelResult.tokens?.output || 0) + (planResult.tokens?.output || 0) + (implResult.tokens?.output || 0) + (verifyResult.tokens?.output || 0),
      },
      status: verdict,
    }, { changes: implResult.changes.changes || [], applyResult, checkResult, review: verifyResult.review, model: verifyResult.model, implementationStarted: true, status: verdict === "VERIFICATION_FAILED" ? "verification_failed" : verdict === "REJECT" || verdict === ["CHANGES_REQUESTED"].join("") ? "review_rejected" : undefined });

    if (recoveryTaskGenerated && recoveryRecords.length > 0) {
      const recoveryRecord = recoveryRecords.at(-1);
      const currentPatchSignature = results.cycles.at(-1)?.evidence?.implementation?.patch_signature || null;
      recoveryRecord.recovery_patch_signature = currentPatchSignature;
      recoveryRecord.same_patch_repeated = Boolean(currentPatchSignature && recoveryRecord.previous_patch_signature && currentPatchSignature === recoveryRecord.previous_patch_signature);
      recoveryRecord.same_patch_rejected = recoveryRecord.same_patch_repeated;
      recoveryRecord.recovery_status = results.cycles.at(-1)?.evidence?.status || "unknown";
      recoveryTaskGenerated = false;
    }

    // ---- Model escalation + token hard guardrail ----
    // Classify this cycle's failure and drive escalation: after N successive
    // failures (or a high-complexity error such as TYPE_ERROR) the work
    // adapter is promoted to a higher-tier/reasoning model; when the token
    // hard limit is approached the loop halts and escalates to a human
    // rather than continuing to compress context and retry.
    const cycleTokens = (intelResult.tokens?.input || 0) + (planResult.tokens?.input || 0) + (implResult.tokens?.input || 0) + (verifyResult.tokens?.input || 0)
      + (intelResult.tokens?.output || 0) + (planResult.tokens?.output || 0) + (implResult.tokens?.output || 0) + (verifyResult.tokens?.output || 0);
    const failureEvidence = `${checkResult.evidence?.output || ""}\n${(verifyResult.review?.findings || []).map(f => f.message || "").join("\n")}\n${implResult.changes?.error || ""}`.trim();
    const failureCategory = failureEvidence ? failureAnalyzer.categorize(failureEvidence) : "unknown";
    const cycleSuccess = verdict === "APPROVE";
    if (!cycleSuccess) lastFailureCategory = failureCategory;
    // Pick the role to escalate: a model-side review failure escalates the
    // review role, a verification failure the work role; mixed evidence falls
    // back to work (the implementer).
    const failedRole = !cycleSuccess
      ? (implResult.changes?.error || checkPassed === false ? "work" : "review")
      : "work";
    const escRec = escalationEngine.recordCycleOutcome(originalGoal, { success: cycleSuccess, category: failureCategory, tokens: cycleTokens, role: failedRole });
    if (escRec.stop) {
      console.log(`\n${escRec.stopReason}`);
      if (escRec.humanEscalation) { humanEscalation = true; lastFailureCategory = "timeout"; }
      break;
    }
    if (escRec.escalate) escalateRole(escRec.role, escRec.targetTier, escRec.model);

    // If approved, goal-directed: check if overall goal is achieved
    // The goal-progress gate uses the configured confidence threshold instead of a
    // hardcoded 0.8, so validation.confidence_threshold means one thing.
    const goalConfidenceFloor = Number.isFinite(confidenceThreshold) && confidenceThreshold > 0 ? confidenceThreshold : 0.8;
    if (verdict === "APPROVE" && (Number(verifyResult.review.confidence) || 0) >= goalConfidenceFloor) {
      if (cycle < adaptedMaxCycles && !opts.dryRun) {
        console.log("  Evaluating goal progress...");
        const nextResult = await generateNextTask(roleProviders.plan.provider, originalGoal, results.cycles, verifyResult.review, roleOpts("plan"));
        results.totalTokens.input += nextResult.tokens?.input || 0;
        results.totalTokens.output += nextResult.tokens?.output || 0;
        if (nextResult.done) {
          console.log(`  Goal achieved: ${nextResult.summary || "All objectives met"}`);
          break;
        } else if (nextResult.next_task) {
          console.log(`  Next task: ${nextResult.next_task}`);
          task = nextResult.next_task;
        }
      } else {
        console.log("\nTask completed successfully!");
        break;
      }
    }

    // Phase 6: Repair
    if (verdict === "REJECT" || verdict === "VERIFICATION_FAILED") {
      console.log(`  Preparing ${verdict === "VERIFICATION_FAILED" ? "verification repair" : "review repair"} task...`);
      const initialEvidence = results.cycles.at(-1)?.evidence || {};
      const previousPatchSignature = initialEvidence.implementation?.patch_signature || null;
      const remainingSuccessCriteria = Array.isArray(config.goal?.success_criteria) ? config.goal.success_criteria.map(item => item.id || item.description).filter(Boolean) : [];
      const recoveryContext = {
        changed_files: initialEvidence.implementation?.changed_files || [],
        previous_patch_signature: previousPatchSignature,
        remaining_success_criteria: remainingSuccessCriteria,
        strategy: "Use a different implementation strategy and do not repeat the previous patch.",
      };
      task = buildRepairTask(originalGoal, verifyResult.review, checkResult, recoveryContext);
      recoveryTaskGenerated = true;
      recoveryRecords.push({
        scheduled: true,
        task_generated: true,
        failure_category: verdict === "VERIFICATION_FAILED" ? "verification_failed" : "review_rejected",
        previous_patch_signature: previousPatchSignature,
        recovery_patch_signature: null,
        same_patch_repeated: false,
        same_patch_rejected: false,
        recovery_status: null,
        task_context: { has_verifier_output: Boolean(checkResult.evidence?.output), finding_count: verifyResult.review?.findings?.length || 0, changed_file_count: recoveryContext.changed_files.length, has_previous_patch_signature: Boolean(previousPatchSignature), has_non_repeat_constraint: true, remaining_criteria_count: remainingSuccessCriteria.length },
      });
    }
  }
  } catch (error) {
    writeContract(repoRoot, { status: "failed", goal: originalGoal, verify_command: config.validation?.script_path || "VERIFY_CMD.sh", error: error.message });
    throw error;
  } finally {
    restoreSignalListeners("SIGINT", _originalSigint, _onSignal);
    restoreSignalListeners("SIGTERM", _originalSigterm, _onSignal);
  }

  const elapsed = Date.now() - startTime;
  // Final-cycle semantics (see summarizeRunOutcome): a run that ends on a
  // rejection is reported as a failure even when an earlier cycle was approved.
  // `approved` is kept so the outcome stays distinguishable from "nothing ever
  // passed" — the evolution record reports those runs as "partial" and the
  // isolated runner preserves their diff instead of merging it.
  const { success, approved, last_cycle_status: lastCycleStatus } = summarizeRunOutcome(results.cycles);

  // Self-evolution: record outcome
  const totalTokens = results.totalTokens.input + results.totalTokens.output;
  const uploadSafeCategory = lastFailureCategory && ALLOWED_FIELDS.failure_category.values.includes(lastFailureCategory) ? lastFailureCategory : undefined;
  // "partial" is the documented third state (success|failure|partial): at least one
  // cycle was approved but the run did not end approved, so the change set was not
  // merged. Reporting it as "success" (old behaviour) or as plain "failure" both
  // lost that distinction.
  const runStatus = success ? "success" : approved ? "partial" : "failure";
  const filesChanged = results.cycles.reduce((sum, c) => sum + (c.implement?.files_changed || 0), 0);
  knowledgeStore.record(/** @type {any} */ ({
    project: path.resolve(repoRoot),
    goal: originalGoal,
    status: runStatus,
    cycles: results.cycles.length,
    total_tokens: totalTokens,
    total_cost: Math.round((results.totalCost || 0) * 10000) / 10000,
    duration_ms: elapsed,
    files_changed: filesChanged,
    failure_category: lastFailureCategory,
     summary: `${results.cycles.length} cycles, ${runStatus} (last cycle: ${lastCycleStatus || "none"})`,
     policy_snapshot: results.evolution.policy_snapshot,
   }));
  results.evolution.knowledge_size = knowledgeStore.size;

  // Record feedback artifact (CV-82 FEEDBACK) after this run is recorded so
  // recommendPolicy sees the current outcome. applied_to_next_run is honestly
  // false here: only Run B's policy_snapshot can prove the recommendation was
  // consumed.
  let feedbackFile = null;
  try {
    const feedbackPatterns = analyzeFailurePatterns(knowledgeStore.recent(20));
    const nextRec = recommendPolicy(feedbackPatterns.patterns, results.evolution.policy_snapshot.applied || {});
    const lastEvidenceStatus = results.cycles.at(-1)?.evidence?.status || null;
    feedbackFile = feedbackRecorder.record({
      run_id: opts.runId,
      status: runStatus === "success" ? "success" : "failure",
      failure_category: lastFailureCategory || null,
      failure_stage: lastEvidenceStatus,
      summary: `${results.cycles.length} cycles, ${runStatus} (last cycle: ${lastCycleStatus || "none"})`,
      repair_action: nextRec.reasons.length > 0 ? nextRec.reasons.join("; ") : null,
      applied_to_next_run: false,
      patterns: feedbackPatterns.patterns,
      policy_recommendation: nextRec,
      observation_file: observationRecorder.runFilePath,
      observation_hash: observationRecorder.hash(),
    });
  } catch (feedbackErr) {
    console.warn(`Warning: Could not record feedback artifact: ${feedbackErr.message}`);
  }
  observationRecorder.append({
    cycle: results.cycles.length,
    stage: "run_complete",
    action: "outcome_recorded",
    status: runStatus,
    observation_count: observationRecorder.count,
    duration_ms: elapsed,
  });

  // M14: Attempt evolution upload (non-blocking, errors swallowed).
  // Only sanitized telemetry is sent — never goal/summary/project data.
  // uploadEvolutionOutcome enforces: entitlement → feature → opt-in → sanitize → network.
  // If ANY check fails, no network request is made. Upload failure never affects project execution.
  const uploadOutcome = {
    status: runStatus,
    cycles: results.cycles.length,
    duration_ms: elapsed,
    files_changed: filesChanged,
    total_tokens: totalTokens,
    failure_category: uploadSafeCategory,
  };
  try {
    const creds = _loadUploadCredentials({ entitlementDir: opts.entitlementDir });
    const uploadResult = await uploadEvolutionOutcome(uploadOutcome, {
      _entitlementCheck: gateResult || undefined,
      serverUrl: opts.serverUrl || creds?.serverUrl || undefined,
      token: opts.installationToken || creds?.token || undefined,
    });
    results.evolution.upload = uploadResult.sent ? "sent" : "skipped";
  } catch {
    results.evolution.upload = "error";
  }

  const elapsedSec = (elapsed / 1000).toFixed(1);
  const costNote = results.totalCost > 0 ? `, ~$${results.totalCost.toFixed(4)}` : "";
  console.log(`\nSummary: ${results.cycles.length} cycles, ${totalTokens.toLocaleString()} tokens (${results.totalTokens.input.toLocaleString()} in + ${results.totalTokens.output.toLocaleString()} out)${costNote}, ${elapsedSec}s`);
  console.log(`Evolution: ${knowledgeStore.size} outcomes recorded`);

  results.success = success;
  results.approved = approved;
  results.last_cycle_status = lastCycleStatus;
  results.humanEscalation = humanEscalation;
  results.recovery = { records: recoveryRecords, scheduled: recoveryRecords.some(record => record.scheduled), task_generated: recoveryRecords.some(record => record.task_generated) };
  Object.assign(results, createTerminalResult(results, {
    valid_evidence: success && results.cycles.at(-1)?.evidence?.status === "completed" && !opts.isolatedWorkspace,
    state: humanEscalation ? "escalated" : undefined,
  }));
  if (humanEscalation) {
    console.log(`\nHuman escalation engaged: the token hard limit was reached. Manual review is required.`);
  }
  writeContract(repoRoot, { status: success ? "completed" : "failed", goal: originalGoal, verify_command: config.validation?.script_path || "VERIFY_CMD.sh", cycles: results.cycles.length, success, approved, last_cycle_status: lastCycleStatus, human_escalation: humanEscalation });
  try {
    await recordRunEvidence({
      workspaceRoot: repoRoot,
      task: originalGoal,
      dry_run: Boolean(opts.dryRun),
      stages: {
        selected_plan: results.cycles.at(-1)?.plan || null,
        work: results.cycles.at(-1)?.implement || null,
        review: results.cycles.at(-1)?.review || null,
      },
      changed_files: results.cycles.flatMap(c => c.implement?.changed_files || []),
      verification: {
        commands: results.cycles.map(c => c.check?.command).filter(Boolean),
        exit_status: results.cycles.at(-1)?.check?.exit_code ?? null,
        passed: results.cycles.at(-1)?.check?.status === "passed",
      },
      cycles: results.cycles.map(cycle => cycle.evidence || cycle),
      cycle_evidence: results.cycles.map(cycle => cycle.evidence || cycle),
      terminal_status: results.terminal_status,
      failure_category: results.failure_category,
      failure_stage: results.failure_stage,
      recoverable: results.recoverable,
      human_escalation_required: results.human_escalation_required,
      last_cycle_evidence_id: results.last_cycle_evidence_id,
      outcome: success ? "success" : approved ? "approved-not-merged" : lastCycleStatus === "verification_failed" ? "verification-failed" : "failure",
      policy_snapshot: results.evolution.policy_snapshot,
      observation_file: observationRecorder.runFilePath,
      observation_hash: observationRecorder.hash(),
      feedback_file: feedbackFile,
    }, { evidencePath: opts.evidencePath });
  } catch (error) {
    console.warn(`Warning: Could not save run evidence: ${error.message}`);
  }
  return results;
}

async function runPipeline(task, opts = {}) {
  if (Object.prototype.hasOwnProperty.call(opts, "skipEntitlementCheck")) {
    throw new Error("skipEntitlementCheck is not supported");
  }
  if (opts.signal?.aborted) throw Object.assign(new Error("Run cancelled"), { code: "RUN_CANCELLED" });
  if (opts.isolatedWorkspace) return runPipelineInWorkspace(task, opts);
  const { createIsolatedWorkspace, applyWorkspaceDiff, removeIsolatedWorkspace } = require("../workspace/isolation");
  const { acquireRunLock } = require("../state/run-lock");
  const repoRoot = opts.repoRoot || process.cwd();
  if (!git.isGitRepo(repoRoot)) throw new Error(`Not a git repository: ${repoRoot}`);
  const runLock = acquireRunLock(repoRoot);
  let isolated;
  let result = null;
  try {
    isolated = createIsolatedWorkspace(repoRoot, opts.isolationRoot);
    // Heal the REAL repository's contract: a contract still marked "running"
    // here belongs to a crashed predecessor run (we hold the run lock now).
    // The clone's own contract is irrelevant — .minitok/ is gitignored, so
    // the clone never contains the real one.
    const { readContract: readRealContract, writeContract: writeRealContract } = require("../state/contracts");
    const realContract = readRealContract(repoRoot);
    if (realContract && realContract.status === "running" && realContract.updated_at) {
      writeRealContract(repoRoot, { ...realContract, status: "interrupted" });
    }
    // The clone is disposable, so its contract disappears with it: without this
    // mirror the operator-visible contract stayed on "running" (or on the
    // "interrupted" written by the heal above) after every isolated run, and no
    // tool could tell a finished run from a crashed one until the next run
    // healed the file. Only the terminal status is mirrored — the clone's own
    // contract file is unreadable once `removeIsolatedWorkspace` runs.
    const mirrorContract = ({ status, approved, merged, error = undefined }) => {
      try {
        const cloneContract = readRealContract(isolated.path) || {};
        writeRealContract(repoRoot, {
          status,
          goal: task,
          verify_command: cloneContract.verify_command,
          cycles: result?.cycles?.length ?? cloneContract.cycles,
          success: status === "completed",
          approved: approved === true,
          terminal_status: result?.terminal_status ?? cloneContract.terminal_status ?? null,
          failure_category: result?.failure_category ?? cloneContract.failure_category ?? null,
          failure_stage: result?.failure_stage ?? cloneContract.failure_stage ?? null,
          recoverable: result?.recoverable ?? cloneContract.recoverable ?? null,
          human_escalation_required: result?.human_escalation_required ?? cloneContract.human_escalation_required ?? null,
          last_cycle_evidence_id: result?.last_cycle_evidence_id ?? cloneContract.last_cycle_evidence_id ?? null,
          last_cycle_status: result?.last_cycle_status ?? cloneContract.last_cycle_status ?? null,
          isolated: true,
          merged: merged === true,
          ...(error ? { error } : {}),
        });
      } catch {
        // Mirroring is reporting only — it must never change the run's outcome.
      }
    };
    // Pass the operator-visible repository through as `approvalRoot`: the clone
    // is `repoRoot` for everything the pipeline writes, but an approval request
    // must land in the workspace the human/editor is actually watching.
    try {
      result = await runPipelineInWorkspace(task, { ...opts, repoRoot: isolated.path, approvalRoot: repoRoot, isolatedWorkspace: true });
    } catch (error) {
      // The clone's own "failed" contract is deleted with the clone, so the
      // failure has to be recorded where the operator can still read it.
      mirrorContract({ status: "failed", approved: false, merged: false, error: error.message });
      throw error;
    }
    let applied = false;
    let mergeResult = null;
    const updateMergeEvidence = (workspace, status) => {
      const lastCycle = result?.cycles?.at(-1);
      if (!lastCycle?.evidence) return;
      lastCycle.evidence = updateCycleEvidence(lastCycle.evidence, { workspace, status });
    };
    if (result.success && !opts.dryRun) {
      try {
        mergeResult = applyWorkspaceDiff(repoRoot, isolated.path);
        applied = mergeResult.applied === true;
        updateMergeEvidence({ isolated_changed_files: mergeResult.files || [], patch_generated: mergeResult.patch_generated === true, patch_preserved: mergeResult.patch_preserved === true, merge_attempted: true, merge_applied: applied }, applied ? "completed" : "merge_failed");
        if (mergeResult.patch_signature) {
          const lastCycle = result.cycles.at(-1);
          lastCycle.evidence = updateCycleEvidence(lastCycle.evidence, { implementation: { patch_signature: mergeResult.patch_signature } });
        }
        if (!applied) throw Object.assign(new Error("Pipeline produced no applicable workspace patch"), { code: "minitok_apply_failed" });
      } catch (applyError) {
        // Do NOT discard paid pipeline output: the patch is preserved at
        // .minitok/last-run.patch (see isolation.js) — surface it clearly.
        const preservedPatch = path.join(repoRoot, ".minitok", "last-run.patch");
        const patchPreserved = fs.existsSync(preservedPatch);
        updateMergeEvidence({ merge_attempted: true, merge_applied: false, patch_preserved: patchPreserved }, "merge_failed");
        if (patchPreserved && result.cycles.at(-1)?.evidence) {
          result.cycles.at(-1).evidence = updateCycleEvidence(result.cycles.at(-1).evidence, { implementation: { patch_signature: sha256(fs.readFileSync(preservedPatch)) } });
        }
        Object.assign(result, createTerminalResult({ ...result, merge_failed: true }, { terminal_status: "merge_failed" }));
        mirrorContract({ status: "failed", approved: result.approved === true, merged: false, error: applyError.message });
        applyError.terminal_status = "merge_failed";
        applyError.message = `${applyError.message}\nThe run itself succeeded; only the final merge into your repository failed.`;
        throw applyError;
      }
    } else if (!result.success && !opts.dryRun) {
      // A run that ended in REJECT/verification-failure still produced paid
      // work. Preserve the generated diff so the customer can inspect or
      // salvage it instead of silently losing everything with the clone.
      try {
        const { preserveWorkspaceDiff } = require("../workspace/isolation");
        const preservedPatch = preserveWorkspaceDiff(repoRoot, isolated.path);
        updateMergeEvidence({ isolated_changed_files: result.cycles.at(-1)?.evidence?.implementation?.changed_files || [], patch_generated: Boolean(preservedPatch), patch_preserved: Boolean(preservedPatch), merge_attempted: false, merge_applied: false }, result.cycles.at(-1)?.evidence?.status || "unknown");
        if (preservedPatch && result.cycles.at(-1)?.evidence) {
          result.cycles.at(-1).evidence = updateCycleEvidence(result.cycles.at(-1).evidence, { implementation: { patch_signature: sha256(fs.readFileSync(preservedPatch)) } });
        }
      } catch {}
    }
    // Terminal state for the operator-visible contract: "completed" only when the
    // final cycle was approved AND its diff reached the repository (`merged`).
    if (result.success && !opts.dryRun && applied) {
      Object.assign(result, createTerminalResult({ ...result, success: true, merge_failed: false }, { terminal_status: "completed", valid_evidence: true }));
      for (const record of result.recovery?.records || []) {
        if (record.recovery_status === "merge_pending") record.recovery_status = "completed";
      }
    } else if (!result.success && result.terminal_status === "unknown") {
      Object.assign(result, createTerminalResult(result));
    }
    const operatorStatus = result.success && applied && !opts.dryRun ? "completed" : result.terminal_status === "completed" ? "completed" : "failed";
    mirrorContract({ status: operatorStatus, approved: result.approved === true, merged: applied });
    // Propagate run evidence out of the disposable clone — the default path
    // removes the isolated workspace, which would otherwise destroy
    // .minitok/evidence/ before it reaches the real repository (README:39-41).
    try {
      const configuredEvidencePath = typeof opts.evidencePath === "string" && opts.evidencePath.trim() ? opts.evidencePath.trim() : path.join(".minitok", "evidence", "runs", "latest.json");
      const evidencePath = path.resolve(isolated.path, configuredEvidencePath);
      const isolatedRoot = path.resolve(isolated.path) + path.sep;
      if (!evidencePath.startsWith(isolatedRoot)) throw new Error("evidencePath must stay inside the workspace");
      const evidence = JSON.parse(fs.readFileSync(evidencePath, "utf-8"));
      if (evidence && evidence.run_id) {
        evidence.cycles = result.cycles.map(cycle => cycle.evidence || cycle);
        evidence.cycle_evidence = result.cycles.map(cycle => cycle.evidence || cycle);
        evidence.terminal_status = result.terminal_status;
        evidence.failure_category = result.failure_category;
        evidence.failure_stage = result.failure_stage;
        evidence.recoverable = result.recoverable;
        evidence.human_escalation_required = result.human_escalation_required;
        evidence.last_cycle_evidence_id = result.last_cycle_evidence_id;
        await recordRunEvidence({ workspaceRoot: repoRoot, ...evidence }, { evidencePath: opts.evidencePath });
      }
    } catch {
      // Evidence propagation is best-effort and must never fail the run.
    }
    return { ...result, isolation: { path: isolated.path, applied, merge: mergeResult ? { applied: mergeResult.applied === true, files: mergeResult.files || [], patch_signature: mergeResult.patch_signature || null } : null } };
  } finally {
    try {
      if (isolated) removeIsolatedWorkspace(isolated.path);
    } finally {
      runLock.release();
    }
  }
}

module.exports = { runPipeline, runPipelineInWorkspace, summarizeRunOutcome, getRepoContext, compactContext, buildRoleOptions, promptConfirmation, approvalRequest, validateApprovalResponse, writeApprovalRequest };
