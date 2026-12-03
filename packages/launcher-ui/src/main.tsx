import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

async function boot(): Promise<void> {
    // A plain browser has no host; give the page an in-memory one so it can be worked on there.
    // `import.meta.env.DEV` keeps the mock out of every production bundle.
    if (import.meta.env.DEV && !window.launcher) {
        const { installMockLauncher } = await import("./dev/mockLauncher");
        installMockLauncher();
    }
    const root = document.getElementById("root");
    if (!root) {
        throw new Error("The launcher root element is missing");
    }
    createRoot(root).render(
        <StrictMode>
            <App />
        </StrictMode>,
    );
}

void boot();
