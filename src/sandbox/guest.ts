import { MAX_LOG_LINE_CHARS, MAX_LOG_LINES } from "./types";

/**
 * JavaScript that runs on the guest side of every backend. It defines
 * `__runGuest(call, main)`, which captures console output, builds `host` from
 * the capability names, runs the model's code and reports a RawResult.
 *
 * Nothing here is a security boundary: the code it runs can replace any of it.
 * The host applies the limits again (see `normalize`).
 */
export function guestPrelude(capabilities: readonly string[]): string {
  return `
const __CAPABILITIES = ${JSON.stringify(capabilities)};

function __format(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function __serialize(value) {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {}
  return JSON.stringify(String(value));
}

function __buildHost(call) {
  const host = {};
  for (const name of __CAPABILITIES) {
    const path = name.split(".");
    let node = host;
    for (const part of path.slice(0, -1)) node = node[part] ??= {};
    node[path[path.length - 1]] = async (input) => {
      const outcome = await call(name, input === undefined ? null : input);
      if (outcome.ok) return outcome.value;
      const error = new Error(outcome.error.message);
      error.name = outcome.error.name;
      throw error;
    };
  }
  const freeze = (node) => {
    for (const child of Object.values(node)) if (typeof child === "object") freeze(child);
    return Object.freeze(node);
  };
  return freeze(host);
}

async function __runGuest(call, main) {
  // Not every backend has a console (QuickJS doesn't).
  if (typeof globalThis.console !== "object" || globalThis.console === null) globalThis.console = {};
  const logs = [];
  let dropped = 0;
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    console[level] = (...args) => {
      if (logs.length >= ${MAX_LOG_LINES}) {
        dropped++;
        return;
      }
      const prefix = level === "log" ? "" : level + ": ";
      logs.push((prefix + args.map(__format).join(" ")).slice(0, ${MAX_LOG_LINE_CHARS}));
    };
  }
  const done = () => (dropped > 0 ? [...logs, "(" + dropped + " more lines dropped)"] : logs);

  try {
    const value = await main(__buildHost(call));
    return { ok: true, valueJson: __serialize(value), logs: done() };
  } catch (error) {
    const name = typeof error?.name === "string" ? error.name : "Error";
    const message = typeof error?.message === "string" ? error.message : __format(error);
    return { ok: false, error: { name, message }, logs: done() };
  }
}
`;
}
