import { sep } from "node:path";
import type {
  CompiledEdge,
  CompiledExecutableNode,
  CompiledGraph,
  CompiledParallelScope,
  CompiledRepeatScope
} from "../../graph/compiled.js";
import { splitQualifiedPath } from "../context/common.js";
import type { RuntimeSession } from "../session.js";
import { workspaceRoots } from "../workspace/fingerprint.js";
import type { WorkspaceSetup } from "../workspace/types.js";

export function usesEphemeralInvestigationWorkspace(node: CompiledExecutableNode): boolean {
  return node.managed_runtime?.kind === "pattern_deep_research"
    && node.managed_runtime.config?.uses_ephemeral_investigation_workspace === true;
}

export type WorkspaceConflict = (first: string, second: string) => boolean;

// An agent's evidence covers its whole checkout and referenced workspaces through
// verification. Parallel commands may otherwise share a checkout by design.
export async function createWorkspaceConflictCheck(
  graph: CompiledGraph,
  bindings: WorkspaceSetup["repo_workspaces"]
): Promise<WorkspaceConflict> {
  const roots = await workspaceRoots(Object.values(bindings));
  const access = new Map(graph.nodes.map(node => {
    const primary = roots.get(node.repo);
    const reads = new Set<string>();
    const reviewsWorkspace = node.kind === "agent" || (node.kind === "check" && node.check_kind === "ai");
    if (primary && (reviewsWorkspace || Object.values(node.declared_artifacts).some(item => item.from === "workspace"))) {
      reads.add(primary);
    }
    for (const item of node.context) {
      if ("ref" in item || item.from === "plugin_file") continue;
      const root = roots.get(splitQualifiedPath(item.path, node.repo).repo_alias);
      if (root) reads.add(root);
    }
    // Local commands run outside the harness sandbox, even under a read-only profile.
    const writes = node.kind === "exec" || (node.kind === "check" && node.check_kind === "deterministic") ||
      (node.kind === "agent" && node.effective_policy.sandbox !== "read-only" && !usesEphemeralInvestigationWorkspace(node));
    return [node.compiled_id, { reads: [...reads], write: writes ? primary : undefined }] as const;
  }));

  function changesInput(writer: string, reader: string): boolean {
    const root = access.get(writer)!.write;
    if (!root) return false;
    return access.get(reader)!.reads.some(path =>
      path === root || path.startsWith(root + sep) || root.startsWith(path + sep)
    );
  }
  return (first, second) => changesInput(first, second) || changesInput(second, first);
}

export interface ReadyNode {
  retry_at_ms?: number;
  compiled_id: string;
  deps_satisfied: string[];
  repeat_scope_id: string | undefined;
  iteration_index: number | undefined;
}

export interface SchedulerTopology {
  incoming_edges_by_node: Map<string, CompiledEdge[]>;
  outgoing_edges_by_node: Map<string, CompiledEdge[]>;
  nodes_by_id: Map<string, CompiledExecutableNode>;
  repeat_scopes_by_id: Map<string, CompiledRepeatScope>;
  repeat_scope_by_body_entry_node: Map<string, string>;
  parallel_scopes_by_node: Map<string, CompiledParallelScope[]>;
}

function buildEdgeIndex(
  edges: CompiledEdge[],
  direction: "from" | "to"
): Map<string, CompiledEdge[]> {
  const index = new Map<string, CompiledEdge[]>();

  for (const edge of edges) {
    const key = edge[direction];
    const current = index.get(key) ?? [];
    current.push(edge);
    index.set(key, current);
  }

  return index;
}

export function buildSchedulerTopology(graph: CompiledGraph): SchedulerTopology {
  const repeat_scopes_by_id = new Map<string, CompiledRepeatScope>(
    graph.scopes
      .filter((scope): scope is CompiledRepeatScope => scope.kind === "repeat")
      .map((scope) => [scope.scope_id, scope])
  );
  const parallel_scope_map = new Map<string, CompiledParallelScope>(
    graph.scopes
      .filter((scope): scope is CompiledParallelScope => scope.kind === "parallel")
      .map((scope) => [scope.scope_id, scope])
  );

  return {
    incoming_edges_by_node: buildEdgeIndex(graph.edges, "to"),
    outgoing_edges_by_node: buildEdgeIndex(graph.edges, "from"),
    nodes_by_id: new Map(graph.nodes.map((node) => [node.compiled_id, node])),
    repeat_scopes_by_id,
    repeat_scope_by_body_entry_node: new Map(
      [...repeat_scopes_by_id.values()].flatMap((scope) =>
        scope.body_entry_node_ids.map((compiledId) => [compiledId, scope.scope_id] as const)
      )
    ),
    parallel_scopes_by_node: new Map(
      graph.nodes.map((node) => [
        node.compiled_id,
        node.scope_stack
          .map((scopeId) => parallel_scope_map.get(scopeId))
          .filter((scope): scope is CompiledParallelScope => Boolean(scope))
      ])
    )
  };
}

export function createReadyNodeKey(readyNode: ReadyNode): string {
  return `${readyNode.compiled_id}::${readyNode.iteration_index ?? 0}`;
}

export function getIncomingEdges(
  topology: SchedulerTopology,
  compiledId: string
): CompiledEdge[] {
  return topology.incoming_edges_by_node.get(compiledId) ?? [];
}

export function getOutgoingEdges(
  topology: SchedulerTopology,
  compiledId: string
): CompiledEdge[] {
  return topology.outgoing_edges_by_node.get(compiledId) ?? [];
}

export function getNodeParallelScopes(
  topology: SchedulerTopology,
  compiledId: string
): CompiledParallelScope[] {
  return topology.parallel_scopes_by_node.get(compiledId) ?? [];
}

export function getRepeatScopeForBodyEntryNode(
  topology: SchedulerTopology,
  compiledId: string
): string | undefined {
  return topology.repeat_scope_by_body_entry_node.get(compiledId);
}

export function isRepeatBodyEntryNode(
  topology: SchedulerTopology,
  compiledId: string,
  repeatScopeId: string
): boolean {
  return topology.repeat_scope_by_body_entry_node.get(compiledId) === repeatScopeId;
}

// Keep historical attempts for audit, but a repaired producer invalidates the
// checks that accepted its old output. The normal scheduler orders their reruns.
export function invalidateDownstreamChecks(
  session: RuntimeSession,
  topology: SchedulerTopology,
  producerId: string
): string[] {
  const invalidated: string[] = [];
  const scope = topology.nodes_by_id.get(producerId)?.repeat_scope_id;
  const pending = [producerId];
  for (const id of pending) {
    for (const edge of getOutgoingEdges(topology, id)) {
      const node = topology.nodes_by_id.get(edge.to);
      if (edge.kind !== "flow" || edge.on !== "passed" || node?.kind !== "check" || node.is_cleanup ||
          node.repeat_scope_id !== scope || session.node_statuses.get(edge.to) !== "passed") continue;
      session.node_statuses.set(edge.to, "pending");
      session.latest_execution_by_compiled_id.delete(edge.to);
      invalidated.push(edge.to);
      pending.push(edge.to);
    }
  }
  return invalidated;
}
