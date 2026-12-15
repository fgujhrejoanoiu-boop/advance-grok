// Where an action took the tab. A link, a form or a script asks Chrome for a navigation, and Chrome starts it a moment
// later: a form's submit() and a script's location change run in a task after the click, and the browser learns of a
// link's navigation over its own channel. A page read at once could still be the old one, so a click that opened the
// next page was answered "The visible text of the page did not change" (Chrome 155, measured on macOS and Linux).
import type { CdpSession } from "./connection.ts";
import type { FrameTree } from "./frames.ts";
import type { PageIdle } from "./idle.ts";
import type { Lifecycle } from "./wait.ts";

export interface NavigationMark {
  requested: number;
  withinDocument: number;
  stopped: number;
  loaderId: string | null;
}

/** The navigations a tab's main frame asked for, moved within, and stopped loading. */
export class Navigations {
  readonly #session: CdpSession;
  readonly #idle: PageIdle;
  readonly #lifecycle: Lifecycle;
  #requested = 0;
  #withinDocument = 0;
  #stopped = 0;

  constructor(frames: FrameTree, lifecycle: Lifecycle, idle: PageIdle) {
    const session = frames.mainSession;
    this.#session = session;
    this.#idle = idle;
    this.#lifecycle = lifecycle;
    const main = (frameId: unknown) => frameId === frames.mainFrameId;
    session.on("Page.frameRequestedNavigation", (params) => { if (main(params.frameId) && params.disposition === "currentTab") this.#requested++; });
    session.on("Page.navigatedWithinDocument", (params) => { if (main(params.frameId)) this.#withinDocument++; });
    session.on("Page.frameStoppedLoading", (params) => { if (main(params.frameId)) this.#stopped++; });
  }

  mark(): NavigationMark {
    return { requested: this.#requested, withinDocument: this.#withinDocument, stopped: this.#stopped, loaderId: this.#lifecycle.loaderId };
  }

  async follow(mark: NavigationMark, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    await this.#idle.afterAction(timeoutMs);
    const observed = this.#lifecycle.loaderId;
    if (this.#requested === mark.requested && this.#lifecycle.loaderId === mark.loaderId) return;
    const moved = () => this.#lifecycle.loaderId !== mark.loaderId || this.#withinDocument !== mark.withinDocument || this.#stopped !== mark.stopped;
    if (!moved()) {
      await new Promise<void>((resolve) => {
        const check = () => queueMicrotask(() => { if (moved()) finish(); });
        const offs = ["Page.frameNavigated", "Page.navigatedWithinDocument", "Page.frameStoppedLoading"].map((event) => this.#session.on(event, check));
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
        function finish() {
          for (const off of offs) off();
          clearTimeout(timer);
          resolve();
        }
      });
    }
    if (this.#lifecycle.loaderId !== mark.loaderId) {
      await this.#lifecycle.waitFor("domcontentloaded", { timeoutMs: Math.max(1, deadline - Date.now()) }).catch(() => {});
      if (this.#lifecycle.loaderId !== observed) await this.#idle.afterAction(deadline - Date.now());
    }
  }
}
