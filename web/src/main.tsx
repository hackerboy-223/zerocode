import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./mobile-viewport.css";
import "./visual-refinement.css";
import "./design-reference.css";

/* Keep the app aligned with the visible viewport while the mobile keyboard is open. */
if (typeof window !== "undefined") {
  const viewport = window.visualViewport;
  const syncVisibleViewport = () => {
    if (!viewport || window.innerWidth > 760) {
      document.documentElement.style.removeProperty("--zc-viewport-height");
      document.documentElement.style.removeProperty("--zc-viewport-top");
      return;
    }
    document.documentElement.style.setProperty("--zc-viewport-height", `${Math.round(viewport.height)}px`);
    document.documentElement.style.setProperty("--zc-viewport-top", `${Math.round(viewport.offsetTop)}px`);
  };
  syncVisibleViewport();
  viewport?.addEventListener("resize", syncVisibleViewport, { passive: true });
  viewport?.addEventListener("scroll", syncVisibleViewport, { passive: true });
  window.addEventListener("resize", syncVisibleViewport, { passive: true });
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(error => {
      console.error("ZeroCode service worker registration failed:", error);
    });
  });
}
ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);