import React, { useEffect, useMemo, useState } from "react";
import { marked } from "marked";
import hljs from "highlight.js";

interface Message {
  role: "user" | "assistant";
  content: string;
}

interface AppProps {
  vscode: {
    postMessage: (message: unknown) => void;
    getState: <T>() => T | undefined;
    setState: (state: unknown) => void;
  };
}

marked.setOptions({
  breaks: true,
  gfm: true,
  renderer: new marked.Renderer()
});

const highlightMarkdown = (value: string): string => {
  return marked.parse(value, {
    async: false,
    hooks: {
      preprocess: (src) => src
    }
  }) as string;
};

export const App: React.FC<AppProps> = ({ vscode }) => {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("qwen2.5-coder:7b");
  const [temperature, setTemperature] = useState(0.2);
  const [rejectedInline, setRejectedInline] = useState<number[]>([]);

  useEffect(() => {
    const renderer = new marked.Renderer();
    renderer.code = ({ text, lang }) => {
      const language = lang && hljs.getLanguage(lang) ? lang : "plaintext";
      const highlighted = hljs.highlight(text, { language }).value;
      return `<pre><code class="hljs language-${language}">${highlighted}</code></pre>`;
    };
    marked.use({ renderer });

    const handler = (event: MessageEvent) => {
      const message = event.data;
      if (message.type === "models") {
        const available = message.payload as string[];
        setModels(available);
        if (available.length > 0 && !available.includes(model)) {
          setModel(available[0]);
        }
      }

      if (message.type === "init") {
        const payload = message.payload as { history: Message[]; model: string; temperature: number };
        setMessages(payload.history.filter((m) => m.role !== "system") as Message[]);
        setModel(payload.model || "qwen2.5-coder:7b");
        setTemperature(payload.temperature ?? 0.2);
      }

      if (message.type === "prefill") {
        setInput(String(message.payload ?? ""));
      }

      if (message.type === "stream") {
        if (message.event === "start") {
          setStreaming(true);
          setMessages((prev) => [...prev, { role: "assistant", content: "" }]);
        }

        if (message.event === "chunk") {
          setMessages((prev) => {
            const copy = [...prev];
            const idx = copy.length - 1;
            if (idx >= 0 && copy[idx].role === "assistant") {
              copy[idx] = { ...copy[idx], content: copy[idx].content + String(message.payload ?? "") };
            }
            return copy;
          });
        }

        if (message.event === "end") {
          setStreaming(false);
        }

        if (message.event === "error") {
          setStreaming(false);
          setMessages((prev) => [...prev, { role: "assistant", content: `Error: ${String(message.payload ?? "Unknown")}` }]);
        }
      }
    };

    window.addEventListener("message", handler);
    vscode.postMessage({ type: "ready" });

    return () => {
      window.removeEventListener("message", handler);
    };
  }, [model, vscode]);

  useEffect(() => {
    vscode.setState({ messages, model, temperature });
  }, [messages, model, temperature, vscode]);

  const canSend = useMemo(() => input.trim().length > 0 && !streaming, [input, streaming]);

  const send = () => {
    const text = input.trim();
    if (!text) {
      return;
    }

    setMessages((prev) => [...prev, { role: "user", content: text }]);
    setInput("");
    vscode.postMessage({
      type: "ask",
      payload: {
        message: text,
        model,
        temperature
      }
    });
  };

  const extractCode = (content: string): string => {
    const match = content.match(/```(?:[a-zA-Z0-9]+)?\n([\s\S]*?)```/);
    if (!match) {
      return content;
    }
    return match[1].trim();
  };

  const extractInlineEdit = (content: string): { oldCode: string; newCode: string } | undefined => {
    const fenced = [...content.matchAll(/```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```/g)].map((m) => (m[1] ?? "").trim());
    if (fenced.length >= 2) {
      const lower = content.toLowerCase();
      if (lower.includes("old") && lower.includes("new")) {
        return { oldCode: fenced[0], newCode: fenced[1] };
      }
    }

    const match = content.match(/OLD CODE:\s*```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```[\s\S]*?NEW CODE:\s*```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```/i);
    if (match) {
      return {
        oldCode: (match[1] ?? "").trim(),
        newCode: (match[2] ?? "").trim()
      };
    }

    return undefined;
  };

  const onRejectInline = (index: number) => {
    setRejectedInline((prev) => (prev.includes(index) ? prev : [...prev, index]));
  };

  return (
    <div className="app">
      <header className="toolbar">
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <button onClick={() => vscode.postMessage({ type: "refreshModels" })}>Refresh models</button>
        <label className="temp">
          T
          <input
            type="number"
            step={0.1}
            min={0}
            max={1}
            value={temperature}
            onChange={(e) => setTemperature(Number(e.target.value))}
          />
        </label>
      </header>

      <main className="messages">
        {messages.map((m, i) => (
          <article key={`${m.role}-${i}`} className={`msg ${m.role}`}>
            <div className="role">{m.role}</div>
            <div className="content" dangerouslySetInnerHTML={{ __html: highlightMarkdown(m.content) }} />
            {m.role === "assistant" && (() => {
              const inline = extractInlineEdit(m.content);
              const hidden = rejectedInline.includes(i);
              if (!inline || hidden) {
                return null;
              }

              return (
                <section className="inline-diff">
                  <div className="inline-title">Inline change proposal</div>
                  <div className="inline-grid">
                    <div>
                      <div className="inline-label old">Old code</div>
                      <pre>{inline.oldCode}</pre>
                    </div>
                    <div>
                      <div className="inline-label new">New code</div>
                      <pre>{inline.newCode}</pre>
                    </div>
                  </div>
                  <div className="inline-actions">
                    <button
                      onClick={() =>
                        vscode.postMessage({
                          type: "applyInlineEdit",
                          payload: inline
                        })
                      }
                    >
                      Apply
                    </button>
                    <button className="reject" onClick={() => onRejectInline(i)}>
                      Reject
                    </button>
                  </div>
                </section>
              );
            })()}
            {m.role === "assistant" && m.content.trim().length > 0 && (
              <div className="actions">
                <button onClick={() => vscode.postMessage({ type: "insertToEditor", payload: extractCode(m.content) })}>Insert in editor</button>
                <button onClick={() => vscode.postMessage({ type: "applyEdits", payload: m.content })}>Apply file edits</button>
              </div>
            )}
          </article>
        ))}
      </main>

      <footer className="composer">
        <textarea
          rows={4}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask about project, refactor code, or generate changes..."
        />
        <button disabled={!canSend} onClick={send}>
          Send
        </button>
      </footer>
    </div>
  );
};
