export const ACTION_SETTLE_MS = 1_500;
const QUIET_MS = 120;

export function heartbeatPath(path: string): boolean {
  return /\/(?:heart[-_]?beat|keep[-_]?alive|ping|healthz)(?:\.json)?\/?$/iu.test(path);
}

/** Runs in the document. Only the outcome crosses the wire, never mutation records or element contents. */
export function domQuietScript(timeoutMs: number): string {
  return `new Promise((resolve) => {
    let quiet;
    let changed = false;
    const observer = new MutationObserver(() => {
      changed = true;
      arm();
    });
    const expire = setTimeout(() => finish("busy"), ${timeoutMs});
    const leaving = () => finish("navigated");
    function finish(state) {
      observer.disconnect();
      clearTimeout(quiet);
      clearTimeout(expire);
      removeEventListener("pagehide", leaving);
      document.removeEventListener("DOMContentLoaded", arm);
      resolve(state);
    }
    function arm() {
      clearTimeout(quiet);
      if (document.readyState !== "loading") {
        quiet = setTimeout(() => finish(changed ? "changed" : "quiet"), ${QUIET_MS});
      }
    }
    addEventListener("pagehide", leaving, { once: true });
    document.addEventListener("DOMContentLoaded", arm, { once: true });
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    arm();
  })`;
}
