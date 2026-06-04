import { OllamaService } from "./OllamaService";
import { ContextCache } from "./ContextCache";
import { WorkspaceFile } from "./WorkspaceScanner";

interface Chunk {
  id: string;
  path: string;
  text: string;
  vector?: number[];
}

interface SearchResult {
  path: string;
  text: string;
  similarity: number;
}

interface UpsertStats {
  totalToEmbed: number;
  embedded: number;
  reusedFromCache: number;
}

export class SemanticIndex {
  private chunks = new Map<string, Chunk>();
  private fileToChunkIds = new Map<string, string[]>();
  private indexedModel = "";
  private static readonly MAX_INDEX_CHUNKS = 2000;

  constructor(private readonly cache: ContextCache) {}

  async upsertFiles(
    files: WorkspaceFile[],
    ollama: OllamaService,
    embeddingModel: string,
    onProgress?: (done: number, total: number, message: string) => void
  ): Promise<UpsertStats> {
    if (this.indexedModel && this.indexedModel !== embeddingModel) {
      this.chunks.clear();
      this.fileToChunkIds.clear();
    }
    this.indexedModel = embeddingModel;

    for (const file of files) {
      const split = this.splitIntoChunks(file.content, 5600, 880);
      const nextIds: string[] = [];

      for (const part of split) {
        const id = this.chunkId(file.path, part);
        nextIds.push(id);

        const existing = this.chunks.get(id);
        if (!existing) {
          this.chunks.set(id, { id, path: file.path, text: part });
        }
      }

      const prevIds = this.fileToChunkIds.get(file.path) ?? [];
      const nextSet = new Set(nextIds);
      for (const oldId of prevIds) {
        if (!nextSet.has(oldId)) {
          this.chunks.delete(oldId);
        }
      }

      this.fileToChunkIds.set(file.path, nextIds);
    }

    const toEmbed = [...this.chunks.values()].filter((chunk) => !chunk.vector).slice(0, 220);
    let embedded = 0;
    let reusedFromCache = 0;
    onProgress?.(0, toEmbed.length, toEmbed.length > 0 ? `Indexing chunks 0/${toEmbed.length}` : "No new chunks to index");

    for (const chunk of toEmbed) {
      const embeddingKey = this.embeddingCacheKey(embeddingModel, chunk.text);
      const cached = this.cache.getEmbedding(embeddingKey);
      if (cached) {
        chunk.vector = cached;
        reusedFromCache += 1;
        const done = embedded + reusedFromCache;
        onProgress?.(done, toEmbed.length, `Indexing chunks ${done}/${toEmbed.length}`);
        continue;
      }

      try {
        const vector = await ollama.embedding(embeddingModel, chunk.text.slice(0, 1800));
        chunk.vector = vector;
        if (vector && vector.length > 0) {
          this.cache.setEmbedding(embeddingKey, vector);
        }
      } catch {
        chunk.vector = undefined;
      }

      embedded += 1;
      const done = embedded + reusedFromCache;
      onProgress?.(done, toEmbed.length, `Indexing chunks ${done}/${toEmbed.length}`);
    }

    this.evictIndexChunks();
    return {
      totalToEmbed: toEmbed.length,
      embedded,
      reusedFromCache
    };
  }

  async search(query: string, ollama: OllamaService, embeddingModel: string, topK = 8): Promise<SearchResult[]> {
    if (this.chunks.size === 0) {
      return [];
    }

    let queryVector: number[] | undefined;
    const queryKey = this.embeddingCacheKey(embeddingModel, query);
    const cachedQuery = this.cache.getEmbedding(queryKey);
    if (cachedQuery) {
      queryVector = cachedQuery;
    }

    try {
      if (!queryVector) {
        queryVector = await ollama.embedding(embeddingModel, query);
        if (queryVector && queryVector.length > 0) {
          this.cache.setEmbedding(queryKey, queryVector);
        }
      }
    } catch {
      queryVector = undefined;
    }

    if (!queryVector) {
      return [];
    }

    const scored = [...this.chunks.values()]
      .filter((chunk) => chunk.vector && chunk.vector.length > 0)
      .map((chunk) => {
        const similarity = this.cosine(queryVector as number[], chunk.vector as number[]);
        return { chunk, similarity };
      })
      .filter((item) => Number.isFinite(item.similarity));

    return scored
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, topK)
      .map((entry) => ({ path: entry.chunk.path, text: entry.chunk.text, similarity: entry.similarity }));
  }

  private splitIntoChunks(input: string, size: number, overlap: number): string[] {
    if (!input) {
      return [];
    }

    const out: string[] = [];
    let start = 0;

    while (start < input.length) {
      const end = Math.min(input.length, start + size);
      out.push(input.slice(start, end));
      if (end >= input.length) {
        break;
      }
      start = Math.max(0, end - overlap);
    }

    return out;
  }

  private chunkId(filePath: string, text: string): string {
    return `${filePath}#${this.hash(text)}`;
  }

  private embeddingCacheKey(model: string, text: string): string {
    return `${model}:${this.hash(text)}`;
  }

  private hash(text: string): string {
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 33) ^ text.charCodeAt(i);
    }
    return (hash >>> 0).toString(16);
  }

  private cosine(a: number[], b: number[]): number {
    const len = Math.min(a.length, b.length);
    if (len === 0) {
      return 0;
    }

    let dot = 0;
    let an = 0;
    let bn = 0;

    for (let i = 0; i < len; i += 1) {
      dot += a[i] * b[i];
      an += a[i] * a[i];
      bn += b[i] * b[i];
    }

    if (an === 0 || bn === 0) {
      return 0;
    }

    return dot / (Math.sqrt(an) * Math.sqrt(bn));
  }

  private evictIndexChunks(): void {
    while (this.chunks.size > SemanticIndex.MAX_INDEX_CHUNKS) {
      const oldest = this.chunks.keys().next().value as string | undefined;
      if (!oldest) {
        break;
      }

      this.chunks.delete(oldest);
    }
  }
}
