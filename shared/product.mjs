import settings from "./white-label.json" with { type: "json" };

const originalId = "com.advancegrok.app";
const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const hexColor = /^#[a-f0-9]{6}$/i;

export function resolveProduct(config) {
  if (typeof config.name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} &_-]{0,39}$/u.test(config.name) || config.name !== config.name.trim()) throw new Error("Invalid product name");
  if (!/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/.test(config.appId)) throw new Error("Invalid appId");
  if (typeof config.slug !== "string" || ["http", "https", "file", "data", "javascript", "mailto", "ftp", "tel"].includes(config.slug) || !slugPattern.test(config.slug) || !/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(config.envPrefix)) throw new Error("Invalid slug or envPrefix");
  if (!hexColor.test(config.themeColor) || (config.accent !== null && !hexColor.test(config.accent))) throw new Error("Invalid product color");
  const webPath = /^\/(?:[\w-]+\/)*[\w.-]+\.(?:svg|png|ico|webp)$/i;
  for (const key of ["favicon", "touch", "small", "large"]) {
    if (!webPath.test(config.icons[key])) throw new Error(`Invalid web icon: ${key}`);
  }
  if (config.logo !== null && !webPath.test(config.logo)) throw new Error("Invalid product logo");
  if (!/^electron\/resources\/(?:[\w-]+\/)*[\w.-]+\.png$/.test(config.icons.window)) throw new Error("Invalid window icon");
  for (const [key, ext] of [["mac", "icns"], ["win", "ico"], ["linux", "svg"]]) {
    if (!/^build\/(?:[\w-]+\/)*[\w.-]+$/.test(config.icons[key]) || !config.icons[key].endsWith("." + ext)) throw new Error(`Invalid installer icon: ${key}`);
  }
  const original = config.appId === originalId;
  const storagePrefix = config.storagePrefix ?? (original ? "openmausbot" : config.slug);
  if (!slugPattern.test(storagePrefix)) throw new Error("Invalid storagePrefix");
  const schemes = original ? [...new Set([config.slug, "openmausbot"])] : [config.slug];
  return { ...config, original, storagePrefix, schemes, linuxExecutable: original ? "openmausbot" : config.slug, desktopName: `${config.appId}.desktop` };
}

export const product = resolveProduct(settings);

export function productEnv(env, key) {
  return env[`${product.envPrefix}_${key}`] || env[`OMB_${key}`];
}

export function defaultBrand() {
  return {
    name: product.name,
    ...(product.accent && { accent: product.accent }),
    ...(product.logo && { logo: product.logo }),
  };
}

/** Desktop links enter the existing parsers in their original wire format. */
export function wireLink(value) {
  const prefix = product.slug + "://";
  return typeof value === "string" && value.slice(0, prefix.length).toLowerCase() === prefix
    ? "openmausbot://" + value.slice(prefix.length) : value;
}

export function desktopLink(path) {
  return product.slug + "://" + path;
}

export function serverLocationEnv(dataDir, port) {
  const vars = { OMB_DATA_DIR: dataDir, [product.envPrefix + "_DATA_DIR"]: dataDir };
  if (port !== undefined) {
    vars.OMB_PORT = String(port);
    vars[product.envPrefix + "_PORT"] = String(port);
  }
  return vars;
}
