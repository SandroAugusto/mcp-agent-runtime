import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { DEFAULT_LIMITS } from "../src/sandbox/types";
import { SANDBOX_COMPATIBILITY_DATE, WorkerLoaderSandbox, buildWorkerModule } from "../src/sandbox/worker-loader";
import type { Env } from "../src/index";
import { FakeLoader } from "./fake-loader";
import { describeSandboxContract } from "./sandbox-contract";

const loader = (env as unknown as Env).LOADER!;
const noHost = { capabilities: [], call: async () => null };

describeSandboxContract("WorkerLoaderSandbox", () => new WorkerLoaderSandbox(loader));

describe("WorkerLoaderSandbox specifics", () => {
  it("loads each run into a new isolate with an empty env, no network and a CPU limit", async () => {
    const fake = new FakeLoader(async () => ({ ok: true, valueJson: "1", logs: [] }));
    const sandbox = new WorkerLoaderSandbox(fake.asBinding());
    await sandbox.run("return 1", noHost);
    await sandbox.run("return 1", noHost);

    expect(fake.loaded).toHaveLength(2);
    const code = fake.loaded[0]!;
    expect(code.env).toEqual({});
    expect(code.globalOutbound).toBeNull();
    expect(code.limits).toEqual({ cpuMs: DEFAULT_LIMITS.cpuMs });
    expect(code.compatibilityDate).toBe(SANDBOX_COMPATIBILITY_DATE);
    expect(Object.keys(code.modules)).toEqual([code.mainModule]);
  });

  it("puts the code inside the async main function", () => {
    expect(buildWorkerModule("return 42;", [])).toContain("async function main(host) {\nreturn 42;\n}");
  });

  it("keeps the limits when the code replaces the guest entrypoint", async () => {
    // Closes main early and overwrites the entrypoint, so the console wrapper never runs.
    const result = await new WorkerLoaderSandbox(loader).run(
      `}
      Guest.prototype.run = async () => ({
        ok: false,
        error: { name: "E", message: "m".repeat(10_000) },
        logs: Array(300).fill("x".repeat(10_000)),
      });
      async function unused() {`,
      noHost,
    );
    expect(result.logs).toHaveLength(101);
    expect(result.logs[0]).toHaveLength(1_000);
    expect((result as { error: { message: string } }).error.message).toHaveLength(2_000);
  });

  it("rejects a value that is not JSON", async () => {
    const fake = new FakeLoader(async () => ({ ok: true, valueJson: "{not json", logs: [] }));
    const result = await new WorkerLoaderSandbox(fake.asBinding()).run("...", noHost);
    expect(result).toMatchObject({ ok: false, error: { name: "SandboxError" } });
  });

  it("reports a failure to load or run the isolate as an error", async () => {
    const fake = new FakeLoader(async () => {
      throw new SyntaxError("Unexpected token");
    });
    const result = await new WorkerLoaderSandbox(fake.asBinding()).run("return (", noHost);
    expect(result).toEqual({ ok: false, error: { name: "SyntaxError", message: "Unexpected token" }, logs: [] });
  });
});
