import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/sandbox/types";
import { QuickJsSandbox } from "../src/sandbox/quickjs";
import { describeSandboxContract } from "./sandbox-contract";

const noHost = { capabilities: [], call: async () => null };

describeSandboxContract("QuickJsSandbox", () => new QuickJsSandbox());

describe("QuickJsSandbox specifics", () => {
  it("stops a synchronous infinite loop with the CPU limit", async () => {
    const result = await new QuickJsSandbox().run("while (true) {}", noHost);
    expect(result).toMatchObject({ ok: false, error: { name: "CpuLimitError" } });
  });

  it("stops an infinite loop that resumes after a capability call", async () => {
    const host = { capabilities: ["test.ping"], call: async () => "pong" };
    const result = await new QuickJsSandbox().run("await host.test.ping(); while (true) {}", host);
    expect(result).toMatchObject({ ok: false, error: { name: "CpuLimitError" } });
  });

  it("the CPU limit cannot be caught by the code", async () => {
    const result = await new QuickJsSandbox().run(
      "try { while (true) {} } catch (error) { return 'caught'; }",
      noHost,
    );
    expect(result).toMatchObject({ ok: false, error: { name: "CpuLimitError" } });
  });

  it("stops code that allocates without limit at the memory limit", async () => {
    const result = await new QuickJsSandbox().run(
      "const chunks = []; while (true) chunks.push(new Array(1 << 20).fill(1));",
      noHost,
      { ...DEFAULT_LIMITS, cpuMs: 100_000 },
    );
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/out of memory/i) } });
  });

  it("has no timers", async () => {
    const result = await new QuickJsSandbox().run("return typeof setTimeout;", noHost);
    expect(result).toMatchObject({ ok: true, value: "undefined" });
  });
});
