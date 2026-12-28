import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { I18nProvider } from "./shared/i18n/index.tsx";
import { ErrorBoundary } from "./shared/ui/index.ts";
import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/components.css";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <ErrorBoundary>
        <I18nProvider>
          <App />
        </I18nProvider>
      </ErrorBoundary>
    </React.StrictMode>,
  );
}
