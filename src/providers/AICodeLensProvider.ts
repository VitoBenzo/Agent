import * as vscode from "vscode";

interface SymbolCommandArgs {
  uri: vscode.Uri;
  range: vscode.Range;
  symbolName: string;
}

export class AICodeLensProvider implements vscode.CodeLensProvider {
  private static readonly FUNCTION_KINDS = new Set<vscode.SymbolKind>([
    vscode.SymbolKind.Function,
    vscode.SymbolKind.Method,
    vscode.SymbolKind.Constructor
  ]);

  async provideCodeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      "vscode.executeDocumentSymbolProvider",
      document.uri
    );

    if (!symbols || symbols.length === 0) {
      return [];
    }

    const flat = this.flatten(symbols);
    const targets = flat.filter((s) => AICodeLensProvider.FUNCTION_KINDS.has(s.kind));
    const lenses: vscode.CodeLens[] = [];

    for (const symbol of targets) {
      const args: SymbolCommandArgs = {
        uri: document.uri,
        range: symbol.range,
        symbolName: symbol.name
      };

      lenses.push(
        new vscode.CodeLens(symbol.range, {
          title: "Ask AI",
          command: "localAgent.askAIAtRange",
          arguments: [args]
        })
      );

      lenses.push(
        new vscode.CodeLens(symbol.range, {
          title: "Refactor",
          command: "localAgent.refactorAtRange",
          arguments: [args]
        })
      );

      lenses.push(
        new vscode.CodeLens(symbol.range, {
          title: "Explain",
          command: "localAgent.explainAtRange",
          arguments: [args]
        })
      );
    }

    return lenses;
  }

  private flatten(symbols: vscode.DocumentSymbol[]): vscode.DocumentSymbol[] {
    const out: vscode.DocumentSymbol[] = [];

    const visit = (nodes: vscode.DocumentSymbol[]) => {
      for (const node of nodes) {
        out.push(node);
        if (node.children.length > 0) {
          visit(node.children);
        }
      }
    };

    visit(symbols);
    return out;
  }
}
