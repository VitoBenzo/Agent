import { WorkspaceFile } from "./WorkspaceScanner";

interface CachedFile {
  file: WorkspaceFile;
  mtime: number;
}

interface CachedChunk {
  id: string;
  path: string;
  text: string;
  tokenSize: number;
  lastSelectedAt: number;
}

interface CacheOptions {
  maxFiles: number;
  maxChunks: number;
  maxEmbeddings: number;
}

const DEFAULT_OPTIONS: CacheOptions = {
  maxFiles: 220,
  maxChunks: 3000,
  maxEmbeddings: 3500
};

export class ContextCache {
  private readonly files = new Map<string, CachedFile>();
  private readonly chunks = new Map<string, CachedChunk>();
  private readonly embeddings = new Map<string, number[]>();
  private readonly options: CacheOptions;

  constructor(options?: Partial<CacheOptions>) {
    this.options = {
      ...DEFAULT_OPTIONS,
      ...options
    };
  }

  getFileIfFresh(key: string, mtime: number): WorkspaceFile | undefined {
    const cached = this.files.get(key);
    if (!cached || cached.mtime !== mtime) {
      return undefined;
    }

    this.touch(this.files, key, cached);
    return cached.file;
  }

  setFile(key: string, file: WorkspaceFile, mtime: number): void {
    this.files.set(key, { file, mtime });
    this.evictLru(this.files, this.options.maxFiles);
  }

  getChunk(id: string): CachedChunk | undefined {
    const cached = this.chunks.get(id);
    if (!cached) {
      return undefined;
    }

    this.touch(this.chunks, id, cached);
    return cached;
  }

  setChunk(chunk: CachedChunk): void {
    this.chunks.set(chunk.id, chunk);
    this.evictLru(this.chunks, this.options.maxChunks);
  }

  markChunkSelected(id: string): void {
    const chunk = this.chunks.get(id);
    if (!chunk) {
      return;
    }

    const updated: CachedChunk = {
      ...chunk,
      lastSelectedAt: Date.now()
    };
    this.touch(this.chunks, id, updated);
  }

  wasChunkSelectedRecently(id: string, ttlMs = 5 * 60 * 1000): boolean {
    const chunk = this.chunks.get(id);
    if (!chunk) {
      return false;
    }

    return Date.now() - chunk.lastSelectedAt <= ttlMs;
  }

  getEmbedding(key: string): number[] | undefined {
    const vector = this.embeddings.get(key);
    if (!vector) {
      return undefined;
    }

    this.touch(this.embeddings, key, vector);
    return vector;
  }

  setEmbedding(key: string, vector: number[]): void {
    this.embeddings.set(key, vector);
    this.evictLru(this.embeddings, this.options.maxEmbeddings);
  }

  private touch<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
  }

  private evictLru<T>(map: Map<string, T>, maxSize: number): void {
    while (map.size > maxSize) {
      const oldest = map.keys().next().value as string | undefined;
      if (!oldest) {
        break;
      }
      map.delete(oldest);
    }
  }
}
