import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const pkg = JSON.parse(await readFile("package.json", "utf8"));
const requiredScripts = ["validate", "run", "inspect"];
const missing = requiredScripts.filter((name) => typeof pkg.scripts?.[name] !== "string");
const result = {
  passed: pkg.name === "agentflow" && missing.length === 0,
  package_name: pkg.name,
  required_scripts: requiredScripts,
  missing_scripts: missing
};
await writeFile(join(process.env.AGENTFLOW_OUTPUT_DIR, "verification.json"), JSON.stringify(result, null, 2));
