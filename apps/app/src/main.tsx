import { createRoot } from "react-dom/client";
import "./style.css";

const root = createRoot(document.getElementById("root")!);
if (location.pathname === "/app" || location.pathname.startsWith("/app/")) {
  void import("./client/App").then(({ App }) => root.render(<App />));
} else {
  void import("./client/PublicReader").then(({ PublicReader }) => root.render(<PublicReader />));
}
