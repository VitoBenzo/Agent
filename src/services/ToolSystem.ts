import * as vscode from "vscode";
import * as path from "node:path";
import { getWorkspaceRoot, resolveInWorkspace, toRelativeWorkspacePath } from "../utils/path";
import { WorkspaceScanner } from "./WorkspaceScanner";

export interface FileEdit {
  path: string;
  content: string;
}

export interface ParsedEditsResult {
  edits: FileEdit[];
  error?: string;
}

type JsonSchemaType = "string";

interface ToolParameterSchema {
  type: "object";
  properties: Record<string, { type: JsonSchemaType }>;
  required: string[];
}

export interface ToolDefinition {
  name: "readFile" | "writeFile" | "searchCode";
  description: string;
  parameters: ToolParameterSchema;
}

export interface StructuredToolCall {
  tool: string;
  arguments: Record<string, unknown>;
}

interface ParseToolCallResult {
  call?: StructuredToolCall;
  error?: string;
}

export interface ExecuteToolCallResult {
  ok: boolean;
  output: string;
  errorCode?: "TOOL_NOT_FOUND" | "INVALID_ARGUMENTS";
}

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "readFile",
    description: "Read file content from workspace using relative path.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" }
      },
      required: ["path"]
    }
  },
  {
    name: "writeFile",
    description: "Write full file content to workspace path.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" }
      },
      required: ["path", "content"]
    }
  },
  {
    name: "searchCode",
    description: "Keyword search for relevant files in workspace.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" }
      },
      required: ["query"]
    }
  }
];

export class ToolSystem {
  constructor(private readonly scanner: WorkspaceScanner) {}

  getToolDefinitions(): ToolDefinition[] {
    return TOOL_DEFINITIONS;
  }

  parseStructuredToolCall(text: string): ParseToolCallResult {
    const candidate = this.extractCandidateJson(text);
    if (!candidate) {
      return { error: "No JSON tool call found." };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      return { error: "Invalid JSON format for tool call." };
    }

    if (!parsed || typeof parsed !== "object") {
      return { error: "Tool call must be a JSON object." };
    }

    const payload = parsed as Record<string, unknown>;
    const tool = payload.tool;
    const args = payload.arguments;

    if (typeof tool !== "string" || tool.trim().length === 0) {
      return { error: "Tool call requires string field 'tool'." };
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return { error: "Tool call requires object field 'arguments'." };
    }

    return {
      call: {
        tool,
        arguments: args as Record<string, unknown>
      }
    };
  }

  async executeStructuredToolCall(call: StructuredToolCall): Promise<ExecuteToolCallResult> {
    const definition = TOOL_DEFINITIONS.find((toolDef) => toolDef.name === call.tool);
    if (!definition) {
      return {
        ok: false,
        errorCode: "TOOL_NOT_FOUND",
        output: `Tool '${call.tool}' not found.`
      };
    }

    const validation = this.validateArguments(definition, call.arguments);
    if (!validation.ok) {
      return {
        ok: false,
        errorCode: "INVALID_ARGUMENTS",
        output: validation.error
      };
    }

    const output = await this.execute(call);
    return {
      ok: true,
      output
    };
  }

  formatToolSchemaForModel(): string {
    return JSON.stringify(
      {
        tools: TOOL_DEFINITIONS,
        callFormat: {
          tool: "readFile",
          arguments: {
            path: "src/app.ts"
          }
        }
      },
      null,
      2
    );
  }

  parseEditsFromAssistant(message: string): ParsedEditsResult {
    const jsonBlock = this.extractJsonBlock(message);
    if (!jsonBlock) {
      return { edits: [], error: "No JSON edits block found in assistant message." };
    }

    let parsed: { edits?: FileEdit[] };
    try {
      parsed = JSON.parse(jsonBlock) as { edits?: FileEdit[] };
    } catch {
      return { edits: [], error: "Failed to parse JSON edits block." };
    }

    const edits = parsed.edits ?? [];
    if (edits.length === 0) {
      return { edits: [], error: "No edits provided in JSON block." };
    }

    return { edits };
  }

  async showDiffPreview(edits: FileEdit[]): Promise<void> {
    for (const edit of edits) {
      const uri = resolveInWorkspace(edit.path);
      if (!uri) {
        continue;
      }

      const exists = await this.exists(uri);
      const oldContent = exists ? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)) : "";
      const newContent = edit.content;

      const beforeDoc = await vscode.workspace.openTextDocument({
        content: oldContent,
        language: this.languageFromPath(edit.path)
      });
      const afterDoc = await vscode.workspace.openTextDocument({
        content: newContent,
        language: this.languageFromPath(edit.path)
      });

      await vscode.commands.executeCommand(
        "vscode.diff",
        beforeDoc.uri,
        afterDoc.uri,
        `Preview changes: ${edit.path}`
      );
    }
  }

  async applyEditsWithBackup(edits: FileEdit[]): Promise<{ applied: number; backups: number; backupRoot?: string }> {
    const root = getWorkspaceRoot();
    if (!root) {
      return { applied: 0, backups: 0 };
    }

    const stamp = this.timestamp();
    const backupRoot = path.join(root, ".local-agent", "backups", stamp);
    const backupRootUri = vscode.Uri.file(backupRoot);
    await vscode.workspace.fs.createDirectory(backupRootUri);

    let applied = 0;
    let backups = 0;

    for (const edit of edits) {
      const target = resolveInWorkspace(edit.path);
      if (!target) {
        continue;
      }

      const existed = await this.exists(target);
      if (existed) {
        const oldBytes = await vscode.workspace.fs.readFile(target);
        const backupTarget = path.join(backupRoot, `${edit.path}.bak`);
        const backupTargetUri = vscode.Uri.file(backupTarget);
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(backupTarget)));
        await vscode.workspace.fs.writeFile(backupTargetUri, oldBytes);
        backups += 1;
      }

      await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(edit.content));
      applied += 1;
    }

    return { applied, backups, backupRoot: toRelativeWorkspacePath(backupRoot) };
  }

  async applyEditsFromAssistant(message: string): Promise<string> {
    const parsed = this.parseEditsFromAssistant(message);
    if (parsed.error) {
      return parsed.error;
    }

    const result = await this.applyEditsWithBackup(parsed.edits);
    return `Applied ${result.applied} file edit(s), backups created: ${result.backups}.`;
  }

  private async execute(call: StructuredToolCall): Promise<string> {
    switch (call.tool) {
      case "readFile": {
        const filePath = String(call.arguments.path ?? "");
        const uri = resolveInWorkspace(filePath);
        if (!uri) {
          return `readFile failed: cannot resolve path ${filePath}`;
        }
        const file = await this.scanner.readFile(uri, 16000);
        return `readFile(${file.path})\n${file.content}`;
      }
      case "writeFile": {
        const filePath = String(call.arguments.path ?? "");
        const content = String(call.arguments.content ?? "");
        const uri = resolveInWorkspace(filePath);
        if (!uri) {
          return `writeFile failed: cannot resolve path ${filePath}`;
        }
        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
        return `writeFile(${toRelativeWorkspacePath(uri.fsPath)}) ok`;
      }
      case "searchCode": {
        const query = String(call.arguments.query ?? "");
        const hits = await this.scanner.keywordSearch(query, 6);
        return `searchCode(${query}) ->\n${hits.map((h) => `- ${h.path}`).join("\n")}`;
      }
      default:
        return `Unknown tool: ${String(call.tool)}`;
    }
  }

  private extractJsonBlock(text: string): string | undefined {
    const match = text.match(/```json\s*([\s\S]*?)```/);
    if (!match) {
      return undefined;
    }

    return match[1].trim();
  }

  private async exists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  private languageFromPath(filePath: string): string {
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
    if (ext === "ts") return "typescript";
    if (ext === "tsx") return "typescriptreact";
    if (ext === "js") return "javascript";
    if (ext === "jsx") return "javascriptreact";
    if (ext === "py") return "python";
    if (ext === "go") return "go";
    if (ext === "json") return "json";
    if (ext === "md") return "markdown";
    return "plaintext";
  }

  private timestamp(): string {
    const iso = new Date().toISOString();
    return iso.replace(/[:.]/g, "-");
  }

  private extractCandidateJson(text: string): string | undefined {
    const fenced = text.match(/```json\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      return fenced[1].trim();
    }

    const trimmed = text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      return trimmed;
    }

    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first >= 0 && last > first) {
      return trimmed.slice(first, last + 1);
    }

    return undefined;
  }

  private validateArguments(definition: ToolDefinition, args: Record<string, unknown>): { ok: true } | { ok: false; error: string } {
    for (const key of definition.parameters.required) {
      if (!(key in args)) {
        return { ok: false, error: `Missing required argument '${key}' for tool '${definition.name}'.` };
      }
    }

    for (const [key, spec] of Object.entries(definition.parameters.properties)) {
      if (!(key in args)) {
        continue;
      }

      const value = args[key];
      if (spec.type === "string" && typeof value !== "string") {
        return { ok: false, error: `Argument '${key}' for tool '${definition.name}' must be string.` };
      }
    }

    return { ok: true };
  }
}
