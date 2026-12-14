import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";

function RecordingHudPlaceholder() {
  return <div className="h-screen w-screen" />;
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found");
}

createRoot(rootElement).render(
  <StrictMode>
    <RecordingHudPlaceholder />
  </StrictMode>,
);
