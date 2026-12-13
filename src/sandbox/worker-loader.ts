import { guestPrelude } from "./guest";
import {
  DEFAULT_LIMITS,
  type ExecuteResult,
  type HostApi,
  type CallOutcome,
  type JsonValue,
  type RawResult,
  type Sandbox,
  type SandboxLimits,
  callHost,
  failure,
  normalize,
  withWallClock,
} from "./types";

export const SANDBOX_COMPATIBILITY_DATE = "2026-11-01";

interface GuestEntrypoint {
  run(call: (name: string, input: JsonValue) => Promise<CallOutcome>): Promise<RawResult>;
}

/**
 * Builds the module the isolate runs. The model's code becomes the body of an
 * async function that receives `host`.
 */
export function buildWorkerModule(code: string, capabilities: readonly string[]): string {
  return `import { WorkerEntrypoint } from "cloudflare:workers";
${guestPrelude(capabilities)}
export default class Guest extends WorkerEntrypoint {
  run(call) {
    return __runGuest(call, main);
  }
}

async function main(host) {
${code}
}
`;
}

/**
 * Runs each call in a new isolate created through the Worker Loader binding.
 * The isolate gets an empty `env` and `globalOutbound: null`, so `fetch()` and
 * `connect()` throw. Capabilities reach it as one RPC function, `call`.
 *
 * Boundary: a separate V8 isolate, kept by the platform. CPU is capped with
 * `limits.cpuMs`, which the platform enforces in production and local workerd
 * ignores. Needs the Workers Paid plan to deploy.
 */
export class WorkerLoaderSandbox implements Sandbox {
  constructor(private readonly loader: WorkerLoader) {}

  async run(code: string, host: HostApi, limits: SandboxLimits = DEFAULT_LIMITS): Promise<ExecuteResult> {
    // Only JSON crosses in either direction, whatever the guest sends.
    const call = (name: string, input: JsonValue) => callHost(host, name, input);

    try {
      const worker = this.loader.load({
        compatibilityDate: SANDBOX_COMPATIBILITY_DATE,
        mainModule: "guest.js",
        modules: { "guest.js": buildWorkerModule(code, host.capabilities) },
        env: {},
        globalOutbound: null,
        limits: { cpuMs: limits.cpuMs },
      });
      const entrypoint = worker.getEntrypoint() as unknown as GuestEntrypoint;
      const raw = await withWallClock(entrypoint.run(call), limits.wallMs);
      return normalize(raw, limits.maxValueChars);
    } catch (error) {
      // Timeouts, syntax errors, CPU limit kills and other failures to load or run the isolate.
      return failure(error, limits.wallMs);
    }
  }
}
