"use strict";

/**
 * Feedback recorder — per-run feedback artifacts.
 *
 * CV-82 FEEDBACK requirement: at run termination, record the failure/success
 * cause and the adjustment to apply to the next run.
 *
 * Path: <repo>/.minitok/feedback/<run_id>.json
 *
 * Schema:
 * {
 *   "run_id": "...",
 *   "status": "success|failure",
 *   "failure_category": "test|timeout|api_error|...",
 *   "failure_stage": "verification|review|merge|...",
 *   "summary": "...",
 *   "repair_action": "increase max_cycles to 4",
 *   "applied_to_next_run": false,
 *   "patterns": [...],       // from analyzeFailurePatterns
 *   "policy_recommendation": { recommended: {...}, reasons: [...] }
 * }
 */

const fs = require("fs");
const path = require("path");
const { redact } = require("../run-evidence");

const FEEDBACK_DIR = path.join(".minitok", "feedback");

class FeedbackRecorder {
  /**
   * @param {string} repoRoot - absolute path to the repository root
   */
  constructor(repoRoot) {
    this._dir = path.join(repoRoot, FEEDBACK_DIR);
  }

  /**
   * Write a feedback artifact for a completed run.
   * @param {object} feedback
   * @param {string} feedback.run_id
   * @param {string} feedback.status - "success" | "failure"
   * @param {string|null} feedback.failure_category
   * @param {string|null} feedback.failure_stage
   * @param {string} feedback.summary
   * @param {string|null} feedback.repair_action - what to change next run
   * @param {boolean} feedback.applied_to_next_run - whether this was applied
   * @param {Array} [feedback.patterns] - from analyzeFailurePatterns
   * @param {object} [feedback.policy_recommendation] - from recommendPolicy
   * @param {string|null} [feedback.observation_file] - per-run observation JSONL path
   * @param {string|null} [feedback.observation_hash] - SHA-256 of the observation file
   */
  record(feedback) {
    fs.mkdirSync(this._dir, { recursive: true });
    const file = path.join(this._dir, `${feedback.run_id}.json`);
    const sanitized = redact(feedback);
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(sanitized, null, 2), { encoding: "utf-8", mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      console.warn(`[warn] Could not write feedback artifact: ${err.message}`);
    }
    return file;
  }

  /**
   * Read the most recent feedback file (for cross-run adaptation).
   * Sorted by mtime, not filename — run IDs are UUIDs, so lexicographic
   * order would return an arbitrary run.
   * @returns {object|null}
   */
  latest() {
    try {
      const files = fs.readdirSync(this._dir)
        .filter(f => f.endsWith(".json"))
        .map(f => {
          const full = path.join(this._dir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length === 0) return null;
      return JSON.parse(fs.readFileSync(files[0].full, "utf-8"));
    } catch {
      return null;
    }
  }

  /** Get the feedback directory path. */
  get dir() { return this._dir; }
}

module.exports = { FeedbackRecorder, FEEDBACK_DIR };
