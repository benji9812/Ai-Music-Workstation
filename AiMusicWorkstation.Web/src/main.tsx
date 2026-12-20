import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";

const entry = import.meta.env.VITE_LIBRARY_RECOVERY === "true"
  ? import("./LibraryRecovery")
  : import("./App");

void entry.then(({ default: View }) => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode><View /></StrictMode>,
  );
});
