import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { App } from "./App";

// The #root element is present in index.html; a missing one is a build error, not a runtime state.
const rootElement = document.getElementById("root");
if (rootElement === null) {
  throw new Error("index.html has no #root element");
}
ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
