# mcp-agent-runtime

A personal agent runtime exposed over [MCP](https://modelcontextprotocol.io), running on Cloudflare Workers.

The MCP surface is deliberately tiny: two tools. `search` discovers capabilities in a catalog, and `execute` runs model-written code against them inside a sandbox. Capabilities never show up in the tool list, so the surface stays at two tools no matter how many capabilities exist.

This is a study project. The design follows the public architecture docs of [Kody](https://github.com/kentcdodds/kody) by Kent C. Dodds; the code here is an independent implementation.

## Status

| Step | Scope | Status |
| --- | --- | --- |
| 1 | MCP server with `search` and `execute` (echo), bearer token auth | Done |
| 2 | Code Mode: `execute` runs code in an isolate with no access to `env` | Done |
| 3 | Per-user memory with tested isolation | Planned |
| 4 | Secrets via `{{secret:name}}` placeholders and a deny-by-default egress gateway | Planned |
| 5 | Saved packages running on a schedule, with no LLM in the loop | Planned |
| 6 | OAuth for remote hosts (optional) | Planned |

## Running locally

```sh
npm install
cp .dev.vars.example .dev.vars   # then set AUTH_TOKEN to a long random string
npm run dev                      # http://localhost:8787/mcp
```

### Connecting a client

MCP Inspector:

```sh
npx @modelcontextprotocol/inspector
```

Choose the Streamable HTTP transport, use `http://localhost:8787/mcp` as the URL, and add an `Authorization: Bearer <AUTH_TOKEN>` header.

Claude Code:

```sh
claude mcp add --transport http agent-runtime http://localhost:8787/mcp \
  --header "Authorization: Bearer <AUTH_TOKEN>"
```

## Testing

```sh
npm run check   # type check + tests
```

All tests run inside `workerd` through `@cloudflare/vitest-plugin`, with the bindings from `wrangler.jsonc`. No Cloudflare account is needed.

- `test/sandbox-contract.ts` is the behavior every sandbox backend must have: return value and logs, errors, no network, no server configuration, capability calls with JSON only, a frozen `host`, output caps, no globals carried over between runs, and the wall clock limit. Each backend's test file runs it against real code execution.
- `test/worker-loader.test.ts` adds what is specific to the Worker Loader backend: the load options, and that the output caps hold even when the code replaces the guest entrypoint.
- `test/e2e.test.ts` calls `execute` through the MCP protocol with the Worker's real bindings.
- The other tests cover the protocol, auth and search, using a fake Worker Loader.

The CPU limit is not tested. Local `workerd` ignores `cpuMs`, and a synchronous infinite loop blocks the whole local runtime, so that case can only be checked on a deployed Worker.

## Design notes

- **Stateless Worker.** Each request builds a fresh MCP server and transport (no session id, JSON responses instead of SSE). State will live in storage keyed by user, never in memory.
- **Fail closed.** A missing `AUTH_TOKEN` on the server rejects every request instead of allowing all of them.
- **Constant-time token check.** Both tokens are hashed before comparing, so timing reveals neither the token length nor a matching prefix.
- **Swappable sandbox.** `execute` depends only on the `Sandbox` interface in `src/sandbox/types.ts`. A backend can replace another once it passes the contract tests. The interface pins down behavior, not how strong the boundary is, so each backend documents its own.
- **Capabilities as data.** Code in the sandbox reaches the host through one function: a capability name and JSON input in, JSON or an error out. Errors travel as data, so no exception crosses the boundary. Any backend can bridge that.
- **Limits applied twice.** Logs are capped at 100 lines of 1,000 characters and the return value at 100,000 characters. The guest applies these caps, and the host applies them again, since the code can replace the guest side.
- **No Node compatibility flag.** The Worker only uses Web Standard APIs (`Request`, `Response`, `crypto.subtle`).

### Backends

| Backend | Boundary | CPU limit | Runs on |
| --- | --- | --- | --- |
| `WorkerLoaderSandbox` | A new V8 isolate per call, with an empty `env` and `globalOutbound: null` | 50 ms, enforced by the platform (not locally) | Local `workerd`; deploying needs the Workers Paid plan |

The wall clock limit is 5 s for every backend: after that the host stops waiting and returns a `TimeoutError`.

## Deploying

The only backend so far needs the Workers Paid plan, so this project currently runs locally only (`npm run dev`).
