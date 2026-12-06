import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { ResolvedTool } from "../../graph/compiled.js";

export type OperationStatus = "unknown" | "running" | "completed" | "failed";
export interface Operation {
  id: string;
  request: string;
  binding: string;
  receipt: string | null;
  status: OperationStatus;
  handle: string | null;
}

export interface OperationResult {
  exit_code: number;
  stdout: string;
  stderr: string;
}

export const observeFlag = "--agentflow-observe";

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function toolScope(scope: string, tool: ResolvedTool): string {
  return JSON.stringify([scope, tool.source.alias, tool.source.tool]);
}

function databasePath(runtimeDir: string): string {
  return join(runtimeDir, "managed-operations.sqlite");
}

export function operationScope(runId: string, compiledId: string, iterationIndex?: number) {
  return JSON.stringify([runId, compiledId, iterationIndex ?? null]);
}

export interface PendingOperation { tool: string; id: string; status: "running" | "unknown" }

async function undeliveredOperations(runtimeDir: string, scope: string, tools: ResolvedTool[]): Promise<{ tool: string; id: string; status: OperationStatus }[]> {
  const path = databasePath(runtimeDir);
  if (!tools.length || !existsSync(path)) return [];
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'operations'").get()) return [];
    const query = db.prepare("SELECT id,status FROM operations WHERE scope=? AND delivered=0");
    return tools.flatMap(tool => {
      const row = query.get(toolScope(scope, tool));
      if (!row) return [];
      return [{ tool: tool.callable_name, id: String(row.id), status: row.status as OperationStatus }];
    });
  } finally {
    db.close();
  }
}

export async function pendingOperations(runtimeDir: string, scope: string, tools: ResolvedTool[]): Promise<PendingOperation[]> {
  return (await undeliveredOperations(runtimeDir, scope, tools)).filter((row): row is PendingOperation =>
    row.status === "running" || row.status === "unknown");
}

export async function pendingOperationGuidance(runtimeDir: string, scope: string, tools: ResolvedTool[]): Promise<string[]> {
  const pending = await undeliveredOperations(runtimeDir, scope, tools);
  return pending.map(row => `- ${row.tool} operation ${row.id} is ${row.status}. ${row.status === "completed" || row.status === "failed" || tools.find(tool => tool.callable_name === row.tool)?.operation_status_path
    ? `Observe it with \`${row.tool} ${observeFlag} ${row.id}\`.`
    : "Reconcile its external effect using authorized read-only evidence."}`);
}

export async function openOperationJournal(runtimeDir: string): Promise<DatabaseSync> {
  const { DatabaseSync } = await import("node:sqlite");
  const path = databasePath(runtimeDir);
  // Terminal receipts can contain private plugin output, just like the debug sidecars.
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS operations(
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, request TEXT NOT NULL,
      grant_hash TEXT NOT NULL, binding TEXT NOT NULL, status TEXT NOT NULL, handle TEXT,
      receipt TEXT, delivered INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS unsettled_operations ON operations(scope) WHERE delivered=0;
    CREATE INDEX IF NOT EXISTS operation_requests ON operations(scope,request);`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Claim the export before spawning. Keep the transaction short so a slow external
// job never owns the database lock. An interrupted claimant leaves its ID intact.
export function claimOperation(db: DatabaseSync, scope: string, tool: ResolvedTool, args: string[], workspace: string) {
  const key = toolScope(scope, tool);
  const request = digest(JSON.stringify([args, relative(workspace, process.cwd())]));
  const grant = digest(JSON.stringify([tool.executable_path, tool.config, tool.credentials, tool.operation_status_path]));
  const observe = args[0] === observeFlag;
  db.exec("BEGIN IMMEDIATE");
  try {
    let row;
    if (observe) {
      row = db.prepare("SELECT * FROM operations WHERE scope=? AND id=?").get(key, args[1] ?? "");
      if (!row || args.length !== 2) throw new Error("Unknown operation ID for this granted tool.");
    } else {
      if (tool.operation_status_path) {
        row = db.prepare("SELECT * FROM operations WHERE scope=? AND request=? ORDER BY rowid DESC LIMIT 1").get(key, request);
      }
      row ??= db.prepare("SELECT * FROM operations WHERE scope=? AND delivered=0").get(key);
    }
    if (row && row.grant_hash !== grant) throw new Error(`Operation ${row.id} belongs to a different tool grant.`);
    // Consuming a previously committed result requires no executable or remote lookup.
    const binding = row?.receipt ? String(row.binding) : tool.operation_status_path
      ? digest(JSON.stringify([digest(readFileSync(tool.executable_path)), digest(readFileSync(tool.operation_status_path))]))
      : "opaque";
    if (row && row.binding !== binding) throw new Error(`Operation ${row.id} belongs to a different tool configuration. Reconcile the original operation.`);
    const previous = row as unknown as Operation | undefined;
    const operation = previous ?? { id: randomUUID(), request, binding, receipt: null, status: "unknown" as const, handle: null };
    if (!previous) {
      db.prepare("INSERT INTO operations(id,scope,request,grant_hash,binding,status) VALUES (?,?,?,?,?,'unknown')")
        .run(operation.id, key, request, grant, binding);
    }
    db.exec("COMMIT");
    return { operation, dispatch: !previous, differentRequest: !!previous && !observe && previous.request !== request };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function readObservation(text: string, operation: Operation): { status: OperationStatus; handle?: string } | undefined {
  try {
    const value = JSON.parse(text);
    if (value?.operation_id !== operation.id || !["running", "unknown", "completed", "failed"].includes(value.status)) return;
    const handle = value.handle;
    if (handle !== undefined && (typeof handle !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(handle))) return;
    if (operation.handle && operation.handle !== handle) return;
    return { status: value.status, ...(handle ? { handle } : {}) };
  } catch {
    return undefined;
  }
}

export function recordObservation(db: DatabaseSync, operation: Operation, status: OperationStatus, handle: string | undefined, result: OperationResult) {
  // A slow observer cannot undo a terminal verdict or replace a bound external handle.
  const receipt = status === "completed" || status === "failed" ? JSON.stringify(result) : null;
  db.prepare(`UPDATE operations SET status=?, receipt=?, handle=COALESCE(handle,?)
    WHERE id=? AND status IN ('running','unknown') AND (handle IS NULL OR handle=?)`)
    .run(status, receipt, handle ?? null, operation.id, handle ?? null);
  return db.prepare("SELECT status,handle,receipt FROM operations WHERE id=?").get(operation.id) as unknown as Pick<Operation, "status" | "handle" | "receipt">;
}
