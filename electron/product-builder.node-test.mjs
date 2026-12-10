import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { installerBrand } from "../scripts/product-builder.mjs";
import { product, resolveProduct } from "../shared/product.mjs";

test("one agency config supplies the metadata of all three desktop targets", () => {
  const agency = resolveProduct({
    ...product, name: "Atlas Desk", slug: "atlas-desk", appId: "org.atlas.desk", envPrefix: "ATLAS",
    storagePrefix: undefined, updates: { owner: "atlas", repo: "releases" },
  });
  const config = installerBrand(agency);
  assert.equal(config.appId, "org.atlas.desk");
  assert.equal(config.extraMetadata.desktopName, "org.atlas.desk.desktop");
  assert.equal(config.extraMetadata.name, "atlas-desk");
  assert.equal(config.nsis.shortcutName, "Atlas Desk");
  assert.equal(config.linux.desktop.entry.Name, "Atlas Desk");
  assert.equal(config.linux.executableName, "atlas-desk");
  assert.equal(config.mac.icon, agency.icons.mac);
  assert.match(config.mac.extendInfo.NSMicrophoneUsageDescription, /^Atlas Desk /);
  assert.deepEqual(config.protocols[0].schemes, ["atlas-desk"]);
  assert.equal(config.dmg.artifactName, "atlas-desk-${version}-${arch}.dmg");
  assert.equal(config.publish[0].repo, "releases");
  assert.equal(installerBrand({ ...agency, updates: null }).publish, null);
});

test("the shipped config references real installer, web and window assets", () => {
  for (const path of Object.values(product.icons)) {
    assert.ok(existsSync(new URL("../" + (path.startsWith("/") ? "public" : "") + path, import.meta.url)), path);
  }
});
