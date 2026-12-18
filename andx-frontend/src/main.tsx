import { createRoot } from "react-dom/client";
import "./styles.css";
import { loadRuntimeConfig } from "./config";

await loadRuntimeConfig();                    // must run before App is evaluated (App builds its clients at import time)
const { default: App } = await import("./App");
createRoot(document.getElementById("root")!).render(<App />);
