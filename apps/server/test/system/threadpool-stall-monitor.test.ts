import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startThreadpoolStallMonitor } from "../../src/services/system/threadpool-stall-monitor.js";

const PROBE_INTERVAL_MS = 5_000;
const STALL_THRESHOLD_MS = 15_000;

interface QueuedProbe {
  promise: Promise<void>;
  release: () => void;
}

function queuedProbe(): QueuedProbe {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function parseDiagnostics(writeDiagnostic: ReturnType<typeof vi.fn>) {
  return writeDiagnostic.mock.calls.map(([line]) => {
    if (typeof line !== "string") throw new Error("Expected a diagnostic line");
    return JSON.parse(line) as Record<string, unknown>;
  });
}

describe("threadpool stall monitor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports a queued probe once, without the logger, and reports recovery", async () => {
    const queued = queuedProbe();
    const probe = vi.fn(() => queued.promise);
    const writeDiagnostic = vi.fn();
    const captureStacks = vi.fn(() => "/logs/stall.txt");
    const logger = { warn: vi.fn() };
    const monitor = startThreadpoolStallMonitor({
      captureStacks,
      logger,
      probe,
      writeDiagnostic,
    });

    vi.advanceTimersByTime(PROBE_INTERVAL_MS + STALL_THRESHOLD_MS - 1);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(writeDiagnostic).not.toHaveBeenCalled();
    expect(monitor.currentStall()).toBeNull();

    vi.advanceTimersByTime(1);
    expect(monitor.currentStall()).toEqual({
      pendingMs: STALL_THRESHOLD_MS,
      thresholdMs: STALL_THRESHOLD_MS,
    });
    expect(captureStacks).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(parseDiagnostics(writeDiagnostic)).toEqual([
      expect.objectContaining({
        msg: "Server threadpool stalled",
        pendingMs: STALL_THRESHOLD_MS,
        thresholdMs: STALL_THRESHOLD_MS,
        pid: process.pid,
        stackSample: "/logs/stall.txt",
        activeResources: expect.any(Object),
      }),
    ]);

    vi.advanceTimersByTime(PROBE_INTERVAL_MS * 4);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(captureStacks).toHaveBeenCalledTimes(1);
    expect(writeDiagnostic).toHaveBeenCalledTimes(1);
    expect(monitor.currentStall()?.pendingMs).toBe(
      STALL_THRESHOLD_MS + PROBE_INTERVAL_MS * 4,
    );

    queued.release();
    await vi.advanceTimersByTimeAsync(0);
    const stalledMs = STALL_THRESHOLD_MS + PROBE_INTERVAL_MS * 4;
    expect(monitor.currentStall()).toBeNull();
    expect(parseDiagnostics(writeDiagnostic)[1]).toEqual(
      expect.objectContaining({
        msg: "Server threadpool recovered",
        stalledMs,
      }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      { stalledMs },
      "Server threadpool recovered",
    );

    vi.advanceTimersByTime(PROBE_INTERVAL_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it("stays quiet while probes keep completing", async () => {
    const probe = vi.fn(() => Promise.resolve());
    const writeDiagnostic = vi.fn();
    const monitor = startThreadpoolStallMonitor({
      captureStacks: null,
      logger: { warn: vi.fn() },
      probe,
      writeDiagnostic,
    });

    await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS * 12);

    expect(probe).toHaveBeenCalledTimes(12);
    expect(writeDiagnostic).not.toHaveBeenCalled();
    expect(monitor.currentStall()).toBeNull();
    monitor.stop();
  });

  it("does not count system suspension toward a stall", () => {
    const queued = queuedProbe();
    const writeDiagnostic = vi.fn();
    const monitor = startThreadpoolStallMonitor({
      captureStacks: null,
      logger: { warn: vi.fn() },
      probe: () => queued.promise,
      writeDiagnostic,
    });

    vi.advanceTimersByTime(PROBE_INTERVAL_MS);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    vi.advanceTimersByTime(PROBE_INTERVAL_MS);
    expect(writeDiagnostic).not.toHaveBeenCalled();

    vi.advanceTimersByTime(STALL_THRESHOLD_MS);
    expect(parseDiagnostics(writeDiagnostic)).toEqual([
      expect.objectContaining({
        msg: "Server threadpool stalled",
        pendingMs: STALL_THRESHOLD_MS,
      }),
    ]);
    queued.release();
    monitor.stop();
  });
});
