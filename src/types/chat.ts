export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  createdAt: number;
}

export interface ChatRequest {
  message: string;
  model: string;
  temperature: number;
}

export interface ChatStreamEvent {
  type: "start" | "chunk" | "end" | "error";
  payload?: string;
}

export interface ModelInfo {
  name: string;
}

export interface ToolCall {
  tool: "readFile" | "writeFile" | "searchCode";
  args: Record<string, unknown>;
}
