import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { ReorderFormApp } from "./ReorderFormApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderFormApp />
  </StrictMode>,
);
