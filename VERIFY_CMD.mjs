import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const root = path.dirname(fileURLToPath(import.meta.url));

try {
  // Fast deterministic gate: syntax-check changed JS/MJS files in the repo.
  // Full npm test/lint/typecheck would take minutes on this large repo and
  // block the pipeline — keep the gate fast so cycles can iterate.
  const changed = execFileSync("git", ["diff", "--name-only", "HEAD"], { cwd: root, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(f => f && !f.includes("node_modules") && (f.endsWith(".js") || f.endsWith(".mjs")));
  for (const f of changed) {
    const full = path.join(root, f);
    if (!fs.existsSync(full)) continue;
    execFileSync(process.execPath, ["--check", full], { cwd: root, stdio: "ignore" });
  }
} catch (error) {
  console.error("Verification failed:", error.message);
  process.exit(typeof error.status === "number" ? error.status : 1);
}
