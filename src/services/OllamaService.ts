import * as http from "node:http";
import * as https from "node:https";

interface GenerateOptions {
  model: string;
  prompt: string;
  temperature: number;
  stream: boolean;
}

export interface OllamaChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ChatOptions {
  model: string;
  messages: OllamaChatMessage[];
  temperature: number;
}

interface OllamaGenerateChunk {
  response?: string;
  done?: boolean;
}

interface OllamaChatChunk {
  message?: {
    role?: string;
    content?: string;
  };
  done?: boolean;
}

interface OllamaChatResponse {
  message?: {
    role?: string;
    content?: string;
  };
}

interface OllamaTagsResponse {
  models?: Array<{ name: string }>;
}

interface OllamaEmbeddingResponse {
  embedding?: number[];
}

export class OllamaService {
  constructor(private readonly baseUrl: string) {}

  async listModels(): Promise<string[]> {
    const json = await this.requestJson<OllamaTagsResponse>("/api/tags", "GET");
    return (json.models ?? []).map((m) => m.name);
  }

  async generate(opts: Omit<GenerateOptions, "stream">): Promise<string> {
    return await this.streamGenerate(opts, () => {
      // Intentionally no-op. This method returns the accumulated final text.
    });
  }

  async chat(opts: ChatOptions): Promise<string> {
    const result = await this.requestJson<OllamaChatResponse>("/api/chat", "POST", {
      model: opts.model,
      messages: opts.messages,
      stream: false,
      options: {
        temperature: opts.temperature
      }
    });

    return result.message?.content ?? "";
  }

  async streamGenerate(opts: Omit<GenerateOptions, "stream">, onToken: (token: string) => void): Promise<string> {
    const base = new URL(this.baseUrl);
    const target = new URL("/api/generate", base);
    const body = JSON.stringify({
      model: opts.model,
      prompt: opts.prompt,
      stream: true,
      options: {
        temperature: opts.temperature
      }
    });

    const transport = target.protocol === "https:" ? https : http;

    return await new Promise<string>((resolve, reject) => {
      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          method: "POST",
          path: `${target.pathname}${target.search}`,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body)
          }
        },
        (res) => {
          if (!res.statusCode || res.statusCode >= 300) {
            reject(new Error(`Ollama stream failed with status ${res.statusCode ?? "unknown"}`));
            return;
          }

          let buffer = "";
          let full = "";

          res.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");

            let idx = buffer.indexOf("\n");
            while (idx !== -1) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);

              if (line.length > 0) {
                try {
                  const piece = JSON.parse(line) as OllamaGenerateChunk;
                  const token = piece.response ?? "";
                  if (token) {
                    full += token;
                    onToken(token);
                  }
                } catch {
                  // Ignore malformed chunk lines from interrupted streams.
                }
              }

              idx = buffer.indexOf("\n");
            }
          });

          res.on("end", () => resolve(full));
          res.on("error", (error) => reject(error));
        }
      );

      req.on("error", (error) => reject(error));
      req.write(body);
      req.end();
    });
  }

  async streamChat(opts: ChatOptions, onToken: (token: string) => void): Promise<string> {
    const base = new URL(this.baseUrl);
    const target = new URL("/api/chat", base);
    const body = JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      stream: true,
      options: {
        temperature: opts.temperature
      }
    });

    const transport = target.protocol === "https:" ? https : http;

    return await new Promise<string>((resolve, reject) => {
      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          method: "POST",
          path: `${target.pathname}${target.search}`,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body)
          }
        },
        (res) => {
          if (!res.statusCode || res.statusCode >= 300) {
            reject(new Error(`Ollama chat stream failed with status ${res.statusCode ?? "unknown"}`));
            return;
          }

          let buffer = "";
          let full = "";

          res.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");

            let idx = buffer.indexOf("\n");
            while (idx !== -1) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);

              if (line.length > 0) {
                try {
                  const piece = JSON.parse(line) as OllamaChatChunk;
                  const token = piece.message?.content ?? "";
                  if (token) {
                    full += token;
                    onToken(token);
                  }
                } catch {
                  // Ignore malformed chunk lines from interrupted streams.
                }
              }

              idx = buffer.indexOf("\n");
            }
          });

          res.on("end", () => resolve(full));
          res.on("error", (error) => reject(error));
        }
      );

      req.on("error", (error) => reject(error));
      req.write(body);
      req.end();
    });
  }

  async embedding(model: string, text: string): Promise<number[] | undefined> {
    const response = await this.requestJson<OllamaEmbeddingResponse>("/api/embeddings", "POST", {
      model,
      prompt: text
    });

    return response.embedding;
  }

  private async requestJson<T>(endpoint: string, method: "GET" | "POST", payload?: unknown): Promise<T> {
    const base = new URL(this.baseUrl);
    const target = new URL(endpoint, base);
    const body = payload ? JSON.stringify(payload) : undefined;
    const transport = target.protocol === "https:" ? https : http;

    return await new Promise<T>((resolve, reject) => {
      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          method,
          path: `${target.pathname}${target.search}`,
          headers: {
            "Content-Type": "application/json",
            ...(body ? { "Content-Length": Buffer.byteLength(body) } : {})
          }
        },
        (res) => {
          if (!res.statusCode || res.statusCode >= 300) {
            reject(new Error(`Ollama request failed with status ${res.statusCode ?? "unknown"}`));
            return;
          }

          let raw = "";
          res.on("data", (chunk: Buffer) => {
            raw += chunk.toString("utf8");
          });
          res.on("end", () => {
            try {
              resolve((raw ? JSON.parse(raw) : {}) as T);
            } catch (error) {
              reject(error);
            }
          });
          res.on("error", (error) => reject(error));
        }
      );

      req.on("error", (error) => reject(error));
      if (body) {
        req.write(body);
      }
      req.end();
    });
  }
}
