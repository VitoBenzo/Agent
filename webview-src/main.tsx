import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

declare function acquireVsCodeApi(): {
  postMessage: (message: unknown) => void;
  getState: <T>() => T | undefined;
  setState: (state: unknown) => void;
};

const vscode = acquireVsCodeApi();

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root container not found");
}

createRoot(container).render(<App vscode={vscode} />);
