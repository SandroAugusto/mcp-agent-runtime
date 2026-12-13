/**
 * The contract every sandbox backend implements. `execute` only talks to this
 * interface, so a backend can be swapped without touching the MCP server.
 *
 * What the interface cannot express is how strong a backend's boundary is.
 * The contract tests (test/sandbox-contract.ts) pin down behavior; the README
 * describes each backend's boundary.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * Everything the code in the sandbox can reach. Capabilities are plain JSON in
 * and JSON out, always async, so any backend can bridge them.
 */
export interface HostApi {
  /** Dotted names, called from sandbox code as `await host.<group>.<method>(input)`. */
  readonly capabilities: readonly string[];
  call(name: string, input: JsonValue): Promise<JsonValue>;
}

export interface SandboxLimits {
  /** CPU time for one run. How it is enforced depends on the backend. */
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

export const MAX_LOG_LINES = 100;
export const MAX_LOG_LINE_CHARS = 1_000;
const MAX_ERROR_CHARS = 2_000;

export type ExecuteResult =
  | { ok: true; value: unknown; logs: string[]; truncated?: true }
  | { ok: false; error: { name: string; message: string }; logs: string[] };

export interface Sandbox {
  run(code: string, host: HostApi, limits?: SandboxLimits): Promise<ExecuteResult>;
}

/**
 * What a capability call returns to the guest. Errors travel as data, so no
 * exception ever crosses the boundary in either direction.
 */
export type CallOutcome = { ok: true; value: JsonValue } | { ok: false; error: { name: string; message: string } };

/** Runs a capability call for the guest: JSON in, JSON out, errors as data. */
export async function callHost(host: HostApi, name: unknown, input: unknown): Promise<CallOutcome> {
  try {
    return { ok: true, value: toJson(await host.call(String(name), toJson(input))) };
  } catch (error) {
    const { name: errorName, message } = error instanceof Error ? error : { name: "Error", message: String(error) };
    return { ok: false, error: capError(errorName, message) };
  }
}

/** What a backend's guest side reports. Treated as untrusted. */
export interface RawResult {
  ok: boolean;
  valueJson?: string;
  error?: { name: string; message: string };
  logs: string[];
}

export class WallClockTimeout extends Error {}

/** Races `work` against the wall clock limit. */
export async function withWallClock<T>(work: Promise<T>, wallMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WallClockTimeout()), wallMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function failure(error: unknown, wallMs: number): ExecuteResult {
  if (error instanceof WallClockTimeout) {
    return {
      ok: false,
      error: { name: "TimeoutError", message: `Execution took longer than ${wallMs} ms` },
      logs: [],
    };
  }
  if (error instanceof Error) {
    return { ok: false, error: capError(error.name, error.message), logs: [] };
  }
  return { ok: false, error: capError("Error", String(error)), logs: [] };
}

function capped(value: unknown, max: number): string {
  return String(value).slice(0, max);
}

function capError(name: unknown, message: unknown) {
  return { name: capped(name, MAX_ERROR_CHARS), message: capped(message, MAX_ERROR_CHARS) };
}

function capLogs(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  // One extra line is allowed for the guest's own "more lines dropped" note.
  if (logs.length <= MAX_LOG_LINES + 1) return logs.map((line) => capped(line, MAX_LOG_LINE_CHARS));
  const kept = logs.slice(0, MAX_LOG_LINES).map((line) => capped(line, MAX_LOG_LINE_CHARS));
  kept.push(`(${logs.length - MAX_LOG_LINES} more lines dropped)`);
  return kept;
}

/**
 * Turns what the guest reported into a result. The guest can be replaced by
 * the code it runs, so every limit is applied again here, on the host side.
 */
export function normalize(raw: unknown, maxValueChars: number): ExecuteResult {
  const result = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<RawResult>;
  const logs = capLogs(result.logs);

  if (result.ok !== true) {
    const error = (typeof result.error === "object" && result.error !== null ? result.error : {}) as {
      name?: unknown;
      message?: unknown;
    };
    return { ok: false, error: capError(error.name ?? "Error", error.message ?? "Unknown error"), logs };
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

/** Keeps only what survives a JSON round trip, so nothing but data crosses into the host. */
export function toJson(value: unknown): JsonValue {
  const json = JSON.stringify(value);
  return json === undefined ? null : (JSON.parse(json) as JsonValue);
}
