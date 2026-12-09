import { analystCsv } from "./analyst-file";

self.onmessage = async ({ data }: MessageEvent<File>) => {
  try {
    self.postMessage({ csv: await analystCsv(data) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "format" });
  }
};
