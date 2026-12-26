import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright"

export async function launchChromium(options = {}) {
  try {
    return await chromium.launch(options)
  } catch (error) {
    // On minimal WSL installations the shared libraries for Playwright may
    // only be installed alongside Markdown Preview Enhanced's local Chrome.
    const libs = join(
      homedir(),
      ".local/opt/markdown-preview-enhanced-chrome/usr/lib/x86_64-linux-gnu",
    )
    if (!String(error).includes("shared libraries") || !existsSync(libs)) throw error
    const env = options.env ?? process.env
    return chromium.launch({
      ...options,
      env: { ...env, LD_LIBRARY_PATH: [env.LD_LIBRARY_PATH, libs].filter(Boolean).join(":") },
    })
  }
}
