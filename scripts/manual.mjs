// Export just the prototype's original pages, with selectable text and vector figures.
import { launchChromium } from "./chromium.mjs"
import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
const browser = await launchChromium()
try {
  const page = await browser.newPage({ offline: true, locale: "ja-JP" })
  await page.goto(pathToFileURL(resolve("prototype.html")).href)
  await page.evaluate(() => {
    const pages = Array.from(document.querySelectorAll("#stack .paper"))
    const icons = document.querySelector("svg.sprite")
    document.body.replaceChildren(icons, ...pages)
    pages.forEach((p, i) => {
      p.style.transform = "none"
      p.id = "p" + (i + 1)
    })
  })
  await page.addStyleTag({
    content:
      "@page{size:760px 1096px;margin:0} body{display:block;overflow:visible;height:auto}.paper{position:relative;break-after:page;print-color-adjust:exact}",
  })
  await page.pdf({
    path: "assets/manual.pdf",
    printBackground: true,
    preferCSSPageSize: true,
    outline: true,
  })
} finally {
  await browser.close()
}
