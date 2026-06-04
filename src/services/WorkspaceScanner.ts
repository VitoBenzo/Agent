import * as vscode from "vscode";
import { toRelativeWorkspacePath } from "../utils/path";

export interface WorkspaceFile {
  uri: vscode.Uri;
  path: string;
  language: string;
  content: string;
}

export interface CursorFunctionContext {
  path: string;
  name: string;
  code: string;
}

const INCLUDED = "**/*.{ts,tsx,js,jsx,py,go,md,json}";
const EXCLUDED = "**/{node_modules,.git,dist,out,build,coverage,.next}/**";

export class WorkspaceScanner {
  private readonly decoder = new TextDecoder("utf8");

  async listFiles(limit = 300): Promise<vscode.Uri[]> {
    return await vscode.workspace.findFiles(INCLUDED, EXCLUDED, limit);
  }

  async readFile(uri: vscode.Uri, maxChars = 12000): Promise<WorkspaceFile> {
    const raw = await vscode.workspace.fs.readFile(uri);
    const content = this.decoder.decode(raw).slice(0, maxChars);

    return {
      uri,
      path: toRelativeWorkspacePath(uri.fsPath),
      language: this.detectLanguage(uri),
      content
    };
  }

  async getCurrentFileContext(maxChars = 12000): Promise<WorkspaceFile | undefined> {
    const active = vscode.window.activeTextEditor;
    if (!active) {
      return undefined;
    }

    return await this.readFile(active.document.uri, maxChars);
  }

  getSelectionContext(maxChars = 8000): { path: string; selection: string } | undefined {
    const active = vscode.window.activeTextEditor;
    if (!active) {
      return undefined;
    }

    const selected = active.document.getText(active.selection).trim();
    if (!selected) {
      return undefined;
    }

    return {
      path: toRelativeWorkspacePath(active.document.uri.fsPath),
      selection: selected.slice(0, maxChars)
    };
  }

  async getCursorFunctionContext(maxChars = 10000): Promise<CursorFunctionContext | undefined> {
    const active = vscode.window.activeTextEditor;
    if (!active) {
      return undefined;
    }

    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      "vscode.executeDocumentSymbolProvider",
      active.document.uri
    );
    if (!symbols || symbols.length === 0) {
      return undefined;
    }

    const cursor = active.selection.active;
    const functionKinds = new Set<vscode.SymbolKind>([
      vscode.SymbolKind.Function,
      vscode.SymbolKind.Method,
      vscode.SymbolKind.Constructor
    ]);

    const collect = (nodes: vscode.DocumentSymbol[], out: vscode.DocumentSymbol[]): void => {
      for (const node of nodes) {
        out.push(node);
        if (node.children && node.children.length > 0) {
          collect(node.children, out);
        }
      }
    };

    const flat: vscode.DocumentSymbol[] = [];
    collect(symbols, flat);

    const matches = flat
      .filter((s) => functionKinds.has(s.kind) && s.range.contains(cursor))
      .sort((a, b) => {
        const lenA = a.range.end.line - a.range.start.line;
        const lenB = b.range.end.line - b.range.start.line;
        return lenA - lenB;
      });

    const target = matches[0];
    if (!target) {
      return undefined;
    }

    const code = active.document.getText(target.range).slice(0, maxChars).trim();
    if (!code) {
      return undefined;
    }

    return {
      path: toRelativeWorkspacePath(active.document.uri.fsPath),
      name: target.name,
      code
    };
  }

  async keywordSearch(query: string, maxResults = 8): Promise<WorkspaceFile[]> {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 3)
      .slice(0, 8);

    const files = await this.listFiles(200);
    const scored: Array<{ score: number; file: WorkspaceFile }> = [];

    for (const uri of files) {
      try {
        const file = await this.readFile(uri, 6000);
        const haystack = `${file.path}\n${file.content}`.toLowerCase();
        const score = terms.reduce((acc, term) => acc + (haystack.includes(term) ? 1 : 0), 0);
        if (score > 0) {
          scored.push({ score, file });
        }
      } catch {
        // Skip unreadable files.
      }
    }

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults)
      .map((item) => item.file);
  }

  private detectLanguage(uri: vscode.Uri): string {
    const ext = uri.path.split(".").pop()?.toLowerCase() ?? "";
    if (ext === "ts" || ext === "tsx") return "typescript";
    if (ext === "js" || ext === "jsx") return "javascript";
    if (ext === "py") return "python";
    if (ext === "go") return "go";
    if (ext === "md") return "markdown";
    return ext || "text";
  }
}
