import * as vscode from "vscode";
import { AgentRunner } from "../services/AgentRunner";
import { ContextCache } from "../services/ContextCache";
import { ContextBuilder } from "../services/ContextBuilder";
import { OllamaService } from "../services/OllamaService";
import { SemanticIndex } from "../services/SemanticIndex";
import { ToolSystem } from "../services/ToolSystem";
import { WorkspaceScanner } from "../services/WorkspaceScanner";
import { ChatMessage } from "../types/chat";

interface AskPayload {
  message: string;
  model: string;
  temperature: number;
}

interface InlineApplyPayload {
  oldCode: string;
  newCode: string;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "localAgent.chatView";

  private view?: vscode.WebviewView;
  private readonly scanner = new WorkspaceScanner();
  private readonly cache = new ContextCache();
  private readonly ollama: OllamaService;
  private readonly semanticIndex: SemanticIndex;
  private readonly contextBuilder: ContextBuilder;
  private readonly toolSystem: ToolSystem;
  private readonly runner: AgentRunner;

  constructor(private readonly extensionUri: vscode.Uri) {
    this.ollama = new OllamaService(this.baseUrl());
    this.semanticIndex = new SemanticIndex(this.cache);
    this.contextBuilder = new ContextBuilder(this.scanner, this.semanticIndex, this.ollama, this.cache);
    this.toolSystem = new ToolSystem(this.scanner);
    this.runner = new AgentRunner(this.ollama, this.contextBuilder, this.toolSystem);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")]
    };

    view.webview.html = this.getHtml(view.webview);

    view.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case "ready":
          await this.postInit();
          break;
        case "ask":
          await this.handleAsk(msg.payload as AskPayload);
          break;
        case "refreshModels":
          await this.postModels();
          break;
        case "applyEdits":
          await this.handleApplyEdits(String(msg.payload ?? ""));
          break;
        case "insertToEditor":
          await this.insertIntoEditor(String(msg.payload ?? ""));
          break;
        case "applyInlineEdit":
          await this.applyInlineEdit(msg.payload as InlineApplyPayload);
          break;
        default:
          break;
      }
    });
  }

  async runQuickAction(action: "ask-file" | "explain-selection" | "refactor" | "generate"): Promise<void> {
    await vscode.commands.executeCommand("localAgent.chatView.focus");
    const currentFile = this.scanner.getSelectionContext()?.path ?? vscode.window.activeTextEditor?.document.fileName ?? "current file";
    const selection = this.scanner.getSelectionContext()?.selection ?? "";

    let prompt = "";
    if (action === "ask-file") {
      prompt = `Analyze this file and explain architecture and risks: ${currentFile}`;
    }
    if (action === "explain-selection") {
      prompt = `Explain selected code in simple terms:\n${selection}`;
    }
    if (action === "refactor") {
      prompt = `Refactor this selection and provide improved code:\n${selection}`;
    }
    if (action === "generate") {
      prompt = "Generate code for this task: ";
    }

    this.view?.show?.(true);
    this.view?.webview.postMessage({ type: "prefill", payload: prompt });
  }

  async runPrompt(prompt: string): Promise<void> {
    await vscode.commands.executeCommand("localAgent.chatView.focus");
    this.view?.show?.(true);
    this.view?.webview.postMessage({ type: "prefill", payload: prompt });
  }

  private async handleAsk(payload: AskPayload): Promise<void> {
    if (!this.view) {
      return;
    }

    try {
      this.view.webview.postMessage({ type: "stream", event: "start" });

      const finalAnswer = await this.runner.ask(
        {
          input: payload.message,
          model: payload.model || this.defaultModel(),
          temperature: Number.isFinite(payload.temperature) ? payload.temperature : this.temperature(),
          maxContextTokens: this.maxContextTokens(),
          embeddingModel: this.embeddingModel()
        },
        (token) => {
          this.view?.webview.postMessage({ type: "stream", event: "chunk", payload: token });
        }
      );

      this.view.webview.postMessage({ type: "stream", event: "end", payload: finalAnswer });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.view.webview.postMessage({ type: "stream", event: "error", payload: message });
      void vscode.window.showErrorMessage(`Local Agent: ${message}`);
    }
  }

  private async postInit(): Promise<void> {
    if (!this.view) {
      return;
    }

    await this.postModels();
    const history = this.runner.getHistory();
    this.view.webview.postMessage({
      type: "init",
      payload: {
        history,
        model: this.defaultModel(),
        temperature: this.temperature()
      }
    });
  }

  private async postModels(): Promise<void> {
    if (!this.view) {
      return;
    }

    try {
      const models = await this.ollama.listModels();
      this.view.webview.postMessage({ type: "models", payload: models });
    } catch {
      this.view.webview.postMessage({ type: "models", payload: [this.defaultModel()] });
    }
  }

  private async handleApplyEdits(content: string): Promise<void> {
    const parsed = this.toolSystem.parseEditsFromAssistant(content);
    if (parsed.error) {
      void vscode.window.showWarningMessage(parsed.error);
      return;
    }

    await this.toolSystem.showDiffPreview(parsed.edits);

    const confirmation = await vscode.window.showWarningMessage(
      `Apply ${parsed.edits.length} file edit(s)? Backups will be created before writing changes.`,
      { modal: true },
      "Apply",
      "Reject"
    );

    if (confirmation !== "Apply") {
      void vscode.window.showInformationMessage("File edits rejected.");
      return;
    }

    const result = await this.toolSystem.applyEditsWithBackup(parsed.edits);
    const backupText = result.backupRoot ? ` Backup: ${result.backupRoot}` : "";
    void vscode.window.showInformationMessage(
      `Applied ${result.applied} file edit(s). Backups created: ${result.backups}.${backupText}`
    );
  }

  private async insertIntoEditor(content: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return;
    }

    await editor.edit((builder) => {
      if (!editor.selection.isEmpty) {
        builder.replace(editor.selection, content);
      } else {
        builder.insert(editor.selection.active, content);
      }
    });
  }

  private async applyInlineEdit(payload: InlineApplyPayload): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage("No active editor to apply inline edit.");
      return;
    }

    const oldCode = String(payload.oldCode ?? "").trim();
    const newCode = String(payload.newCode ?? "");
    if (!newCode.trim()) {
      void vscode.window.showWarningMessage("Inline edit skipped: new code is empty.");
      return;
    }

    let applied = false;
    const docText = editor.document.getText();

    await editor.edit((builder) => {
      // 1) Prefer replacing selected text when selection exists.
      if (!editor.selection.isEmpty) {
        const selectedText = editor.document.getText(editor.selection);
        if (!oldCode || selectedText.trim() === oldCode) {
          builder.replace(editor.selection, newCode);
          applied = true;
          return;
        }
      }

      // 2) Exact old-code match in document.
      if (!applied && oldCode) {
        const idx = docText.indexOf(oldCode);
        if (idx >= 0) {
          const start = editor.document.positionAt(idx);
          const end = editor.document.positionAt(idx + oldCode.length);
          builder.replace(new vscode.Range(start, end), newCode);
          applied = true;
          return;
        }
      }

      // 3) Fallback: insert at cursor if no deterministic replacement found.
      if (!applied) {
        builder.insert(editor.selection.active, newCode);
        applied = true;
      }
    });

    void vscode.window.showInformationMessage(applied ? "Inline edit applied." : "Inline edit was not applied.");
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "webview.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "styles.css"));
    const nonce = String(Date.now());

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="stylesheet" href="${styleUri}" />
    <title>Local Agent</title>
  </head>
  <body>
    <div id="root"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
  }

  private baseUrl(): string {
    return vscode.workspace.getConfiguration("localAgent").get("ollamaBaseUrl", "http://localhost:11434");
  }

  private defaultModel(): string {
    return vscode.workspace.getConfiguration("localAgent").get("defaultModel", "qwen2.5-coder:7b");
  }

  private temperature(): number {
    return vscode.workspace.getConfiguration("localAgent").get("temperature", 0.2);
  }

  private maxContextTokens(): number {
    return vscode.workspace.getConfiguration("localAgent").get("maxContextTokens", 12000);
  }

  private embeddingModel(): string {
    return vscode.workspace.getConfiguration("localAgent").get("embeddingModel", "nomic-embed-text");
  }

  getHistory(): ChatMessage[] {
    return this.runner.getHistory();
  }
}
