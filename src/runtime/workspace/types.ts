import type { WorkspaceBackend } from "../../graph/schema.js";

export interface WorkspaceBackendBinding {
  repo_alias: string;
  source_path: string;
  workspace_path: string;
  backend: WorkspaceBackend;
  base_commit?: string;
}

export interface WorkspaceSetup {
  backend: WorkspaceBackend;
  repo_workspaces: Record<string, WorkspaceBackendBinding>;
  cleanup: () => Promise<void>;
}

export interface WorkspaceBackendOptions {
  run_root: string;
  repo_sources: Record<string, string>;
}

export interface NodeWorkspaceSnapshot {
  head_sha: string;
  tree_sha: string;
  index_sha: string;
  worktree_entries?: Record<string, string>;
  untracked_files: string[];
  status_text: string;
  capture_error?: string;
}

export interface NodeWorkspaceChangedFile {
  path: string;
  change_kind: "tracked" | "untracked_added" | "untracked_modified" | "untracked_deleted";
}

export interface NodeWorkspaceDiff {
  status_text_after: string;
  diff_patch: string;
  changed_files: NodeWorkspaceChangedFile[];
  deleted_untracked: string[];
  capture_error?: string;
}

export interface NodeWorkspaceChangeArtifacts {
  baseline_tree?: string;
  after_tree?: string;
  baseline_path: string;
  after_path: string;
  status_path: string;
  diff_patch_path: string;
  changed_files_path: string;
  capture_error_path?: string;
  changed_file_count: number;
  status: "captured" | "degraded";
}

export interface NodeWorkspaceRestoreResult {
  status: "passed" | "partial" | "failed";
  strategy: "restore_failed_attempt_changes";
  cleaned_files: string[];
  skipped_files: Array<{
    path: string;
    reason: string;
  }>;
  errors: string[];
}
