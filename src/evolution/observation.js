"use strict";

/**
 * Observation recorder — append-only JSONL observation artifacts.
 *
 * CV-82 OBSERVATION requirement: each pipeline stage/cycle emits a sanitized
 * observation event. Events are appended to:
 *   <repo>/.minitok/observations/<run_id>.jsonl   (per-run artifact)
 *   <repo>/.minitok/observations/latest.jsonl      (reset at run start)
 *
 * Security: every event passes through redact() before writing.
 * Prompts, credentials, and raw model responses are NEVER stored.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { redact } = require("../run-evidence");

const OBSERVATIONS_DIR = path.join(".minitok", "observations");

class ObservationRecorder {
  /**
   * @param {string} repoRoot - absolute path to the repository root
   * @param {string} runId - unique run identifier
   */
  constructor(repoRoot, runId) {
    this._dir = path.join(repoRoot, OBSERVATIONS_DIR);
    this._runId = runId;
    this._runFile = path.join(this._dir, `${runId}.jsonl`);
    this._latestFile = path.join(this._dir, "latest.jsonl");
    this._events = [];
    this._initialized = false;
  }

  /**
   * Initialize observation files. Called once at run start.
   * latest.jsonl is truncated (fresh run); the per-run file is created.
   */
  initialize() {
    if (this._initialized) return;
    fs.mkdirSync(this._dir, { recursive: true });
    // Truncate latest.jsonl for the new run
    fs.writeFileSync(this._latestFile, "", { encoding: "utf-8" });
    this._initialized = true;
  }

  /**
   * Append a single observation event.
   * @param {object} event - must include at minimum { cycle, stage, action }
   *   Optional: provider, model, input_tokens, output_tokens, files, status, error
   */
  append(event) {
    if (!this._initialized) this.initialize();
    const record = redact({
      ts: new Date().toISOString(),
      run_id: this._runId,
      ...event,
    });
    // Never store prompts, credentials, or raw responses
    delete record.prompt;
    delete record.raw_response;
    delete record.credential;
    delete record.authorization;
    const line = JSON.stringify(record) + "\n";
    try {
      fs.appendFileSync(this._runFile, line, { encoding: "utf-8" });
      fs.appendFileSync(this._latestFile, line, { encoding: "utf-8" });
      this._events.push(record);
    } catch (err) {
      // Best-effort: observation failure must not block the pipeline
      console.warn(`[warn] Could not write observation: ${err.message}`);
    }
  }

  /** Get the number of recorded events. */
  get count() { return this._events.length; }

  /** Get the per-run observation file path. */
  get runFilePath() { return this._runFile; }

  /** Get the latest observation file path. */
  get latestFilePath() { return this._latestFile; }

  /** Compute SHA-256 hash of the run observation file. */
  hash() {
    try {
      const content = fs.readFileSync(this._runFile, "utf-8");
      return crypto.createHash("sha256").update(content).digest("hex");
    } catch {
      return null;
    }
  }
}

module.exports = { ObservationRecorder, OBSERVATIONS_DIR };
