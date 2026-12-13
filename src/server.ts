import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { catalog } from "./catalog";
import { type SandboxLimits, runInSandbox } from "./sandbox";
import { searchCatalog } from "./search";

export const SERVER_INFO = { name: "mcp-agent-runtime", version: "0.1.0" } as const;

/**
 * Builds the MCP server. The public surface is exactly two tools:
 *
 * - `search` discovers capabilities in the catalog.
 * - `execute` runs model-written code in an isolate (see sandbox.ts).
 *
 * A new server is built per request: the Worker is stateless, and every piece
 * of state will live in storage keyed by user, never in this object.
 */
export interface ServerOptions {
  /** Worker Loader binding used to create one isolate per `execute` call. */
  loader: WorkerLoader;
  limits?: SandboxLimits;
}

export function createServer(options: ServerOptions): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "search",
    {
      title: "Search capabilities",
      description:
        "Search the capability catalog by keyword. Returns each match with its TypeScript signature, which is what code passed to `execute` will call as `host.<name>(...)`.",
      inputSchema: {
        query: z.string().min(1).describe("Keywords, e.g. 'memory' or 'schedule a job'"),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum results (default 5)"),
      },
    },
    async ({ query, limit }) => {
      const results = searchCatalog(catalog, query, limit ?? 5);
      return {
        content: [{ type: "text", text: JSON.stringify({ query, results }, null, 2) }],
      };
    },
  );

  server.registerTool(
    "execute",
    {
      title: "Execute code",
      description:
        "Run JavaScript in a sandboxed isolate. `code` is the body of an async function that receives `host`; use `return` to send a value back. console output is captured. The sandbox has no network and no access to server configuration. Capabilities found with `search` are called as `await host.<name>(...)`; ones marked planned throw until their step lands.",
      inputSchema: {
        code: z.string().min(1).describe("Body of an async function, e.g. `return 1 + 1`"),
      },
    },
    async ({ code }) => {
      const result = await runInSandbox(options.loader, code, catalog, options.limits);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        ...(result.ok ? {} : { isError: true }),
      };
    },
  );

  return server;
}
