import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Le port est fixe et strict : Tauri pointe dessus via devUrl.
// Quand on aura les postes d'exécution (charte §3), ce port viendra de
// l'environnement — aucun port en dur, invariant 6.
const port = Number(process.env.BV_DEV_PORT ?? 1431);

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    // Adresse figée en IPv4 : "localhost" peut ne résoudre qu'en ::1, et Tauri
    // sonde 127.0.0.1 — le dev server semble alors introuvable.
    host: "127.0.0.1",
    port,
    strictPort: true,
    watch: {
      // src-tauri est surveillé par cargo, pas par vite
      ignored: ["**/src-tauri/**"],
    },
  },
});
