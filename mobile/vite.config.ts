import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Ouvert sur le réseau local : c'est depuis le téléphone qu'on la regarde,
// pas depuis le PC qui la sert.
export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 1432,
    strictPort: true,
  },
});
