import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { PurchaseOrderCardApp } from "./PurchaseOrderCardApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PurchaseOrderCardApp />
  </StrictMode>,
);
