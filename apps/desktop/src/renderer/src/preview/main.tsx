import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RendererErrorBoundary } from "../components/RendererErrorBoundary";
import "../styles.css";
import { PreviewChipApp } from "./PreviewChipApp";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found");
}

createRoot(rootElement).render(
  <StrictMode>
    <RendererErrorBoundary windowKind="preview">
      <PreviewChipApp />
    </RendererErrorBoundary>
  </StrictMode>,
);
