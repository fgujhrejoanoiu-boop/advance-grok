import { ACTION_SETTLE_MS, domQuietScript, heartbeatPath } from "../page-idle.ts";
import type { CdpSession, Params } from "./connection.ts";
import { DriverError, isGone, isUnanswered } from "./errors.ts";
import type { FrameTree } from "./frames.ts";

type Observation = "quiet" | "changed" | "busy" | "navigated";

/** One tab's live Fetch/XHR requests, including those already running when an action finishes. */
export class PageIdle {
  readonly #frames: FrameTree;
  readonly #requests = new Map<string, { session: CdpSession; frameId: string }>();
  readonly #drained = new Set<() => void>();
  #revision = 0;

  constructor(frames: FrameTree) {
    this.#frames = frames;
    this.watch(frames.mainSession);
    frames.onChange(({ frameId, affected }) => {
      for (const [key, request] of this.#requests) {
        if (frameId === frames.mainFrameId || affected.has(request.frameId)) this.#requests.delete(key);
      }
      this.#changed();
    });
  }

  watch(session: CdpSession): void {
    const key = (params: Params) => `${session.id}:${params.requestId}`;
    const finished = (params: Params) => {
      if (this.#requests.delete(key(params))) this.#changed();
    };
    session.on("Network.requestWillBeSent", (params) => {
      const request = params.request as { url?: string } | undefined;
      const frameId = String(params.frameId ?? this.#frames.rootOf(session));
      const frame = this.#frames.get(frameId);
      if (frame?.loaderId && params.loaderId && frame.loaderId !== params.loaderId) return;
      if ((params.type !== "XHR" && params.type !== "Fetch") || heartbeatPath(URL.parse(request?.url ?? "")?.pathname ?? "")) {
        // A redirect can reuse the original request id for a heartbeat.
        finished(params);
        return;
      }
      this.#requests.set(key(params), { session, frameId });
      this.#changed();
    });
    session.on("Network.responseReceived", (params) => {
      if ((params.response as { mimeType?: string } | undefined)?.mimeType === "text/event-stream") finished(params);
    });
    session.on("Network.loadingFinished", finished);
    session.on("Network.loadingFailed", finished);
    session.on("Page.navigatedWithinDocument", () => this.#changed());
    session.onDetach(() => {
      for (const [id, request] of this.#requests) {
        if (request.session === session) this.#requests.delete(id);
      }
      this.#changed();
    });
  }

  #changed(): void {
    this.#revision++;
    if (!this.#requests.size) for (const wake of this.#drained) wake();
  }

  async #observe(frameId: string, deadline: number): Promise<Observation> {
    return this.#frames.inWorld(frameId, async (session, contextId) => {
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) return "busy";
      const answer = await session.send<{ result: { value?: Observation }; exceptionDetails?: unknown }>(
        "Runtime.evaluate", { expression: domQuietScript(timeoutMs), contextId, awaitPromise: true, returnByValue: true },
        { timeoutMs, readOnly: true },
      );
      if (answer.exceptionDetails || !answer.result.value) throw new DriverError("execution", "Could not observe page changes.");
      return answer.result.value;
    });
  }

  /** Failure to observe the result must not make the caller retry an action that already succeeded. */
  async afterAction(timeoutMs: number): Promise<void> {
    await this.wait(Math.min(ACTION_SETTLE_MS, timeoutMs)).catch(() => {});
  }

  /** A quiet DOM interval must overlap a quiet network interval in the same document. */
  async wait(timeoutMs: number): Promise<void> {
    const closed = () => new DriverError("closed", "The tab closed while waiting for it to settle.");
    const timeout = () => new DriverError("timeout", "The page or its requests kept changing until the wait timed out.");
    if (this.#frames.mainSession.detached) throw closed();
    if (timeoutMs <= 0) throw timeout();
    const deadline = Date.now() + timeoutMs;
    let timer: NodeJS.Timeout | undefined;
    let off = () => {};
    const end = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout()), timeoutMs);
      off = this.#frames.mainSession.onDetach(() => reject(closed()));
    });
    try {
      for (;;) {
        if (this.#frames.mainSession.detached) throw closed();
        if (deadline <= Date.now()) throw timeout();
        if (this.#requests.size) {
          let wake!: () => void;
          const drained = new Promise<void>((resolve) => { wake = resolve; });
          this.#drained.add(wake);
          try { await Promise.race([drained, end]); } finally { this.#drained.delete(wake); }
          continue;
        }
        const revision = this.#revision;
        const observations = this.#frames.all().map(async (frame) => {
          try {
            return await this.#observe(frame.id, deadline);
          } catch (error) {
            if (revision !== this.#revision && isGone(error)) return "navigated";
            if (isUnanswered(error)) throw timeout();
            throw error;
          }
        });
        const states = await Promise.race([Promise.all(observations), end]);
        if (revision !== this.#revision || states.includes("navigated")) continue;
        if (states.includes("busy")) throw timeout();
        if (states.length > 1 && states.includes("changed")) continue;
        return;
      }
    } finally {
      clearTimeout(timer);
      off();
    }
  }
}
