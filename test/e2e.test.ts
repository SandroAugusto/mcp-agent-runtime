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
import { TEST_TOKEN, connectClient } from "./helpers";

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

describe("execute end to end", () => {
  it("runs the code and returns the result", async () => {
    const { isError, body } = await execute("console.log('hi'); return 1 + 1;");
    expect(isError).toBe(false);
    expect(body).toEqual({ ok: true, value: 2, logs: ["hi"] });
  });

  it("cannot reach the Worker's secret", async () => {
    const { body } = await execute(`
      const seen = [Object.getOwnPropertyNames(globalThis).join(",")];
      if (typeof process !== "undefined") seen.push(JSON.stringify(process.env ?? {}));
      return seen.join("\\n");
    `);
    expect(body.ok).toBe(true);
    expect(body.value).not.toContain(TEST_TOKEN);
  });

  it("marks failures as tool errors", async () => {
    const { isError, body } = await execute("throw new Error('nope');");
    expect(isError).toBe(true);
    expect(body.error).toEqual({ name: "Error", message: "nope" });
  });

  it("catalog capabilities that are still planned throw with their step", async () => {
    const { isError, body } = await execute(`return await host.memory.save({ text: "hi" });`);
    expect(isError).toBe(true);
    expect(body.error.message).toBe("memory.save is not available yet (planned for step 3)");
  });
});
