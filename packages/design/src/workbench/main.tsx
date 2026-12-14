import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";
import { WorkbenchApp } from "./App";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Missing #root element");
}

createRoot(rootElement).render(
  <StrictMode>
    <WorkbenchApp />
  </StrictMode>,
);
