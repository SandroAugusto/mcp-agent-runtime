import type { Capability } from "./catalog";

/**
 * Runs model-written code in a fresh isolate created through the Worker Loader
 * binding. The isolate gets an empty `env` and no network: `globalOutbound: null`
 * makes `fetch()` and `connect()` throw. The only things it can reach are the
 * values this module puts into its source.
 */

export const SANDBOX_COMPATIBILITY_DATE = "2026-11-01";

export interface SandboxLimits {
  /** CPU time for the isolate. Enforced by the platform in production; local workerd ignores it. */
  cpuMs: number;
  /** Wall clock time the host waits before giving up. Covers code that waits without using CPU. */
  wallMs: number;
  /** Longest serialized return value kept, in characters. */
  maxValueChars: number;
}

export const DEFAULT_LIMITS: SandboxLimits = {
  cpuMs: 50,
  wallMs: 5_000,
  maxValueChars: 100_000,
};

export type ExecuteResult =
  | { ok: true; value: unknown; logs: string[]; truncated?: true }
  | { ok: false; error: { name: string; message: string }; logs: string[] };

/** What the sandbox entrypoint returns over RPC. Always plain data. */
interface RawResult {
  ok: boolean;
  valueJson?: string;
  error?: { name: string; message: string };
  logs: string[];
}

interface SandboxEntrypoint {
  run(): Promise<RawResult>;
}

const MAX_LOG_LINES = 100;
const MAX_LOG_LINE_CHARS = 1_000;

/**
 * Builds the module the isolate runs. The model's code becomes the body of an
 * async function that receives `host`. Nothing here is a security boundary:
 * code that escapes the function only reaches its own isolate, which is the
 * boundary.
 */
export function buildSandboxModule(code: string, capabilities: readonly Capability[]): string {
  const stubs = capabilities.map(({ name, step, status }) => ({ name, step, status }));

  return `import { WorkerEntrypoint } from "cloudflare:workers";

const CAPABILITIES = ${JSON.stringify(stubs)};
const MAX_LOG_LINES = ${MAX_LOG_LINES};
const MAX_LOG_LINE_CHARS = ${MAX_LOG_LINE_CHARS};

function buildHost() {
  const host = {};
  for (const { name, step } of CAPABILITIES) {
    const [group, method] = name.split(".");
    host[group] ??= {};
    host[group][method] = async () => {
      throw new Error(name + " is not available yet (planned for step " + step + ")");
    };
  }
  for (const group of Object.values(host)) Object.freeze(group);
  return Object.freeze(host);
}

function format(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function serialize(value) {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {}
  return JSON.stringify(String(value));
}

export default class Sandbox extends WorkerEntrypoint {
  async run() {
    const logs = [];
    let dropped = 0;
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      console[level] = (...args) => {
        if (logs.length >= MAX_LOG_LINES) {
          dropped++;
          return;
        }
        const prefix = level === "log" ? "" : level + ": ";
        logs.push((prefix + args.map(format).join(" ")).slice(0, MAX_LOG_LINE_CHARS));
      };
    }
    const done = () => (dropped > 0 ? [...logs, "(" + dropped + " more lines dropped)"] : logs);

    try {
      const value = await main(buildHost());
      return { ok: true, valueJson: serialize(value), logs: done() };
    } catch (error) {
      const name = typeof error?.name === "string" ? error.name : "Error";
      const message = typeof error?.message === "string" ? error.message : format(error);
      return { ok: false, error: { name, message }, logs: done() };
    }
  }
}

async function main(host) {
${code}
}
`;
}

class WallClockTimeout extends Error {}

function errorOf(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: "Error", message: String(error) };
}

export async function runInSandbox(
  loader: WorkerLoader,
  code: string,
  capabilities: readonly Capability[],
  limits: SandboxLimits = DEFAULT_LIMITS,
): Promise<ExecuteResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WallClockTimeout()), limits.wallMs);
  });

  try {
    const worker = loader.load({
      compatibilityDate: SANDBOX_COMPATIBILITY_DATE,
      mainModule: "sandbox.js",
      modules: { "sandbox.js": buildSandboxModule(code, capabilities) },
      env: {},
      globalOutbound: null,
      limits: { cpuMs: limits.cpuMs },
    });
    const entrypoint = worker.getEntrypoint() as unknown as SandboxEntrypoint;
    const raw = await Promise.race([entrypoint.run(), timeout]);
    return normalize(raw, limits.maxValueChars);
  } catch (error) {
    if (error instanceof WallClockTimeout) {
      return {
        ok: false,
        error: { name: "TimeoutError", message: `Execution took longer than ${limits.wallMs} ms` },
        logs: [],
      };
    }
    // Syntax errors, CPU limit kills and other failures to load or run the isolate.
    return { ok: false, error: errorOf(error), logs: [] };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const MAX_ERROR_CHARS = 2_000;

function cappedString(value: unknown, max: number): string {
  return String(value).slice(0, max);
}

/**
 * Everything in `raw` comes from the isolate, and code there can replace the
 * harness (for example by overwriting `Sandbox.prototype.run`). So the limits
 * the harness applies are applied again here, on this side of the boundary.
 */
function capLogs(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  const kept = logs.slice(0, MAX_LOG_LINES).map((line) => cappedString(line, MAX_LOG_LINE_CHARS));
  if (logs.length > MAX_LOG_LINES) kept.push(`(${logs.length - MAX_LOG_LINES} more lines dropped)`);
  return kept;
}

function normalize(raw: unknown, maxValueChars: number): ExecuteResult {
  const result = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<RawResult>;
  const logs = capLogs(result.logs);

  if (result.ok !== true) {
    const error = (typeof result.error === "object" && result.error !== null ? result.error : {}) as Partial<
      RawResult["error"] & object
    >;
    return {
      ok: false,
      error: {
        name: cappedString(error.name ?? "Error", MAX_ERROR_CHARS),
        message: cappedString(error.message ?? "Unknown error", MAX_ERROR_CHARS),
      },
      logs,
    };
  }
  if (result.valueJson === undefined) {
    return { ok: true, value: undefined, logs };
  }
  const valueJson = String(result.valueJson);
  if (valueJson.length > maxValueChars) {
    return { ok: true, value: valueJson.slice(0, maxValueChars), logs, truncated: true };
  }
  try {
    return { ok: true, value: JSON.parse(valueJson) as unknown, logs };
  } catch {
    return { ok: false, error: { name: "SandboxError", message: "The sandbox returned a value that is not JSON" }, logs };
  }
}
