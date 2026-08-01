import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles/index.scss";

// Pas de menu contextuel natif : il n'a rien à faire dans une application de
// bureau maison, et on posera le nôtre partout plus tard.
// Conséquence assumée : dans les champs de saisie, copier/coller passe par le
// clavier.
document.addEventListener("contextmenu", (e) => e.preventDefault());

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
