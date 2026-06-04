import * as vscode from "vscode";
import { OllamaService } from "../services/OllamaService";

interface CacheEntry {
  value: string;
  ts: number;
}

export class AIHoverProvider implements vscode.HoverProvider {
  private readonly cache = new Map<string, CacheEntry>();
  private static readonly CACHE_TTL_MS = 5 * 60 * 1000;
  private static readonly CACHE_MAX = 250;

  async provideHover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    if (token.isCancellationRequested) {
      return undefined;
    }

    const symbol = await this.resolveSymbol(document, position);
    const key = `${document.uri.toString()}:${symbol?.range.start.line ?? position.line}:${symbol?.name ?? "line"}`;
    const cached = this.getCached(key);
    if (cached) {
      return new vscode.Hover(new vscode.MarkdownString(cached));
    }

    const snippet = this.buildSnippet(document, position, symbol?.range);
    if (!snippet.trim()) {
      return undefined;
    }

    const model = vscode.workspace.getConfiguration("localAgent").get("defaultModel", "qwen2.5-coder:7b");
    const temperature = vscode.workspace.getConfiguration("localAgent").get("temperature", 0.2);
    const baseUrl = vscode.workspace.getConfiguration("localAgent").get("ollamaBaseUrl", "http://localhost:11434");

    const ollama = new OllamaService(baseUrl);
    const prompt =
      `Explain this code fragment concisely for a developer.\n` +
      `Include: purpose, key logic, potential risks.\n` +
      `Max 6 lines, markdown bullets.\n\n` +
      `Code:\n\`\`\`\n${snippet}\n\`\`\``;

    try {
      const explanation = await ollama.generate({
        model,
        prompt,
        temperature
      });

      if (token.isCancellationRequested) {
        return undefined;
      }

      const text = explanation.trim();
      if (!text) {
        return undefined;
      }

      this.setCached(key, text);
      return new vscode.Hover(new vscode.MarkdownString(text));
    } catch {
      return undefined;
    }
  }

  private async resolveSymbol(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.DocumentSymbol | undefined> {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      "vscode.executeDocumentSymbolProvider",
      document.uri
    );
    if (!symbols || symbols.length === 0) {
      return undefined;
    }

    const flat: vscode.DocumentSymbol[] = [];
    const collect = (nodes: vscode.DocumentSymbol[]) => {
      for (const node of nodes) {
        flat.push(node);
        if (node.children.length > 0) {
          collect(node.children);
        }
      }
    };
    collect(symbols);

    return flat
      .filter((s) => s.range.contains(position))
      .sort((a, b) => {
        const aLen = a.range.end.line - a.range.start.line;
        const bLen = b.range.end.line - b.range.start.line;
        return aLen - bLen;
      })[0];
  }

  private buildSnippet(document: vscode.TextDocument, position: vscode.Position, range?: vscode.Range): string {
    if (range) {
      return document.getText(range).slice(0, 1800);
    }

    const start = Math.max(0, position.line - 4);
    const end = Math.min(document.lineCount - 1, position.line + 4);
    return document.getText(new vscode.Range(start, 0, end, document.lineAt(end).text.length)).slice(0, 1800);
  }

  private getCached(key: string): string | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }

    if (Date.now() - entry.ts > AIHoverProvider.CACHE_TTL_MS) {
      this.cache.delete(key);
      return undefined;
    }

    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  private setCached(key: string, value: string): void {
    this.cache.set(key, { value, ts: Date.now() });
    while (this.cache.size > AIHoverProvider.CACHE_MAX) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) {
        break;
      }
      this.cache.delete(oldest);
    }
  }
}
