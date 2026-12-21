import { formatWithOptions, inspect } from "node:util";
import { appendConsoleLog } from "./error-log";

const BRIDGE_KEY = Symbol.for("pi-tokyo-night.tui-console");
const METHODS = ["log", "info", "debug", "trace", "warn", "error", "dir", "dirxml", "clear"] as const;
const shared = globalThis as typeof globalThis & {
  [BRIDGE_KEY]?: { restore: () => void };
};

function intercept(target: Console): () => void {
  const restorers: (() => void)[] = [];
  let writing = false;
  for (const method of METHODS) {
    let original: Console[typeof method];
    try {
      original = target[method];
      if (typeof original !== "function") continue;
    } catch {
      continue;
    }
    const wrapped = (...args: unknown[]) => {
      // A cached wrapper must also respect a later interactive session.
      if (!shared[BRIDGE_KEY]) return Reflect.apply(original, target, args);
      if (writing) return;
      writing = true;
      try {
        let message = method === "dir"
          ? inspect(args[0], { ...args[1] as object, customInspect: false, colors: false })
          : formatWithOptions({ customInspect: false }, ...args);
        if (method === "trace") {
          const trace = new Error(message);
          trace.name = "Trace";
          Error.captureStackTrace(trace, wrapped);
          message = trace.stack ?? message;
        }
        appendConsoleLog(method.toUpperCase(), message);
      } catch {
        // A formatting or logging failure must not write into the active TUI.
      } finally {
        writing = false;
      }
    };
    try {
      if (!Reflect.set(target, method, wrapped)) continue;
    } catch {
      continue;
    }
    restorers.push(() => {
      try {
        if (target[method] === wrapped) Reflect.set(target, method, original);
      } catch {
        // A later extension can lock one method. Restore the rest independently.
      }
    });
  }
  return () => {
    for (const restore of restorers) restore();
  };
}

/** A Pi reload can start a new runtime before the old shutdown finishes. */
export function installConsoleBridge(): () => void {
  const owner = { restore: shared[BRIDGE_KEY]?.restore ?? intercept(console) };
  shared[BRIDGE_KEY] = owner;
  return () => {
    if (shared[BRIDGE_KEY] !== owner) return;
    delete shared[BRIDGE_KEY];
    owner.restore();
  };
}
