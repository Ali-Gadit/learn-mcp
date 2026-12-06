import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { KpiOverviewApp } from "./KpiOverviewApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiOverviewApp />
  </StrictMode>,
);
