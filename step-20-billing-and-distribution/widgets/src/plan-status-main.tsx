import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { PlanStatusApp } from "./PlanStatusApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanStatusApp />
  </StrictMode>,
);
