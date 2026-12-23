import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { deployment } from "./lib/deployment";

const root = createRoot(document.getElementById("root")!);
if (!deployment || !import.meta.env.VITE_SUPABASE_ANON_KEY?.trim()) {
  root.render(<p role="alert">Workspace unavailable. Check the deployment settings before signing in.</p>);
} else {
  const entry = deployment.mode === "recovery"
    ? import("./LibraryRecovery")
    : import("./App");

  void entry.then(({ default: View }) => {
    root.render(<StrictMode><View /></StrictMode>);
  });
}
