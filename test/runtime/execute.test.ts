/**
 * `execute` against real isolates: the Worker runs in workerd through
 * wrangler, with the Worker Loader binding from wrangler.jsonc.
 *
 * Not covered here: the CPU limit. Local workerd does not enforce `cpuMs`, and
 * a synchronous infinite loop blocks the whole local runtime, so that case can
 * only be checked on a deployed Worker.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { unstable_startWorker } from "wrangler";
import { DEFAULT_LIMITS } from "../../src/sandbox";

const TOKEN = "runtime-test-token-not-a-real-secret";

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let client: Client | undefined;

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: "wrangler.jsonc",
    bindings: { AUTH_TOKEN: { type: "plain_text", value: TOKEN } },
    dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "none" },
  });
  await worker.ready;
});

afterAll(async () => {
  await worker?.dispose();
});

afterEach(async () => {
  await client?.close();
  client = undefined;
});

async function execute(code: string) {
  const url = new URL("/mcp", await worker.url);
  client = new Client({ name: "runtime-test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }),
  );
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
    expect(body.value).not.toContain(TOKEN);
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
  });
});
