import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const workList = JSON.parse(await readFile(process.env.AGENTFLOW_CONTEXT_WORK_ITEMS, "utf8"));
const items = Array.isArray(workList.items) ? workList.items : [];
const passed = workList.status === "completed" && items.length > 0 && items.every((item, index) =>
  item?.id === `w${index + 1}`
  && item.status === "completed"
  && typeof item.summary === "string"
  && item.summary.trim().length > 0
);
const result = { passed, status: workList.status, item_count: items.length };
await writeFile(join(process.env.AGENTFLOW_OUTPUT_DIR, "verification.json"), JSON.stringify(result, null, 2));
process.exitCode = passed ? 0 : 1;
