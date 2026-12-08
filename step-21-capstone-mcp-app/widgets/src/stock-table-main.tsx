import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { StockTableApp } from "./StockTableApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTableApp />
  </StrictMode>,
);
