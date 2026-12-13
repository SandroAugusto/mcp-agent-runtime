/**
 * `execute` against real isolates: the Worker Loader binding comes from
 * wrangler.jsonc, so each call loads the code into a new isolate in workerd.
 *
 * Not covered here: the CPU limit. Local workerd does not enforce `cpuMs`, and
 * a synchronous infinite loop blocks the whole local runtime, so that case can
 * only be checked on a deployed Worker.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { env } from "cloudflare:workers";
import { DEFAULT_LIMITS } from "../src/sandbox";
import type { Env } from "../src/index";
import { TEST_TOKEN, connectClient } from "./helpers";

// The real bindings: AUTH_TOKEN from the test config, LOADER from wrangler.jsonc.
const realEnv = env as unknown as Env;

let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  client = undefined;
});

async function execute(code: string) {
  client = await connectClient(TEST_TOKEN, realEnv);
  const result = await client.callTool({ name: "execute", arguments: { code } });
  const content = result.content as Array<{ type: string; text: string }>;
  return { isError: result.isError === true, body: JSON.parse(content[0]!.text) };
}

describe("execute in a real isolate", () => {
  it("returns the value and the console output", async () => {
    const { isError, body } = await execute(`
      console.log("adding", { a: 1 });
      console.warn("careful");
      return [1, 2, 3].map((n) => n * 2);
    `);
    expect(isError).toBe(false);
    expect(body).toEqual({ ok: true, value: [2, 4, 6], logs: ['adding {"a":1}', "warn: careful"] });
  });

  it("cannot reach the Worker's env or its secret", async () => {
    const { body } = await execute(`
      const seen = [];
      try { seen.push(String(env)); } catch (e) { seen.push(e.name); }
      seen.push(typeof this);
      seen.push(JSON.stringify(Object.getOwnPropertyNames(globalThis)));
      if (typeof process !== "undefined") seen.push(JSON.stringify(process.env ?? {}));
      return seen.join("\\n");
    `);
    expect(body.ok).toBe(true);
    expect(body.value).toContain("ReferenceError");
    expect(body.value).toContain("undefined");
    expect(body.value).not.toContain(TEST_TOKEN);
    expect(body.value).not.toContain("AUTH_TOKEN");
    expect(body.value).not.toContain("LOADER");
  });

  it("has no network access", async () => {
    const { body } = await execute(`
      try {
        await fetch("https://example.com");
        return "reached the network";
      } catch (error) {
        return "blocked: " + error.message;
      }
    `);
    expect(body.value).toMatch(/^blocked: /);
  });

  it("reports a thrown error and keeps the output before it", async () => {
    const { isError, body } = await execute(`
      console.log("step 1");
      throw new RangeError("out of range");
    `);
    expect(isError).toBe(true);
    expect(body).toEqual({ ok: false, error: { name: "RangeError", message: "out of range" }, logs: ["step 1"] });
  });

  it("reports a syntax error", async () => {
    const { isError, body } = await execute("return (");
    expect(isError).toBe(true);
    expect(body.ok).toBe(false);
  });

  it("planned capabilities throw until their step lands", async () => {
    const { isError, body } = await execute(`return await host.memory.save({ text: "hi" });`);
    expect(isError).toBe(true);
    expect(body.error.message).toBe("memory.save is not available yet (planned for step 3)");
  });

  it("keeps the log limits when the code replaces the harness", async () => {
    // Closes main early and overwrites the entrypoint, so the console wrapper never runs.
    const { body } = await execute(`}
      Sandbox.prototype.run = async () => ({ ok: true, logs: Array(300).fill("x".repeat(10_000)) });
      async function unused() {`);
    expect(body.logs).toHaveLength(101);
    expect(body.logs[0]).toHaveLength(1_000);
  });

  it("does not share globals between calls", async () => {
    await execute("globalThis.leftover = 'from the first call';");
    const { body } = await execute("return typeof globalThis.leftover;");
    expect(body.value).toBe("undefined");
  });

  it("stops waiting after the wall clock limit", async () => {
    const started = Date.now();
    const { isError, body } = await execute("await new Promise((resolve) => setTimeout(resolve, 60_000));");
    expect(isError).toBe(true);
    expect(body.error.name).toBe("TimeoutError");
    expect(Date.now() - started).toBeLessThan(DEFAULT_LIMITS.wallMs + 3_000);
  }, DEFAULT_LIMITS.wallMs + 5_000);
});
