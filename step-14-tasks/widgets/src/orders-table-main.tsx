import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { OrdersTableApp } from "./OrdersTableApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTableApp />
  </StrictMode>,
);
