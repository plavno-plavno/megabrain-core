// Protected template entry: restored before every build by @megabrain/page-sandbox.
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./kit/tokens.css";
import "./index.css";
import App from "./App";

class SandboxErrorBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error) {
    console.error("[react-error-boundary]", error.message, error.stack);
  }

  override render() {
    return this.state.error ? (
      <pre
        data-sandbox-error=""
        style={{ padding: "16px", margin: "16px", background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca", borderRadius: "8px", whiteSpace: "pre-wrap" }}
      >
        {String(this.state.error.message)}
      </pre>
    ) : (
      this.props.children
    );
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SandboxErrorBoundary>
      <App />
    </SandboxErrorBoundary>
  </StrictMode>,
);
