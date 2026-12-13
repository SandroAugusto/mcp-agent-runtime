/**
 * The behavior every sandbox backend must have. Each backend's test file calls
 * `describeSandboxContract` with a factory; a backend is swappable only if it
 * passes all of it.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type HostApi, type JsonValue, type Sandbox } from "../src/sandbox/types";

interface TestHost extends HostApi {
  received: Array<{ name: string; input: JsonValue }>;
}

function testHost(): TestHost {
  const received: TestHost["received"] = [];
  return {
    received,
    capabilities: ["math.add", "test.echo", "test.fail", "test.sleep", "deep.nested.ping"],
    async call(name, input) {
      received.push({ name, input });
      switch (name) {
        case "math.add": {
          const { a, b } = input as { a: number; b: number };
          return a + b;
        }
        case "test.echo":
          return input;
        case "test.fail":
          throw new Error("capability failed");
        case "test.sleep":
          await new Promise((resolve) => setTimeout(resolve, 10_000));
          return null;
        case "deep.nested.ping":
          return "pong";
        default:
          throw new Error(`Unknown capability: ${name}`);
      }
    },
  };
}

export function describeSandboxContract(name: string, makeSandbox: () => Sandbox) {
  describe(`${name}: sandbox contract`, () => {
    const run = (code: string, host: HostApi = testHost(), limits = DEFAULT_LIMITS) =>
      makeSandbox().run(code, host, limits);

    it("returns the value and the console output", async () => {
      const result = await run(`
        console.log("adding", { a: 1 });
        console.warn("careful");
        return [1, 2, 3].map((n) => n * 2);
      `);
      expect(result).toEqual({ ok: true, value: [2, 4, 6], logs: ['adding {"a":1}', "warn: careful"] });
    });

    it("returns undefined when the code returns nothing", async () => {
      expect(await run("console.log('done')")).toEqual({ ok: true, value: undefined, logs: ["done"] });
    });

    it("reports a thrown error and keeps the output before it", async () => {
      const result = await run(`
        console.log("step 1");
        throw new RangeError("out of range");
      `);
      expect(result).toEqual({ ok: false, error: { name: "RangeError", message: "out of range" }, logs: ["step 1"] });
    });

    it("reports a syntax error", async () => {
      const result = await run("return (");
      expect(result.ok).toBe(false);
    });

    it("has no network access", async () => {
      const result = await run(`
        if (typeof fetch !== "function") return "no fetch";
        try {
          await fetch("https://example.com");
          return "reached the network";
        } catch (error) {
          return "blocked";
        }
      `);
      expect(result).toMatchObject({ ok: true });
      expect(["no fetch", "blocked"]).toContain((result as { value: unknown }).value);
    });

    it("sees no server configuration", async () => {
      const result = await run(`
        const seen = { env: typeof env, globals: Object.getOwnPropertyNames(globalThis) };
        if (typeof process !== "undefined") seen.processEnv = Object.keys(process.env ?? {});
        return seen;
      `);
      const value = (result as { value: { env: string; globals: string[]; processEnv?: string[] } }).value;
      expect(value.env).toBe("undefined");
      for (const name of ["AUTH_TOKEN", "LOADER"]) {
        expect(value.globals).not.toContain(name);
        expect(value.processEnv ?? []).not.toContain(name);
      }
    });

    it("calls capabilities on the host, including nested names", async () => {
      const host = testHost();
      const result = await run(
        `return [await host.math.add({ a: 2, b: 3 }), await host.deep.nested.ping()];`,
        host,
      );
      expect(result).toEqual({ ok: true, value: [5, "pong"], logs: [] });
      expect(host.received).toEqual([
        { name: "math.add", input: { a: 2, b: 3 } },
        { name: "deep.nested.ping", input: null },
      ]);
    });

    it("passes only JSON to the host", async () => {
      const host = testHost();
      await run(`return await host.test.echo({ when: new Date(0), fn: () => 1, list: [undefined] });`, host);
      expect(host.received[0]!.input).toEqual({ when: "1970-01-01T00:00:00.000Z", list: [null] });
    });

    it("surfaces a capability error as a catchable error", async () => {
      const result = await run(`
        try {
          await host.test.fail();
        } catch (error) {
          return [error instanceof Error, error.message];
        }
      `);
      expect(result).toMatchObject({ ok: true, value: [true, "capability failed"] });
    });

    it("gives the code a frozen host", async () => {
      const result = await run(`return [Object.isFrozen(host), Object.isFrozen(host.math), Object.isFrozen(host.deep.nested)];`);
      expect(result).toMatchObject({ ok: true, value: [true, true, true] });
    });

    it("caps the console output", async () => {
      const result = await run(`for (let i = 0; i < 500; i++) console.log("x".repeat(5000));`);
      expect(result.logs).toHaveLength(101);
      expect(result.logs[0]).toHaveLength(1_000);
      expect(result.logs[100]).toBe("(400 more lines dropped)");
    });

    it("truncates a value longer than the limit", async () => {
      const result = await run(`return "x".repeat(50);`, testHost(), { ...DEFAULT_LIMITS, maxValueChars: 10 });
      expect(result).toMatchObject({ ok: true, truncated: true });
      expect((result as { value: string }).value).toHaveLength(10);
    });

    it("does not share globals between runs", async () => {
      const sandbox = makeSandbox();
      await sandbox.run("globalThis.leftover = 'from the first run';", testHost());
      const result = await sandbox.run("return typeof globalThis.leftover;", testHost());
      expect(result).toMatchObject({ ok: true, value: "undefined" });
    });

    it("stops waiting after the wall clock limit", async () => {
      const started = Date.now();
      const result = await run("await host.test.sleep();", testHost(), { ...DEFAULT_LIMITS, wallMs: 200 });
      expect(result).toEqual({
        ok: false,
        error: { name: "TimeoutError", message: "Execution took longer than 200 ms" },
        logs: [],
      });
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });
}
