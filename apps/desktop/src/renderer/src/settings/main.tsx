import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RendererErrorBoundary } from "../components/RendererErrorBoundary";
import "../styles.css";
import { SettingsApp } from "./SettingsApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RendererErrorBoundary windowKind="settings">
      <SettingsApp />
    </RendererErrorBoundary>
  </StrictMode>,
);
