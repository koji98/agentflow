import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { runEngineeringParityCriterion, walkFiles } from "../agentflow-engineering-parity/graders/engineering-parity.mjs";

const sharedOracle = { validation_commands: ["npm test"], allowed_changed_globs: ["src/**"] };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function loadWithheld(scenarioDir) {
  const repo = join(scenarioDir, "repo");
  const files = walkFiles(repo, () => true).sort().map(path => [relative(repo, path), readFileSync(path)]);
  const checks = readFileSync(join(scenarioDir, "withheld.test.js"));
  const hashes = Object.fromEntries(files.map(([name, data]) => [name, digest(data)]));

  return diff => {
    const cwd = mkdtempSync(join(tmpdir(), "agentflow-behavior-"));
    try {
      for (const [name, data] of files) {
        const dest = join(cwd, name);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, data);
      }
      if (diff) {
        execFileSync("git", ["apply", "--include=src/**", "--whitespace=nowarn", "-"], {
          cwd, input: diff, stdio: "pipe", timeout: 30000,
          env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd) }
        });
      }
      const path = "test/withheld.test.js";
      writeFileSync(join(cwd, path), checks, { flag: "wx" });
      const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", path], {
        cwd, timeout: 30000, encoding: "utf8"
      });
      if (run.error) throw run.error;
      const total = Number(run.stdout.match(/^# tests (\d+)$/m)?.[1] ?? 0);
      const passed = Number(run.stdout.match(/^# pass (\d+)$/m)?.[1] ?? 0);
      return {
        passed: run.status === 0 && total === 5 && passed === total,
        total,
        passed_count: passed,
        fixture_hashes: hashes,
        checks_sha256: digest(checks),
        submission_sha256: digest(diff),
        exit_code: run.status,
        stdout: run.stdout,
        stderr: run.stderr
      };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runEngineeringParityCriterion(process.env, process.cwd(), { loadWithheld, sharedOracle });
}
