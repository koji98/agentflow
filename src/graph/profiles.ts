import type {
  ArtifactRepairPolicy,
  AuthoredGraphDocument,
  CheckNode,
  ExecutableGraphNode,
  GraphProfile,
  HarnessConfig,
  HarnessIsolationMode,
  CodexHarnessConfig
} from "./authored.js";
import type {
  GraphDiagnostic,
  HarnessName,
  ReasoningEffort,
  SandboxMode,
  WorkspaceBackend
} from "./schema.js";
import { workspaceBackends } from "./schema.js";

export interface EffectiveHarnessConfig extends Omit<HarnessConfig, "isolation"> {
  isolation: HarnessIsolationMode;
}

export interface EffectiveNodePolicy {
  profile_name: string;
  workspace_backend: WorkspaceBackend;
  harness?: HarnessName;
  harness_config?: EffectiveHarnessConfig;
  model?: string;
  reasoning_effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  skip_git_repo_check?: boolean;
  timeout_sec: number;
  idle_timeout_sec?: number;
  command_idle_timeout_sec?: number;
  artifact_repair?: Required<ArtifactRepairPolicy>;
}

export interface EffectiveSupervisorPolicy {
  profile_name: string;
  harness?: HarnessName;
  harness_config?: EffectiveHarnessConfig;
  model?: string;
  reasoning_effort?: ReasoningEffort;
  sandbox?: SandboxMode;
  skip_git_repo_check?: boolean;
  timeout_sec: number;
}

export interface LaunchResolution {
  launch_profile: string;
  workspace_backend: WorkspaceBackend;
  profile?: GraphProfile;
  diagnostics: GraphDiagnostic[];
}

export interface LaunchOverrides {
  launchProfile?: string;
  workspaceBackend?: string;
}

// Last-resort runaway guard for node/harness processes. This is intentionally long:
// graph progress should be bounded by node goals and completion checks, not a short wall-clock budget.
export const builtInTimeoutSeconds = 6 * 60 * 60;
export const reviewTimeoutSeconds = 10 * 60;
export const helperTimeoutSeconds = 30 * 60;
export const workerTimeouts = {
  timeout_sec: 72 * 60 * 60,
  idle_timeout_sec: 60 * 60,
  command_idle_timeout_sec: builtInTimeoutSeconds
};
export const builtInCodexReasoningEffort: ReasoningEffort = "medium";
export const builtInCodexApprovalPolicy = "never";
export const builtInCodexHarnessConfig: CodexHarnessConfig = {
  config: {
    approval_policy: builtInCodexApprovalPolicy
  }
};
export const builtInAgentArtifactRepairPolicy: Required<ArtifactRepairPolicy> = {
  max_attempts: 1
};
export const builtInHarnessConfig: EffectiveHarnessConfig = {
  isolation: "inherit_user"
};

function mergeUnknownRecordMaps(
  base: Record<string, unknown> | undefined,
  overlay: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!base && !overlay) {
    return undefined;
  }

  return {
    ...(base ?? {}),
    ...(overlay ?? {})
  };
}

function mergeCodexHarnessConfig(
  base: CodexHarnessConfig | undefined,
  overlay: CodexHarnessConfig | undefined
): CodexHarnessConfig | undefined {
  if (!base && !overlay) {
    return undefined;
  }

  const config = mergeUnknownRecordMaps(base?.config, overlay?.config);
  const mcp_servers = mergeUnknownRecordMaps(base?.mcp_servers, overlay?.mcp_servers);
  const plugins = mergeUnknownRecordMaps(base?.plugins, overlay?.plugins);
  const notify = overlay?.notify ?? base?.notify;

  return {
    ...(config ? { config } : {}),
    ...(mcp_servers ? { mcp_servers } : {}),
    ...(plugins ? { plugins } : {}),
    ...(notify !== undefined ? { notify } : {})
  };
}

function resolveHarnessConfig(
  launchProfile: GraphProfile | undefined,
  overlayProfile: GraphProfile | undefined,
  defaultIsolation: HarnessIsolationMode
): EffectiveHarnessConfig {
  const launch = launchProfile?.harness_config;
  const overlay = overlayProfile?.harness_config;
  const codex = mergeCodexHarnessConfig(
    mergeCodexHarnessConfig(builtInCodexHarnessConfig, launch?.codex),
    overlay?.codex
  );
  return {
    isolation: overlay?.isolation ?? launch?.isolation ?? defaultIsolation,
    ...(codex ? { codex } : {})
  };
}

function isAiCheck(node: ExecutableGraphNode): node is CheckNode & { check_kind: "ai" } {
  return node.type === "check" && node.check_kind === "ai";
}

export function resolveLaunchConfig(
  document: AuthoredGraphDocument,
  overrides: LaunchOverrides = {}
): LaunchResolution {
  const profiles = document.profiles ?? {};
  const diagnostics: GraphDiagnostic[] = [];
  const fallbackLaunchProfile =
    document.defaults?.launch_profile ?? ("default" in profiles ? "default" : undefined);
  const launch_profile = overrides.launchProfile ?? fallbackLaunchProfile;
  const requestedWorkspaceBackend =
    overrides.workspaceBackend ?? document.defaults?.workspace_backend ?? "inplace";

  if (!launch_profile) {
    diagnostics.push({
      path: "$.defaults.launch_profile",
      message:
        'No launch profile could be resolved. Define defaults.launch_profile or provide a "default" profile.'
    });
  } else if (!(launch_profile in profiles)) {
    diagnostics.push({
      path: "$.defaults.launch_profile",
      message: `Unknown launch profile "${launch_profile}".`
    });
  }

  const workspace_backend = workspaceBackends.includes(requestedWorkspaceBackend as WorkspaceBackend)
    ? (requestedWorkspaceBackend as WorkspaceBackend)
    : undefined;

  if (!workspaceBackends.includes(requestedWorkspaceBackend as WorkspaceBackend)) {
    diagnostics.push({
      path: "$.defaults.workspace_backend",
      message: `Unsupported workspace backend "${requestedWorkspaceBackend}".`
    });
  }

  return {
    launch_profile: launch_profile ?? "",
    workspace_backend: workspace_backend ?? (requestedWorkspaceBackend as WorkspaceBackend),
    ...(launch_profile && launch_profile in profiles ? { profile: profiles[launch_profile] } : {}),
    diagnostics
  };
}

export function resolveExecutableRepoAlias(
  document: AuthoredGraphDocument,
  repoAlias: string | undefined
): string | undefined {
  if (repoAlias) {
    return repoAlias;
  }

  const [onlyRepo] = Object.keys(document.repos);
  return onlyRepo;
}

export function resolveNodePolicy(
  document: AuthoredGraphDocument,
  launch: LaunchResolution,
  node: ExecutableGraphNode
): {
  policy: EffectiveNodePolicy;
  diagnostics: GraphDiagnostic[];
  profile_name: string;
  launch_profile?: GraphProfile;
  node_profile?: GraphProfile;
} {
  const diagnostics: GraphDiagnostic[] = [];
  const launch_profile = launch.profile;
  const runtimeProfile = node.runtime?.profile;
  const profile_name = runtimeProfile ?? launch.launch_profile;
  const node_profile = runtimeProfile ? document.profiles?.[runtimeProfile] : undefined;

  if (runtimeProfile && !node_profile) {
    diagnostics.push({
      path: `$.graph.${node.id}.runtime.profile`,
      message: `Node references unknown profile "${runtimeProfile}".`
    });
  }

  const artifact_repair =
    node.type === "agent"
      ? {
          max_attempts:
            node.artifact_repair?.max_attempts ??
            node_profile?.artifact_repair?.max_attempts ??
            launch_profile?.artifact_repair?.max_attempts ??
            builtInAgentArtifactRepairPolicy.max_attempts
        }
      : undefined;

  let harness: HarnessName | undefined;
  let model: string | undefined;
  let reasoning_effort: ReasoningEffort | undefined;
  let sandbox: SandboxMode | undefined;
  let skip_git_repo_check: boolean | undefined;
  let harness_config: EffectiveHarnessConfig | undefined;

  if (node.type === "agent" || isAiCheck(node)) {
    // An exec-only launch profile need not configure a harness. Its command
    // defaults do not become Codex settings when a node selects its own profile.
    const inherited = launch_profile?.harness ? launch_profile : undefined;
    harness = node_profile?.harness ?? inherited?.harness;
    if (harness) {
      const ai = isAiCheck(node);
      const checkDefaults = ai ? node_profile?.ai_check_defaults : undefined;
      const launchCheckDefaults = ai ? inherited?.ai_check_defaults : undefined;
      harness_config = resolveHarnessConfig(inherited, node_profile, ai ? "isolated" : builtInHarnessConfig.isolation);
      model = node.model ?? checkDefaults?.model ?? node_profile?.model ?? launchCheckDefaults?.model ?? inherited?.model;
      reasoning_effort = node.reasoning_effort ?? checkDefaults?.reasoning_effort ?? node_profile?.reasoning_effort ??
        launchCheckDefaults?.reasoning_effort ?? inherited?.reasoning_effort ?? builtInCodexReasoningEffort;
      skip_git_repo_check = node_profile?.skip_git_repo_check ?? inherited?.skip_git_repo_check;
    } else {
      diagnostics.push({
        path: `$.graph.${node.id}.runtime.profile`,
        message: `${node.type} nodes require a resolved harness from the launch or node profile.`
      });
    }
    sandbox =
      node.type === "agent"
        ? node.sandbox ?? node_profile?.sandbox ?? launch_profile?.sandbox ?? "workspace-write"
        : "read-only";
  }

  return {
    policy: {
      profile_name,
      workspace_backend: launch.workspace_backend,
      ...(harness ? { harness } : {}),
      ...(harness_config ? { harness_config } : {}),
      ...(model ? { model } : {}),
      ...(reasoning_effort ? { reasoning_effort } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(skip_git_repo_check !== undefined ? { skip_git_repo_check } : {}),
      ...(node.type === "agent" ? workerTimeouts : { timeout_sec: isAiCheck(node) ? reviewTimeoutSeconds : builtInTimeoutSeconds }),
      ...(artifact_repair ? { artifact_repair } : {})
    },
    diagnostics,
    profile_name,
    ...(launch_profile ? { launch_profile } : {}),
    ...(node_profile ? { node_profile } : {})
  };
}

export function resolveSupervisorPolicy(
  document: AuthoredGraphDocument,
  launch: LaunchResolution
): {
  policy?: EffectiveSupervisorPolicy;
  diagnostics: GraphDiagnostic[];
  profile_name?: string;
  launch_profile?: GraphProfile;
  supervisor_profile?: GraphProfile;
} {
  const profile_name = document.supervision.profile;
  const diagnostics: GraphDiagnostic[] = [];
  const launch_profile = launch.profile;
  const supervisor_profile = document.profiles?.[profile_name];

  if (!supervisor_profile) {
    diagnostics.push({
      path: "$.supervision.profile",
      message: `supervision.profile references unknown profile "${profile_name}".`
    });
    return {
      diagnostics,
      profile_name,
      ...(launch_profile ? { launch_profile } : {})
    };
  }

  const inherited = launch_profile?.harness ? launch_profile : undefined;
  const harness = supervisor_profile.harness ?? inherited?.harness;
  const harness_config = harness
    ? { ...resolveHarnessConfig(inherited, supervisor_profile, "isolated"), isolation: "isolated" as const }
    : undefined;
  const timeout_sec = builtInTimeoutSeconds;
  const model = supervisor_profile.model ?? inherited?.model;
  const reasoning_effort = supervisor_profile.reasoning_effort ?? inherited?.reasoning_effort ?? builtInCodexReasoningEffort;
  const sandbox = supervisor_profile.sandbox ?? launch_profile?.sandbox ?? "read-only";
  const skip_git_repo_check = supervisor_profile.skip_git_repo_check ?? inherited?.skip_git_repo_check;

  if (!harness) {
    diagnostics.push({
      path: "$.supervision.profile",
      message: "supervision.profile must resolve a harness from the supervisor or launch profile."
    });
  }

  return {
    policy: {
      profile_name,
      ...(harness ? { harness } : {}),
      ...(harness_config ? { harness_config } : {}),
      ...(model ? { model } : {}),
      ...(reasoning_effort ? { reasoning_effort } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(skip_git_repo_check !== undefined ? { skip_git_repo_check } : {}),
      timeout_sec
    },
    diagnostics,
    profile_name,
    ...(launch_profile ? { launch_profile } : {}),
    supervisor_profile
  };
}
