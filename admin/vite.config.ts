import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";
import { fileURLToPath } from "node:url";
import { devApiProxy, localAdminGuard } from "./devApiProxy";

const tailwindConfig = fileURLToPath(new URL("./tailwind.config.ts", import.meta.url));

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  return {
    plugins: [react(), ...(command === "serve" ? [localAdminGuard()] : [])],
    css: {
      postcss: {
        plugins: [tailwindcss({ config: tailwindConfig }), autoprefixer()],
      },
    },
    server: {
      host: "localhost",
      port: 5174,
      strictPort: true,
      proxy: command === "serve" ? { "/api": devApiProxy(env.VITE_API_URL || "http://localhost:3001/api") } : undefined,
    },
  };
});
