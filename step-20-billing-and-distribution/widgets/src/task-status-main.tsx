import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { TaskStatusApp } from "./TaskStatusApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatusApp />
  </StrictMode>,
);
