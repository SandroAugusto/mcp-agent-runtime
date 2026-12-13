import variant from "@jitl/quickjs-ng-wasmfile-release-sync";
import wasmModule from "@jitl/quickjs-ng-wasmfile-release-sync/wasm";
import {
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
  memoizePromiseFactory,
  newQuickJSWASMModuleFromVariant,
  newVariant,
} from "quickjs-emscripten-core";
import { guestPrelude } from "./guest";
import {
  DEFAULT_LIMITS,
  type ExecuteResult,
  type HostApi,
  type Sandbox,
  type SandboxLimits,
  callHost,
  failure,
  normalize,
  withWallClock,
} from "./types";

/**
 * Workers can't compile WebAssembly from bytes at runtime, so the module is
 * imported (wrangler compiles it at build time) and handed to Emscripten.
 * The WASM instance is created once per Worker isolate and reused.
 */
const getQuickJS = memoizePromiseFactory(
  (): Promise<QuickJSWASMModule> => newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule })),
);

/**
 * `Date.now()` doesn't advance while a Worker runs code, so QuickJS can't be
 * stopped by a clock. Instead the CPU limit is a budget of interrupt-handler
 * calls: `cpuMs * INTERRUPTS_PER_MS`.
 *
 * The rate depends on what the code does. Measured on Node with the same WASM
 * build, one second of each workload: tight loop 2.31 calls/ms, string
 * concatenation 0.38, object creation plus JSON.stringify 0.06. The constant
 * uses the fastest rate, so a tight loop stops near `cpuMs`, while
 * allocation-heavy code can run up to ~40x longer before the budget runs out.
 * It stops runaway code; it is not a CPU time guarantee. On a deployed Worker
 * the platform's own CPU limit still applies on top.
 */
export const INTERRUPTS_PER_MS = 2.3;

const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const STACK_LIMIT_BYTES = 512 * 1024;

export class CpuLimitError extends Error {
  override name = "CpuLimitError";
}

/**
 * Runs each call in a fresh QuickJS runtime and context, compiled to WASM and
 * running inside the Worker's own isolate. The context has no `fetch`, no
 * timers and no access to the Worker's `env`; capabilities reach it as one
 * function that takes and returns JSON strings.
 *
 * Boundary: the interpreter. It shares the isolate with the Worker, so a bug
 * that escapes QuickJS reaches everything the Worker can reach. Weaker than a
 * separate isolate, but it runs on the Workers Free plan.
 */
export class QuickJsSandbox implements Sandbox {
  async run(code: string, host: HostApi, limits: SandboxLimits = DEFAULT_LIMITS): Promise<ExecuteResult> {
    const QuickJS = await getQuickJS();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(STACK_LIMIT_BYTES);

    const budget = Math.max(1, Math.round(limits.cpuMs * INTERRUPTS_PER_MS));
    let interrupts = 0;
    runtime.setInterruptHandler(() => ++interrupts > budget);
    const cpuError = () => new CpuLimitError(`Execution used more than ${limits.cpuMs} ms of CPU`);

    const context = runtime.newContext();
    let disposed = false;
    // Promises handed to the guest for capability calls still in flight. They must be
    // freed before the runtime, or QuickJS aborts on leaked objects.
    const pending = new Set<QuickJSDeferredPromise>();
    let settle!: { done: (json: string) => void; fail: (error: unknown) => void };
    const outcome = new Promise<string>((done, fail) => (settle = { done, fail }));

    /** Turns a QuickJS exception into a host error, preferring the CPU limit as the cause. */
    const toHostError = (handle: QuickJSHandle): Error => {
      const dumped = context.dump(handle) as { name?: unknown; message?: unknown } | undefined;
      handle.dispose();
      if (interrupts > budget) return cpuError();
      const error = new Error(String(dumped?.message ?? dumped));
      error.name = String(dumped?.name ?? "Error");
      return error;
    };

    /** Runs queued promise jobs, which is where awaited code resumes. */
    const pump = () => {
      const result = runtime.executePendingJobs();
      if (result.error) settle.fail(toHostError(result.error));
    };

    const callFn = context.newFunction("__call", (nameHandle, inputHandle) => {
      const name = context.getString(nameHandle);
      const inputJson = context.getString(inputHandle);
      const deferred = context.newPromise();
      pending.add(deferred);
      void (async () => {
        let input: unknown = null;
        try {
          input = JSON.parse(inputJson);
        } catch {}
        const result = await callHost(host, name, input);
        if (disposed) return;
        const value = context.newString(JSON.stringify(result));
        deferred.resolve(value);
        value.dispose();
        deferred.dispose();
        pending.delete(deferred);
        pump();
      })();
      return deferred.handle;
    });
    context.setProp(context.global, "__call", callFn);
    callFn.dispose();

    const doneFn = context.newFunction("__done", (resultHandle) => {
      settle.done(context.getString(resultHandle));
    });
    context.setProp(context.global, "__done", doneFn);
    doneFn.dispose();

    try {
      const script = `${guestPrelude(host.capabilities)}
async function main(host) {
${code}
}
__runGuest(
  async (name, input) => JSON.parse(await __call(String(name), JSON.stringify(input) ?? "null")),
  main,
).then(
  (result) => __done(JSON.stringify(result)),
  (error) => __done(JSON.stringify({ ok: false, error: { name: "SandboxError", message: String(error) }, logs: [] })),
);
`;
      const evaluated = context.evalCode(script, "guest.js");
      if (evaluated.error) throw toHostError(evaluated.error);
      evaluated.value.dispose();
      pump();

      const rawJson = await withWallClock(outcome, limits.wallMs);
      return normalize(JSON.parse(rawJson), limits.maxValueChars);
    } catch (error) {
      return failure(error, limits.wallMs);
    } finally {
      disposed = true;
      for (const deferred of pending) deferred.dispose();
      context.dispose();
      runtime.dispose();
    }
  }
}
