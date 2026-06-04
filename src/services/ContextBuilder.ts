import * as path from "node:path";
import * as vscode from "vscode";
import { ContextCache } from "./ContextCache";
import { OllamaService } from "./OllamaService";
import { SemanticIndex } from "./SemanticIndex";
import { WorkspaceFile, WorkspaceScanner } from "./WorkspaceScanner";

interface ContextOptions {
  query: string;
  maxTokens: number;
  embeddingModel: string;
}

interface CandidateMeta {
  uri: vscode.Uri;
  path: string;
  score: number;
  reasons: string[];
}

interface ChunkCandidate {
  id: string;
  path: string;
  text: string;
  score: number;
  tokenSize: number;
}

export class ContextBuilder {
  private static readonly CHARS_PER_TOKEN = 4;
  private static readonly HARD_MIN_TOKENS = 10000;
  private static readonly HARD_MAX_TOKENS = 20000;

  constructor(
    private readonly scanner: WorkspaceScanner,
    private readonly semanticIndex: SemanticIndex,
    private readonly ollama: OllamaService,
    private readonly cache: ContextCache
  ) {}

  async buildContext(opts: ContextOptions): Promise<string> {
    const tokenBudget = this.clampTokenBudget(opts.maxTokens);
    const current = await this.scanner.getCurrentFileContext(48000);
    const selection = this.scanner.getSelectionContext(8000);
    const cursorFunction = await this.scanner.getCursorFunctionContext(12000);

    const uris = await this.scanner.listFiles(500);
    const meta = uris.map((uri) => ({ uri, path: uri.fsPath, normalized: path.basename(uri.fsPath).toLowerCase() }));
    const candidates = new Map<string, CandidateMeta>();

    const addScore = (uri: vscode.Uri, score: number, reason: string): void => {
      const key = uri.fsPath;
      const existing = candidates.get(key);
      if (existing) {
        existing.score += score;
        if (!existing.reasons.includes(reason)) {
          existing.reasons.push(reason);
        }
        return;
      }

      candidates.set(key, {
        uri,
        path: uri.fsPath,
        score,
        reasons: [reason]
      });
    };

    if (current) {
      addScore(current.uri, 1.0, "current");
    }

    // Recently modified files are scored without reading file contents (lazy metadata scan).
    const recent = await this.getMostRecentFiles(uris, 20);
    recent.forEach((uri, idx) => {
      const decay = 1 - idx / 40;
      addScore(uri, 0.8 * Math.max(0.5, decay), "recent");
    });

    if (current) {
      const imported = this.resolveImportedUris(current.content, current.uri, meta);
      for (const uri of imported) {
        addScore(uri, 0.6, "import");
      }
    }

    const similar = this.findSimilarNameUris(opts.query, current?.path, meta, 20);
    for (const uri of similar) {
      addScore(uri, 0.4, "name");
    }

    const preSemanticCandidates = [...candidates.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 30);

    const preloadedByPath = new Map<string, WorkspaceFile>();
    for (const candidate of preSemanticCandidates) {
      try {
        const file = await this.readFileCached(candidate.uri, 42000);
        preloadedByPath.set(candidate.uri.fsPath, file);
      } catch {
        // Skip unreadable file and continue.
      }
    }

    // Semantic search pipeline:
    // 1) split files into chunks
    // 2) store chunk embeddings
    // 3) embed user query
    // 4) cosine similarity over chunks
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Local Agent: RAG indexing",
          cancellable: false
        },
        async (progress) => {
          let lastDone = 0;

          const stats = await this.semanticIndex.upsertFiles(
            [...preloadedByPath.values()],
            this.ollama,
            opts.embeddingModel,
            (done, total, message) => {
              if (total <= 0) {
                progress.report({ increment: 100, message });
                return;
              }

              const delta = done - lastDone;
              lastDone = done;
              const increment = Math.max(0, Math.min(100, (delta / total) * 100));
              progress.report({ increment, message });
            }
          );

          if (stats.totalToEmbed === 0) {
            progress.report({ increment: 100, message: "RAG index is up to date" });
          }
        }
      );

      const semanticHits = await this.semanticIndex.search(opts.query, this.ollama, opts.embeddingModel, 14);
      const uriByRelativePath = new Map(meta.map((m) => [this.toRelativePath(m.path), m.uri]));

      for (const hit of semanticHits) {
        const uri = uriByRelativePath.get(hit.path);
        if (!uri) {
          continue;
        }
        const semanticScore = Math.max(0, Math.min(1, hit.similarity)) * 0.9;
        addScore(uri, semanticScore, "semantic");
      }
    } catch {
      // Embedding model may be unavailable; continue with non-semantic scoring.
    }

    const topFiles = [...candidates.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    const loadedFiles: Array<{ file: WorkspaceFile; score: number; reasons: string[] }> = [];
    for (const candidate of topFiles) {
      const cached = preloadedByPath.get(candidate.uri.fsPath);
      if (cached) {
        loadedFiles.push({ file: cached, score: candidate.score, reasons: candidate.reasons });
        continue;
      }

      try {
        const file = await this.readFileCached(candidate.uri, 42000);
        loadedFiles.push({ file, score: candidate.score, reasons: candidate.reasons });
      } catch {
        // Skip unreadable file and continue.
      }
    }

    const chunks: ChunkCandidate[] = [];

    if (selection) {
      const selectionTokens = this.estimateTokens(selection.selection);
      const id = `selection:${selection.path}:${this.hash(selection.selection)}`;
      chunks.push({
        id,
        path: selection.path,
        text: `## Active selection (${selection.path})\n\n\`\`\`\n${selection.selection}\n\`\`\``,
        score: 1.6,
        tokenSize: selectionTokens
      });
    }

    if (cursorFunction) {
      const body = `## Cursor function: ${cursorFunction.name} (${cursorFunction.path})\n\n\`\`\`\n${cursorFunction.code}\n\`\`\``;
      const id = `cursor:${cursorFunction.path}:${this.hash(cursorFunction.code)}`;
      chunks.push({
        id,
        path: cursorFunction.path,
        text: body,
        score: 1.25,
        tokenSize: this.estimateTokens(body)
      });
    }

    if (current) {
      const head = this.truncateToTokens(current.content, 1800);
      const body = `## Open file: ${current.path}\n\n\`\`\`\n${head}\n\`\`\``;
      const id = `open:${current.path}:${this.hash(head)}`;
      chunks.push({
        id,
        path: current.path,
        text: body,
        score: 1.05,
        tokenSize: this.estimateTokens(body)
      });
    }

    for (const item of loadedFiles) {
      const chunkTexts = this.chunkContent(item.file.content, 1400, 180, 2000);
      for (let i = 0; i < chunkTexts.length; i += 1) {
        const chunkText = chunkTexts[i];
        const title = i === 0 ? "Context file" : "Context chunk";
        const body = `## ${title}: ${item.file.path} [${item.reasons.join(",")}] #${i + 1}\n\n\`\`\`\n${chunkText}\n\`\`\``;
        const id = `${item.file.path}#${this.hash(chunkText)}`;
        const cachedChunk = this.cache.getChunk(id);
        const tokenSize = cachedChunk?.tokenSize ?? this.estimateTokens(body);
        const wasUsed = this.cache.wasChunkSelectedRecently(id);
        const chunkScore = item.score - i * 0.03 + (wasUsed ? 0.08 : 0);

        this.cache.setChunk({
          id,
          path: item.file.path,
          text: body,
          tokenSize,
          lastSelectedAt: cachedChunk?.lastSelectedAt ?? 0
        });

        chunks.push({
          id,
          path: item.file.path,
          text: body,
          score: chunkScore,
          tokenSize
        });
      }
    }

    // Smart truncation: keep highest-scoring chunks and trim the tail chunk if space is nearly exhausted.
    const selected: string[] = [];
    let usedTokens = 0;
    const ranked = chunks.sort((a, b) => b.score - a.score);

    for (const chunk of ranked) {
      if (usedTokens >= tokenBudget) {
        break;
      }

      const remaining = tokenBudget - usedTokens;
      if (chunk.tokenSize <= remaining) {
        selected.push(chunk.text);
        this.cache.markChunkSelected(chunk.id);
        usedTokens += chunk.tokenSize;
        continue;
      }

      if (remaining >= 500) {
        const truncated = this.truncateToTokens(chunk.text, remaining - 60);
        if (truncated.trim().length > 0) {
          selected.push(`${truncated}\n\n[truncated due to token limit]`);
          this.cache.markChunkSelected(chunk.id);
          usedTokens = tokenBudget;
        }
      }
      break;
    }

    return selected.join("\n\n");
  }

  private estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / ContextBuilder.CHARS_PER_TOKEN));
  }

  private clampTokenBudget(requested: number): number {
    return Math.min(ContextBuilder.HARD_MAX_TOKENS, Math.max(ContextBuilder.HARD_MIN_TOKENS, Math.floor(requested)));
  }

  private async getMostRecentFiles(uris: vscode.Uri[], max: number): Promise<vscode.Uri[]> {
    const withMtime: Array<{ uri: vscode.Uri; mtime: number }> = [];

    for (const uri of uris) {
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        withMtime.push({ uri, mtime: stat.mtime });
      } catch {
        // Ignore files that cannot be stat'ed.
      }
    }

    return withMtime
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, max)
      .map((x) => x.uri);
  }

  private resolveImportedUris(
    content: string,
    currentUri: vscode.Uri,
    files: Array<{ uri: vscode.Uri; path: string; normalized: string }>
  ): vscode.Uri[] {
    const imports = new Set<string>();
    const regexes = [
      /import\s+[^"']*?from\s+["']([^"']+)["']/g,
      /require\(\s*["']([^"']+)["']\s*\)/g,
      /from\s+([a-zA-Z0-9_./-]+)\s+import/g,
      /^\s*import\s+([a-zA-Z0-9_./-]+)/gm
    ];

    for (const regex of regexes) {
      for (const match of content.matchAll(regex)) {
        const spec = (match[1] ?? "").trim();
        if (spec.startsWith(".")) {
          imports.add(spec.toLowerCase());
        }
      }
    }

    const currentDir = path.dirname(currentUri.fsPath).toLowerCase();
    const resolved = new Set<vscode.Uri>();

    for (const spec of imports) {
      const normalizedSpec = spec.replace(/\\/g, "/");
      for (const file of files) {
        const rel = path.relative(currentDir, file.path.toLowerCase()).replace(/\\/g, "/");
        const noExt = rel.replace(/\.[a-z0-9]+$/i, "");
        if (rel === normalizedSpec || noExt === normalizedSpec || rel.endsWith(`${normalizedSpec}/index.ts`) || rel.endsWith(`${normalizedSpec}/index.js`)) {
          resolved.add(file.uri);
        }
      }
    }

    return [...resolved];
  }

  private findSimilarNameUris(
    query: string,
    currentPath: string | undefined,
    files: Array<{ uri: vscode.Uri; path: string; normalized: string }>,
    max: number
  ): vscode.Uri[] {
    const seeds = new Set<string>();
    const queryTerms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 3);

    queryTerms.forEach((t) => seeds.add(t));
    if (currentPath) {
      path
        .basename(currentPath)
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3)
        .forEach((t) => seeds.add(t));
    }

    const scored: Array<{ uri: vscode.Uri; score: number }> = [];
    for (const file of files) {
      const score = [...seeds].reduce((acc, seed) => acc + (file.normalized.includes(seed) ? 1 : 0), 0);
      if (score > 0) {
        scored.push({ uri: file.uri, score });
      }
    }

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, max)
      .map((x) => x.uri);
  }

  private chunkContent(content: string, targetTokens: number, overlapTokens: number, maxChunkTokens: number): string[] {
    const targetChars = targetTokens * ContextBuilder.CHARS_PER_TOKEN;
    const overlapChars = overlapTokens * ContextBuilder.CHARS_PER_TOKEN;
    const maxChars = maxChunkTokens * ContextBuilder.CHARS_PER_TOKEN;

    const chunks: string[] = [];
    let cursor = 0;

    while (cursor < content.length) {
      const hardEnd = Math.min(content.length, cursor + maxChars);
      const softEnd = Math.min(content.length, cursor + targetChars);
      const window = content.slice(cursor, hardEnd);

      let split = window.lastIndexOf("\n\n", softEnd - cursor);
      if (split < targetChars * 0.4) {
        split = window.lastIndexOf("\n", softEnd - cursor);
      }
      if (split < targetChars * 0.3) {
        split = Math.min(window.length, targetChars);
      }

      const nextEnd = Math.max(cursor + 1, cursor + split);
      chunks.push(content.slice(cursor, nextEnd));
      if (nextEnd >= content.length) {
        break;
      }

      cursor = Math.max(0, nextEnd - overlapChars);
    }

    return chunks;
  }

  private truncateToTokens(text: string, maxTokens: number): string {
    const maxChars = maxTokens * ContextBuilder.CHARS_PER_TOKEN;
    return text.slice(0, Math.max(0, maxChars));
  }

  private toRelativePath(absPath: string): string {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      return absPath;
    }

    return path.relative(root, absPath).replace(/\\/g, "/");
  }

  private async readFileCached(uri: vscode.Uri, maxChars: number): Promise<WorkspaceFile> {
    const stat = await vscode.workspace.fs.stat(uri);
    const key = uri.fsPath;
    const cached = this.cache.getFileIfFresh(key, stat.mtime);
    if (cached) {
      return {
        ...cached,
        content: cached.content.slice(0, maxChars)
      };
    }

    const loaded = await this.scanner.readFile(uri, maxChars);
    this.cache.setFile(key, loaded, stat.mtime);
    return loaded;
  }

  private hash(text: string): string {
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 33) ^ text.charCodeAt(i);
    }
    return (hash >>> 0).toString(16);
  }
}
