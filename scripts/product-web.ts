import type { Plugin } from "vite";
import { product } from "../shared/product.mjs";

export function productWeb(brand = product): Plugin {
  const manifest = JSON.stringify({
    id: "/", name: brand.name, short_name: brand.name, start_url: "/", scope: "/", display: "standalone",
    background_color: brand.themeColor, theme_color: brand.themeColor,
    icons: [
      { src: brand.icons.small, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: brand.icons.large, sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  });
  const tokens: Record<string, string> = {
    NAME: brand.name, THEME: brand.themeColor, ICON: brand.icons.favicon, TOUCH_ICON: brand.icons.touch,
  };
  return {
    name: "product-web",
    transformIndexHtml: {
      order: "pre",
      handler: html => html.replace(/%PRODUCT_(\w+)%/g, (_, key: string) => tokens[key]!
        .replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")),
    },
    configureServer(server) {
      server.middlewares.use("/manifest.webmanifest", (_req, res) => {
        res.setHeader("Content-Type", "application/manifest+json");
        res.end(manifest);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "manifest.webmanifest", source: manifest });
    },
  };
}
