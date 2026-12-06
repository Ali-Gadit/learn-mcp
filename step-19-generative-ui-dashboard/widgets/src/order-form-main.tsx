import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { OrderFormApp } from "./OrderFormApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderFormApp />
  </StrictMode>,
);
