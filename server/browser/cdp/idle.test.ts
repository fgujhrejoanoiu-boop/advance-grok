import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeChrome } from "../testing/fake-chrome.ts";
import { CdpBrowser } from "./browser.ts";

const browsers: CdpBrowser[] = [];
afterEach(() => {
  for (const browser of browsers.splice(0)) browser.disconnect();
  vi.useRealTimers();
});

async function open() {
  const chrome = new FakeChrome();
  const browser = await CdpBrowser.connect(chrome, { permissions: false, viewport: null });
  browsers.push(browser);
  const page = await browser.waitForPage();
  const send = (requestId: string, path: string, type = "Fetch") => page.session.emit("Network.requestWillBeSent", {
    requestId, type, frameId: page.targetId, request: { url: "https://example.test" + path },
  });
  const observations = () => chrome.sent.filter((call) => call.method === "Runtime.evaluate" && String(call.params.expression).includes("MutationObserver"));
  vi.useFakeTimers();
  return { page, chrome, send, observations };
}

describe("waiting for a settled tab", () => {
  it("tracks overlapping fetch and XHR through completion and failure, even after Chrome's networkIdle event", async () => {
    const { page, send, observations } = await open();
    page.session.emit("Page.lifecycleEvent", { name: "networkIdle", frameId: page.targetId, loaderId: page.lifecycle.loaderId });
    send("a", "/orders?filter=heartbeat");
    send("b", "/api/ping/results", "XHR");
    const wait = page.waitFor({ load: "settled", timeoutMs: 1_000 });
    page.session.emit("Network.loadingFinished", { requestId: "a" });
    page.session.emit("Network.responseReceived", { requestId: "b", response: { mimeType: "application/json" } });
    await vi.advanceTimersByTimeAsync(100);
    expect(observations()).toHaveLength(0);
    page.session.emit("Network.loadingFailed", { requestId: "b", canceled: true });
    await wait;
    expect(observations()).toHaveLength(1);
    expect(observations()[0]!.params.contextId).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards a quiet interval interrupted by a fast request, even if it already finished", async () => {
    const { chrome, page, send, observations } = await open();
    chrome.delay = (method) => method === "Runtime.evaluate" ? 100 : 0;
    const wait = page.idle.wait(500);
    await vi.advanceTimersByTimeAsync(50);
    send("a", "/orders");
    page.session.emit("Network.loadingFinished", { requestId: "a" });
    await vi.advanceTimersByTimeAsync(150);
    await wait;
    expect(observations()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores heartbeat paths, redirects to them, event streams and non-data resources", async () => {
    const { page, send } = await open();
    send("a", "/api/heartbeat?time=1");
    send("b", "/keep-alive/", "XHR");
    send("c", "/redirect");
    send("c", "/api/PING.json?time=2");
    send("d", "/image.png", "Image");
    send("e", "/events");
    page.session.emit("Network.responseReceived", { requestId: "e", response: { mimeType: "text/event-stream" } });
    await page.idle.wait(500);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forgets work belonging to a detached frame or a replaced document", async () => {
    const { page, send } = await open();
    page.session.emit("Page.frameAttached", { frameId: "child", parentFrameId: page.targetId });
    page.session.emit("Network.requestWillBeSent", { frameId: "child", type: "XHR", requestId: "a" });
    const child = page.idle.wait(500);
    page.session.emit("Page.frameDetached", { frameId: "child" });
    await child;
    send("b", "/orders");
    const moved = page.idle.wait(500);
    page.session.emit("Page.frameNavigated", { frame: { id: page.targetId, loaderId: "new", url: "https://example.test/new" } });
    page.session.emit("Network.requestWillBeSent", { frameId: page.targetId, loaderId: "old", type: "Fetch", requestId: "late" });
    await moved;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out a stalled observer without marking a completed action as lost", async () => {
    const { page, chrome } = await open();
    chrome.hang = (method) => method === "Runtime.evaluate";
    const waiting = expect(page.idle.wait(100)).rejects.toMatchObject({ code: "timeout", detail: undefined });
    await vi.advanceTimersByTimeAsync(100);
    await waiting;
    chrome.hang = () => false;
    await page.idle.wait(100);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a pending request, releases simultaneous waits on close and never stops page scripts", async () => {
    const { chrome, page, send } = await open();
    send("a", "/slow");
    const expired = expect(page.idle.wait(50)).rejects.toMatchObject({ code: "timeout" });
    const waiting = expect(page.idle.wait(3_000)).rejects.toMatchObject({ code: "closed" });
    await vi.advanceTimersByTimeAsync(50);
    await expired;
    chrome.exit();
    await waiting;
    await expect(page.idle.wait(500)).rejects.toMatchObject({ code: "closed" });
    expect(vi.getTimerCount()).toBe(0);
    expect(chrome.sent.some((call) => call.method === "Runtime.terminateExecution")).toBe(false);
  });
});
