import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isAuthorized, unauthorized } from "./auth";
import { QuickJsSandbox } from "./sandbox/quickjs";
import type { Sandbox } from "./sandbox/types";
import { WorkerLoaderSandbox } from "./sandbox/worker-loader";
import { createServer } from "./server";

export interface Env {
  /** Shared bearer token. Set with `wrangler secret put AUTH_TOKEN`, or in `.dev.vars` locally. */
  AUTH_TOKEN?: string;
  /** Which backend runs `execute`. Set per environment in wrangler.jsonc. */
  SANDBOX?: "quickjs" | "worker-loader";
  /** Worker Loader binding, only in the `isolate` environment. The sandbox gets nothing else from `env`. */
  LOADER?: WorkerLoader;
}

function selectSandbox(env: Env): Sandbox {
  if (env.SANDBOX === "worker-loader") {
    // Fail closed instead of silently running on a different boundary.
    if (!env.LOADER) throw new Error("SANDBOX is worker-loader but the LOADER binding is missing");
    return new WorkerLoaderSandbox(env.LOADER);
  }
  return new QuickJsSandbox();
}

const MCP_PATH = "/mcp";

async function handleMcp(request: Request, env: Env): Promise<Response> {
  // Stateless mode: no session id, JSON responses instead of SSE streams.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const server = createServer({ sandbox: selectSandbox(env) });
  await server.connect(transport);

  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("ok");
    }

    if (url.pathname !== MCP_PATH) {
      return new Response("not found", { status: 404 });
    }

    if (!(await isAuthorized(request, env.AUTH_TOKEN))) {
      return unauthorized();
    }

    return handleMcp(request, env);
  },
} satisfies ExportedHandler<Env>;
