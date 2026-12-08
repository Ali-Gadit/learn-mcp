import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { InventoryDashboardApp } from "./InventoryDashboardApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <InventoryDashboardApp />
  </StrictMode>,
);
