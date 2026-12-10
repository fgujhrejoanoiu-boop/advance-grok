export interface ProductSettings {
  name: string;
  appId: string;
  slug: string;
  envPrefix: string;
  storagePrefix?: string;
  themeColor: string;
  accent: string | null;
  logo: string | null;
  icons: Record<"favicon" | "touch" | "small" | "large" | "window" | "mac" | "win" | "linux", string>;
  updates: { owner: string; repo: string } | null;
}
export function resolveProduct(settings: ProductSettings): ProductSettings & {
  original: boolean;
  linuxExecutable: string;
  storagePrefix: string;
  schemes: string[];
  desktopName: string;
};
export const product: ReturnType<typeof resolveProduct>;
export function productEnv(env: Record<string, string | undefined>, key: string): string | undefined;
export function defaultBrand(): { name: string; accent?: string; logo?: string };
export function wireLink(value: string): string;
export function desktopLink(path: string): string;
export function serverLocationEnv(dataDir: string, port?: number): Record<string, string>;
