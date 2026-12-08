// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});

afterEach(() => {
  document.head
    .querySelectorAll("script[data-prefetch-test]")
    .forEach((node) => node.remove());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function manifest(id: string, urls = [`/assets/${id}.js`]): void {
  const script = document.createElement("script");
  script.id = `bb-prefetch-${id}`;
  script.dataset.prefetchTest = "true";
  script.textContent = JSON.stringify(urls);
  document.head.append(script);
}

it.each(["headers", "body"])(
  "retires a speculative download stalled at %s and lets its demand import proceed",
  async (phase) => {
    const { downloadSplit, prepareSplitImport } =
      await import("./split-prefetch");
    manifest("stalled");
    let signal: AbortSignal | undefined;
    let release: () => void = () => {};
    const blocked = new Promise<ArrayBuffer>((resolve, reject) => {
      release = () => resolve(new ArrayBuffer(0));
      vi.stubGlobal(
        "fetch",
        (_input: RequestInfo | URL, init?: RequestInit) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
          return phase === "headers"
            ? blocked.then(() => ({
                ok: true,
                arrayBuffer: async () => new ArrayBuffer(0),
              }))
            : Promise.resolve({ ok: true, arrayBuffer: () => blocked });
        },
      );
    });
    const downloading = downloadSplit("stalled");
    let importReady = false;
    const importing = prepareSplitImport("stalled").then(() => {
      importReady = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(importReady).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(importReady).toBe(true);
      expect(signal?.aborted).toBe(true);
      await downloading;
      await importing;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      await downloading;
      await importing;
    }
  },
);

it("clears the deadline after a complete successful body and retains cache deduplication", async () => {
  const { downloadSplit } = await import("./split-prefetch");
  manifest("healthy", ["/assets/shared.js"]);
  manifest("same-asset", ["/assets/shared.js"]);
  let signal: AbortSignal | undefined;
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
  });
  vi.stubGlobal("fetch", fetch);
  await downloadSplit("healthy");
  expect(signal).toBeDefined();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(signal?.aborted).toBe(false);
  await downloadSplit("same-asset");
  expect(fetch).toHaveBeenCalledOnce();
});

it("clears deadlines on HTTP failure and permits another split to fetch the asset", async () => {
  const { downloadSplit } = await import("./split-prefetch");
  manifest("failed", ["/assets/retry.js"]);
  manifest("replacement", ["/assets/retry.js"]);
  let failedSignal: AbortSignal | null | undefined;
  const fetch = vi
    .fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(""),
    )
    .mockImplementationOnce(async (_input, init) => {
      failedSignal = init?.signal;
      return new Response("unread error body", { status: 503 });
    });
  vi.stubGlobal("fetch", fetch);
  await downloadSplit("failed");
  expect(failedSignal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  await downloadSplit("replacement");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
