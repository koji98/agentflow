import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";

import type { OperationStatus, PendingOperation } from "../tools/operations.js";
import { resolveExecutionHumanDebugToolDirectory } from "../../artifacts/paths.js";

type Scope = { runId: string; executionId: string };

interface ToolReceipt {
  source: "codex_mcp" | "plugin_cli";
  server?: string;
  tool: string;
  status: OperationStatus;
  compare: ReturnType<typeof resultFields>;
}

export interface NativeToolReceipts extends Scope {
  calls: ToolReceipt[];
  omitted: number;
}

export const maxToolReceipts = 8;
const maxOutputBytes = 128 * 1024;
const token = /[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;
const isName = (value: unknown): value is string =>
  typeof value === "string" && /^[\w.:-]{1,80}$/u.test(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function parse(text: unknown): unknown {
  if (typeof text === "string" && text.length <= maxOutputBytes) {
    try {
      return JSON.parse(text);
    } catch {
      // Opaque tool output contributes call status only.
    }
  }
  return undefined;
}

// Retain bounded values privately until submitted excerpts exist. Serializing
// a receipt only exposes its identity and status.
function resultFields(data: unknown) {
  const fields = new Map<string, string>();
  function visit(value: unknown, prefix = "") {
    if (!isObject(value)) return;
    for (const key of Object.keys(value).slice(0, 16)) {
      if (fields.size >= 6) break;
      if (!/^[a-z][\w-]{0,31}$/iu.test(key) || /token|secret|pass(word|wd)|auth|key|cookie|credent|bearer|session/iu.test(key)) continue;
      const entry = value[key];
      if (!prefix && isObject(entry)) {
        visit(entry, key + ".");
      } else if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
        const text = String(entry);
        if (text.length <= 80 && text.match(token)?.[0] === text) {
          fields.set(prefix + key, text);
        }
      }
    }
  }
  visit(data);
  return (excerpts: string, tokens: ReadonlySet<string>) => {
    const matched: Record<string, string> = Object.create(null);
    const absent_from_excerpts: string[] = [];
    for (const [key, value] of fields) {
      if (tokens.has(value)) matched[key] = value;
      else if (!excerpts.includes(value)) absent_from_excerpts.push(key);
    }
    return { matched, absent_from_excerpts };
  };
}

export function captureMcpReceipt(item: unknown): ToolReceipt | undefined {
  if (!isObject(item) || item.type !== "mcp_tool_call" || !isName(item.tool) || !isName(item.server) ||
      (item.status !== "completed" && item.status !== "failed")) return undefined;
  const result = isObject(item.result) ? item.result : undefined;
  const failed = item.status === "failed" || item.error != null || result?.is_error === true || result?.isError === true;
  const block = Array.isArray(result?.content) && result.content.length === 1 ? result.content[0] : undefined;
  const data = result?.structured_content ?? (block?.type === "text" ? parse(block.text) : undefined);
  return {
    source: "codex_mcp", server: item.server, tool: item.tool, status: failed ? "failed" : "completed",
    compare: resultFields(failed ? undefined : data)
  };
}

async function readLedgerFile(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const { size } = stat;
      if (size > maxBytes || !stat.isFile()) return undefined;
      const { buffer, bytesRead } = await file.read(Buffer.alloc(size));
      return bytesRead === size ? buffer.toString("utf8") : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

interface ReceiptOptions extends Scope {
  executionDir: string;
  pluginTools: string[];
  claims: string;
  native?: NativeToolReceipts | undefined;
  pending?: PendingOperation[];
}

async function pluginReceipts(options: ReceiptOptions): Promise<{ calls: ToolReceipt[]; omitted: number }> {
  const calls: ToolReceipt[] = [];
  let omitted = 0;
  if (!options.pluginTools.length) return { calls, omitted };
  const dir = resolveExecutionHumanDebugToolDirectory(options.executionDir);
  const root = await realpath(options.executionDir).catch(() => undefined);
  if (!root || await realpath(dir).catch(() => undefined) !== resolveExecutionHumanDebugToolDirectory(root)) return { calls, omitted };
  const lines = await readLedgerFile(join(dir, "index.jsonl"), 512 * 1024);
  const records = (lines?.split("\n") ?? []).map(parse).filter(isObject);
  for (const record of records) {
    if (record.kind !== "plugin_tool" || record.run_id !== options.runId || record.execution_id !== options.executionId ||
        !isName(record.tool) || !options.pluginTools.includes(record.tool) || !Number.isInteger(record.exit_code) ||
        !Array.isArray(record.argv) || (record.argv.length === 1 && ["--help", "-h"].includes(record.argv[0]))) continue;
    if (calls.length >= maxToolReceipts) {
      omitted++;
      continue;
    }
    const path = record.output_path;
    let output: unknown;
    if (record.exit_code === 0 && typeof path === "string" && /^\d{4,}-output\.json$/u.test(basename(path)) &&
        path === join(dir, basename(path)) && !records.some(other => other !== record && other.output_path === path)) {
      output = parse(await readLedgerFile(path, maxOutputBytes));
    }
    const status = record.operation_status;
    calls.push({
      source: "plugin_cli", tool: record.tool,
      status: status === "running" || status === "unknown" ? status : record.exit_code === 0 ? "completed" : "failed",
      compare: resultFields(isObject(output) && output.exit_code === 0 ? parse(output.stdout) : undefined)
    });
  }
  return { calls, omitted };
}

export async function buildToolReceiptEvidence(options: ReceiptOptions): Promise<string | undefined> {
  const native = options.native?.runId === options.runId && options.native.executionId === options.executionId
    ? options.native : undefined;
  const plugins = await pluginReceipts(options);
  const receipts = [...(native?.calls ?? []), ...plugins.calls];
  if (!receipts.length && !options.pending?.length) return undefined;

  const tokens = new Set(options.claims.match(token));
  const calls = [];
  let remaining = 4096;
  for (const { compare, ...identity } of receipts) {
    const call = { ...identity, ...compare(options.claims, tokens) };
    remaining -= Buffer.byteLength(JSON.stringify(call));
    if (remaining < 0) break;
    calls.push(call);
  }
  const omitted_calls = plugins.omitted + (native?.omitted ?? 0) + receipts.length - calls.length;
  return JSON.stringify({ calls, omitted_calls, ...(options.pending?.length ? { unsettled_node_operations: options.pending } : {}) });
}
