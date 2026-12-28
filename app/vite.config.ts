import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const daemonPort = process.env.ANVIL_PORT ?? "42424";

export default defineConfig({
  root: here("."),
  build: {
    outDir: here("dist"),
    emptyOutDir: true,
  },
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  resolve: {
    alias: {
      "@": here("./src"),
    },
  },
  server: {
    fs: { allow: [here("..")] },
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
    hmr: { overlay: false },
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${daemonPort}`,
      },
    },
  },
});
