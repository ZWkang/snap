import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";
import { RecordingBorderApp } from "./RecordingBorderApp";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found");
}

createRoot(rootElement).render(
  <StrictMode>
    <RecordingBorderApp />
  </StrictMode>,
);
