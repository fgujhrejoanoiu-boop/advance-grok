import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build, createServer } from "vite";
import { describe, expect, it } from "vitest";
import { defaultBrand, desktopLink, product, productEnv, resolveProduct, wireLink } from "../shared/product.mjs";
import { productWeb } from "./product-web.ts";

const agency = resolveProduct({
  ...product, name: "Oak & Elm", appId: "studio.oakelm.desktop", slug: "oak-elm", envPrefix: "OAK_ELM",
  storagePrefix: undefined, themeColor: "#123456", accent: "#168354", updates: null,
});

describe("white-label identity", () => {
  it("preserves installed default identifiers and accepts existing links and settings", () => {
    expect(product.desktopName).toBe("com.advancegrok.app.desktop");
    expect(product.schemes).toEqual(["advance-grok", "openmausbot"]);
    expect(product.storagePrefix).toBe("openmausbot");
    expect(defaultBrand()).toEqual({ name: "Advance Grok" });
    expect(wireLink(desktopLink("organization"))).toBe("openmausbot://organization");
    expect(wireLink("https://example.com")).toBe("https://example.com");
    expect(productEnv({ OMB_PORT: "9900", ADVANCE_GROK_PORT: "9901" }, "PORT")).toBe("9901");
    expect(productEnv({ OMB_PORT: "9900" }, "PORT")).toBe("9900");
  });

  it("isolates the package, protocol and data directory of a second brand", () => {
    expect(agency.desktopName).toBe("studio.oakelm.desktop.desktop");
    expect(agency.schemes).toEqual(["oak-elm"]);
    expect(agency.storagePrefix).toBe("oak-elm");
    expect(agency.linuxExecutable).toBe("oak-elm");
    expect(resolveProduct({ ...agency, storagePrefix: "oak-data" }).storagePrefix).toBe("oak-data");
  });

  it.each([{ name: "../escape" }, { appId: "bad/id" }, { slug: "https" }, { storagePrefix: "../data" },
    { envPrefix: "BAD-ENV" }, { accent: "red" }, { logo: "//other.host/a.svg" }])("rejects invalid settings %j", override => {
    expect(() => resolveProduct({ ...product, ...override })).toThrow();
  });

  it("serves both titles and the manifest before React or the API starts", async () => {
    const server = await createServer({ configFile: false, logLevel: "silent", plugins: [productWeb(agency)],
      server: { middlewareMode: true, hmr: false } });
    try {
      for (const page of ["index.html", "rail.html"]) {
        const html = await server.transformIndexHtml("/" + page, readFileSync(resolve(page), "utf8"));
        expect(html).toContain("<title>Oak &amp; Elm</title>");
        if (page === "index.html") expect(html).toContain('name="theme-color" content="#123456"');
      }
      const result = await build({ configFile: false, logLevel: "silent", plugins: [productWeb(agency)], build: {
        write: false, rollupOptions: { input: resolve("shared/product.mjs") },
      } });
      const output = (Array.isArray(result) ? result[0] : result) as { output: { fileName: string; source?: string }[] };
      const file = output.output.find(entry => entry.fileName === "manifest.webmanifest");
      expect(JSON.parse(String(file?.source))).toMatchObject({ name: agency.name, theme_color: agency.themeColor,
        icons: [{ src: agency.icons.small }, { src: agency.icons.large }] });
    } finally {
      await server.close();
    }
  });
});
