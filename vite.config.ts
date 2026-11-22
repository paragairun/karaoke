import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";

// ─── Build identity ───────────────────────────────────────────────────────────
//
// Every build gets an id, baked into the bundle as __BUILD_ID__ and written to
// /version.json alongside it. An already-open page polls that file and compares
// it with its own id, which is the only way it can learn that a new build
// exists: no cache header helps here, because an open tab never re-fetches
// index.html until something reloads it. See src/lib/appVersion.ts.
//
// The git SHA makes the id meaningful when reading a console log; the timestamp
// makes it unique even for two builds of the same commit (a re-run of the
// deploy workflow, or a local build).
const BUILD_ID = [
  (process.env.GITHUB_SHA || "local").slice(0, 7),
  Date.now().toString(36),
].join("-");

function buildVersion(): Plugin {
  return {
    name: "karaoke-build-version",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        // Deliberately NOT hashed: this is the one file the app fetches by a
        // fixed name. Its contents change every build, so it must never be
        // cached — the fetch in appVersion.ts sends no-store and a cache
        // buster, since GitHub Pages cannot set response headers.
        source: JSON.stringify({ buildId: BUILD_ID, builtAt: new Date().toISOString() }),
      });
    },
  };
}

// NOTE: keeping the build minimal and platform-agnostic for clean GH Pages builds.

// https://vitejs.dev/config/
export default defineConfig({
  // Custom domain (karaokeparty.in) serves from root, so base is just "/".
  // NOTE: deploy.yml sets a VITE_BASE_PATH env var during build, but this
  // config never actually reads it -- both happen to resolve to "/" so
  // there's no live bug, but that env var is vestigial (likely left over
  // from an earlier setup before the custom domain, e.g. a GitHub Pages
  // subpath deployment).
  base: "/",
  server: {
    host: "::",
    port: 8080,
  },
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  plugins: [react(), buildVersion()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    // Raise the chunk warning limit — this app has large deps (HuggingFace, Gradio)
    chunkSizeWarningLimit: 3000,
    rollupOptions: {
      output: {
        // Split large vendor chunks so the browser can cache them separately
        manualChunks: {
          react: ["react", "react-dom"],
          router: ["react-router-dom"],
          supabase: ["@supabase/supabase-js"],
          ui: ["@radix-ui/react-dialog", "@radix-ui/react-toast", "lucide-react"],
        },
      },
    },
  },
});
