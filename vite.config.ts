import { defineConfig } from "vite"
import { cpSync } from "node:fs"

export default defineConfig({
  server: { proxy: { "/api": "http://127.0.0.1:8765", "/pdf": "http://127.0.0.1:8765" } },
  plugins: [
    {
      name: "bundle-pdf-assets",
      closeBundle() {
        for (const dir of ["cmaps", "standard_fonts", "wasm", "web/images"])
          cpSync("node_modules/pdfjs-dist/" + dir, "dist/pdf/" + dir, { recursive: true })
      },
    },
  ],
})
