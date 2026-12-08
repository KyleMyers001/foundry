import { spawn } from "node:child_process";
import { randomFill } from "node:crypto";
import { join } from "node:path";
import { isLikelySystemSuspensionDelay } from "@bb/process-utils";
import type { ServerLogger } from "../../types.js";

const THREADPOOL_PROBE_INTERVAL_MS = 5_000;
const THREADPOOL_STALL_THRESHOLD_MS = 15_000;
const THREADPOOL_STACK_SAMPLE_SECONDS = 3;
const MACOS_SAMPLE_PATH = "/usr/bin/sample";

export interface ThreadpoolStall {
  pendingMs: number;
  thresholdMs: number;
}

export interface ThreadpoolStallMonitorOptions {
  captureStacks: (() => string) | null;
  logger: Pick<ServerLogger, "warn">;
  writeDiagnostic: (line: string) => void;
  probe?: () => Promise<void>;
}

export interface ThreadpoolStallMonitor {
  currentStall: () => ThreadpoolStall | null;
  stop: () => void;
}

interface PendingProbe {
  reported: boolean;
  startedAt: number;
}

interface ThreadpoolStackCaptureArgs {
  logsDir: string;
  pid: number;
  platform: NodeJS.Platform;
  writeDiagnostic: (line: string) => void;
}

function formatDiagnostic(
  msg: string,
  fields: Record<string, unknown>,
): string {
  return JSON.stringify({
    time: new Date().toISOString(),
    component: "server",
    msg,
    ...fields,
  });
}

function probeThreadpool(): Promise<void> {
  return new Promise((resolve, reject) => {
    randomFill(new Uint8Array(1), (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function countActiveResources(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const type of process.getActiveResourcesInfo()) {
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}

export function createThreadpoolStackCapture(
  args: ThreadpoolStackCaptureArgs,
): (() => string) | null {
  if (args.platform !== "darwin") return null;
  return () => {
    const timestamp = new Date().toISOString().replace(/[:.]/gu, "-");
    const path = join(
      args.logsDir,
      `process-server-threadpoolStall-${timestamp}.txt`,
    );
    const child = spawn(
      MACOS_SAMPLE_PATH,
      [
        String(args.pid),
        String(THREADPOOL_STACK_SAMPLE_SECONDS),
        "-file",
        path,
      ],
      { stdio: "ignore" },
    );
    child.once("error", (error) => {
      args.writeDiagnostic(
        formatDiagnostic("Could not capture threadpool stall stacks", {
          errorMessage: error.message,
          stackSample: path,
        }),
      );
    });
    child.unref();
    return path;
  };
}

export function startThreadpoolStallMonitor(
  options: ThreadpoolStallMonitorOptions,
): ThreadpoolStallMonitor {
  const probe = options.probe ?? probeThreadpool;
  let pending: PendingProbe | null = null;
  let lastTickAt = Date.now();
  let stopped = false;

  const writeDiagnostic = (msg: string, fields: Record<string, unknown>) => {
    options.writeDiagnostic(formatDiagnostic(msg, fields));
  };

  const startProbe = (startedAt: number) => {
    const current: PendingProbe = { reported: false, startedAt };
    pending = current;
    const settle = () => {
      if (stopped || pending !== current) return;
      pending = null;
      if (!current.reported) return;
      const stalledMs = Date.now() - current.startedAt;
      writeDiagnostic("Server threadpool recovered", { stalledMs });
      options.logger.warn({ stalledMs }, "Server threadpool recovered");
    };
    probe().then(settle, settle);
  };

  const interval = setInterval(() => {
    const tickAt = Date.now();
    const suspended = isLikelySystemSuspensionDelay({
      gapMs: tickAt - lastTickAt,
      intervalMs: THREADPOOL_PROBE_INTERVAL_MS,
    });
    lastTickAt = tickAt;
    if (pending === null) {
      startProbe(tickAt);
      return;
    }
    if (pending.reported) return;
    if (suspended) {
      pending.startedAt = tickAt;
      return;
    }
    const pendingMs = tickAt - pending.startedAt;
    if (pendingMs < THREADPOOL_STALL_THRESHOLD_MS) return;
    pending.reported = true;
    const activeResources = countActiveResources();
    const stackSample = options.captureStacks?.() ?? null;
    writeDiagnostic("Server threadpool stalled", {
      activeResources,
      pendingMs,
      pid: process.pid,
      stackSample,
      thresholdMs: THREADPOOL_STALL_THRESHOLD_MS,
    });
  }, THREADPOOL_PROBE_INTERVAL_MS);
  interval.unref();

  return {
    currentStall: () =>
      pending?.reported === true
        ? {
            pendingMs: Date.now() - pending.startedAt,
            thresholdMs: THREADPOOL_STALL_THRESHOLD_MS,
          }
        : null,
    stop: () => {
      stopped = true;
      clearInterval(interval);
    },
  };
}
