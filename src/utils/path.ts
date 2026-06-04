import * as path from "node:path";
import * as vscode from "vscode";

export const getWorkspaceRoot = (): string | undefined => {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
};

export const toRelativeWorkspacePath = (absPath: string): string => {
  const root = getWorkspaceRoot();
  if (!root) {
    return absPath;
  }

  return path.relative(root, absPath).replace(/\\/g, "/");
};

export const resolveInWorkspace = (relativePath: string): vscode.Uri | undefined => {
  const root = getWorkspaceRoot();
  if (!root) {
    return undefined;
  }

  const normalized = relativePath.replace(/^\/+/, "");
  return vscode.Uri.file(path.join(root, normalized));
};
