import { createRoot } from "react-dom/client";
import "./style.css";

const root = createRoot(document.getElementById("root")!);
if (
  import.meta.env.MODE === "public" ||
  (import.meta.env.VITE_E2E && location.pathname === "/public")
) {
  void import("./client/PublicReader").then(({ PublicReader }) => root.render(<PublicReader />));
} else {
  void import("./client/App").then(({ App }) => root.render(<App />));
}
