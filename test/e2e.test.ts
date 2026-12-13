/**
 * `execute` through the MCP protocol, with the Worker's real bindings:
 * AUTH_TOKEN from the test config and LOADER from wrangler.jsonc.
 *
 * Not covered: the CPU limit. Local workerd does not enforce `cpuMs`, and a
 * synchronous infinite loop blocks the whole local runtime, so that case can
 * only be checked on a deployed Worker.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { env } from "cloudflare:workers";
import type { Env } from "../src/index";
import { BASE_URL, TEST_TOKEN, callWorker, connectClient } from "./helpers";

const listToolsBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const mcpHeaders = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  Authorization: `Bearer ${TEST_TOKEN}`,
};

const realEnv = env as unknown as Env;
const backends = [
  { SANDBOX: "quickjs" as const },
  { SANDBOX: "worker-loader" as const },
];

let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  client = undefined;
});

async function execute(code: string, backend: Partial<Env>) {
  client = await connectClient(TEST_TOKEN, { ...realEnv, ...backend });
  const result = await client.callTool({ name: "execute", arguments: { code } });
  const content = result.content as Array<{ type: string; text: string }>;
  return { isError: result.isError === true, body: JSON.parse(content[0]!.text) };
}

describe("backend selection", () => {
  it("fails closed when worker-loader is selected without the binding", async () => {
    const request = callWorker(
      `${BASE_URL}/mcp`,
      { method: "POST", headers: mcpHeaders, body: listToolsBody },
      { AUTH_TOKEN: TEST_TOKEN, SANDBOX: "worker-loader" },
    );
    await expect(request).rejects.toThrow("LOADER binding is missing");
  });
});

describe.each(backends)("execute end to end with SANDBOX=$SANDBOX", (backend) => {
  it("runs the code and returns the result", async () => {
    const { isError, body } = await execute("console.log('hi'); return 1 + 1;", backend);
    expect(isError).toBe(false);
    expect(body).toEqual({ ok: true, value: 2, logs: ["hi"] });
  });

  it("cannot reach the Worker's secret", async () => {
    const { body } = await execute(`
      const seen = [Object.getOwnPropertyNames(globalThis).join(",")];
      if (typeof process !== "undefined") seen.push(JSON.stringify(process.env ?? {}));
      return seen.join("\\n");
    `, backend);
    expect(body.ok).toBe(true);
    expect(body.value).not.toContain(TEST_TOKEN);
  });

  it("marks failures as tool errors", async () => {
    const { isError, body } = await execute("throw new Error('nope');", backend);
    expect(isError).toBe(true);
    expect(body.error).toEqual({ name: "Error", message: "nope" });
  });

  it("catalog capabilities that are still planned throw with their step", async () => {
    const { isError, body } = await execute(`return await host.memory.save({ text: "hi" });`, backend);
    expect(isError).toBe(true);
    expect(body.error.message).toBe("memory.save is not available yet (planned for step 3)");
  });
});
