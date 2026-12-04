import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { isService, startService } from "./store/service";
// Before the styles and before React: importing the store paints the theme
// attribute on `<html>`, so the first frame is already the right one.
import "./store/theme";
import "./styles/index.scss";

// No native context menu: it has no place in a hand-built desktop application,
// and we'll put ours everywhere later.
// Accepted consequence: in input fields, copy/paste goes through the keyboard.
document.addEventListener("contextmenu", (e) => e.preventDefault());

// La fenêtre de service ne dessine rien : elle porte le pont vers l'extérieur
// (`store/service.ts`). Lui monter l'application, ce serait lui demander son
// nom au premier lancement, sur une fenêtre que personne ne verra jamais.
if (isService) {
  void startService();
} else {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
