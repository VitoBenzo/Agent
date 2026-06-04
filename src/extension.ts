import * as vscode from "vscode";
import { ChatViewProvider } from "./panel/ChatViewProvider";
import { AICodeLensProvider } from "./providers/AICodeLensProvider";
import { AIHoverProvider } from "./providers/AIHoverProvider";

interface SymbolCommandArgs {
  uri?: vscode.Uri;
  range?: vscode.Range;
  symbolName?: string;
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new ChatViewProvider(context.extensionUri);
  const selector: vscode.DocumentSelector = [
    { language: "typescript", scheme: "file" },
    { language: "typescriptreact", scheme: "file" },
    { language: "javascript", scheme: "file" },
    { language: "javascriptreact", scheme: "file" },
    { language: "python", scheme: "file" },
    { language: "go", scheme: "file" }
  ];

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.askAboutFile", async () => {
      await provider.runQuickAction("ask-file");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.explainSelection", async () => {
      await provider.runQuickAction("explain-selection");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.refactorCode", async () => {
      await provider.runQuickAction("refactor");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.generateCode", async () => {
      await provider.runQuickAction("generate");
    })
  );

  const openPromptForRange = async (args: SymbolCommandArgs | undefined, kind: "ask" | "explain" | "refactor" | "fix"): Promise<void> => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return;
    }

    if (args?.uri && args.uri.toString() !== editor.document.uri.toString()) {
      const document = await vscode.workspace.openTextDocument(args.uri);
      const shown = await vscode.window.showTextDocument(document);
      if (args.range) {
        shown.selection = new vscode.Selection(args.range.start, args.range.end);
        shown.revealRange(args.range, vscode.TextEditorRevealType.InCenter);
      }
    } else if (args?.range) {
      editor.selection = new vscode.Selection(args.range.start, args.range.end);
      editor.revealRange(args.range, vscode.TextEditorRevealType.InCenter);
    }

    const active = vscode.window.activeTextEditor;
    const selected = active?.document.getText(active.selection).trim() ?? "";
    const symbolName = args?.symbolName ?? "selected symbol";

    let prompt = "";
    if (kind === "ask") {
      prompt = `Ask AI about ${symbolName}:\n${selected}`;
    }
    if (kind === "explain") {
      prompt = `Explain this code in detail:\n${selected}`;
    }
    if (kind === "refactor") {
      prompt = `Refactor this code and explain improvements:\n${selected}`;
    }
    if (kind === "fix") {
      prompt = `Find and fix potential issues in this code:\n${selected}`;
    }

    await provider.runPrompt(prompt);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.askAIAtRange", async (args?: SymbolCommandArgs) => {
      await openPromptForRange(args, "ask");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.explainAtRange", async (args?: SymbolCommandArgs) => {
      await openPromptForRange(args, "explain");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.refactorAtRange", async (args?: SymbolCommandArgs) => {
      await openPromptForRange(args, "refactor");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.explainWithAI", async () => {
      await openPromptForRange(undefined, "explain");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.fixWithAI", async () => {
      await openPromptForRange(undefined, "fix");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("localAgent.refactorWithAI", async () => {
      await openPromptForRange(undefined, "refactor");
    })
  );

  context.subscriptions.push(vscode.languages.registerCodeLensProvider(selector, new AICodeLensProvider()));
  context.subscriptions.push(vscode.languages.registerHoverProvider(selector, new AIHoverProvider()));
}

export function deactivate(): void {
  // No-op.
}
