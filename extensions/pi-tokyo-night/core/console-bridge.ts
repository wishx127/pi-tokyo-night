import { Writable } from "node:stream";
import { format, inspect } from "node:util";
import { appendConsoleLog } from "./error-log";

const BRIDGE_KEY = Symbol.for("pi-tokyo-night.tui-console");
const METHODS = ["log", "info", "debug", "trace", "warn", "error", "dir", "dirxml", "clear"] as const;
const shared = globalThis as typeof globalThis & {
  [BRIDGE_KEY]?: { restore: () => void };
};

function intercept(target: Console): () => void {
  const restorers: (() => void)[] = [];
  let writing = false;
  // Node's pre-bound methods (including ESM imports) still use their Console's
  // output destinations. Leave Pi's process streams and custom sinks alone.
  for (const key of ["_stdout", "_stderr"] as const) {
    try {
      if (!Object.hasOwn(target, key)) continue;
      const original = Reflect.get(target, key);
      if (original !== (key === "_stdout" ? process.stdout : process.stderr)) continue;
      const sink = new Writable({
        decodeStrings: false,
        write(chunk, _encoding, done) {
          if (!shared[BRIDGE_KEY]) {
            original.write(chunk, done);
            return;
          }
          try {
            appendConsoleLog(key === "_stdout" ? "STDOUT" : "STDERR", String(chunk).replace(/\r?\n$/, ""));
          } catch {
            // Never forward a failed log write to the TUI.
          }
          done();
        },
      });
      if (!Reflect.set(target, key, sink)) continue;
      restorers.push(() => {
        if (Reflect.get(target, key) === sink) Reflect.set(target, key, original);
      });
    } catch {
      // These destinations are Node internals and may be unavailable.
    }
  }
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
        // Custom inspectors can redact fields. Only console.dir opts out by default.
        let message = method === "dir"
          ? inspect(args[0], { customInspect: false, ...args[1] as object, colors: false })
          : format(...args);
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
      if (target[method] === wrapped) Reflect.set(target, method, original);
    });
  }
  return () => {
    for (const restore of restorers) {
      try {
        restore();
      } catch {
        // Another extension can lock one property. Restore the rest independently.
      }
    }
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
