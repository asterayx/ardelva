import { createRoot } from "react-dom/client";
import "@fontsource-variable/noto-sans";
import "@fontsource-variable/noto-sans/wght-italic.css";
import "@fontsource-variable/noto-serif";
import "@fontsource-variable/noto-serif/wght-italic.css";
import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/noto-serif-sc";
import "katex/dist/katex.min.css";
import "./styles.css";
import { apply } from "./lib/prefs";
import { App } from "./App";

apply();
createRoot(document.getElementById("root")!).render(<App />);
