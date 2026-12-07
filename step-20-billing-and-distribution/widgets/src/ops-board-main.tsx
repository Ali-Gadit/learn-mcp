import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { OpsBoardApp } from "./OpsBoardApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OpsBoardApp />
  </StrictMode>,
);
