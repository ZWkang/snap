import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";

function RecordingBorderPlaceholder() {
  return <div className="h-screen w-screen pointer-events-none" />;
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found");
}

createRoot(rootElement).render(
  <StrictMode>
    <RecordingBorderPlaceholder />
  </StrictMode>,
);
