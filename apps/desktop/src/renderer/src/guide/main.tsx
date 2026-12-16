import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RendererErrorBoundary } from "../components/RendererErrorBoundary";
import "../styles.css";
import { GuideApp } from "./GuideApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RendererErrorBoundary windowKind="guide">
      <GuideApp />
    </RendererErrorBoundary>
  </StrictMode>,
);
