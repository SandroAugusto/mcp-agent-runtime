# mcp-agent-runtime

A personal agent runtime exposed over [MCP](https://modelcontextprotocol.io), running on Cloudflare Workers.

The MCP surface is deliberately tiny: two tools. `search` discovers capabilities in a catalog, and `execute` runs model-written code against them inside a sandbox. Capabilities never show up in the tool list, so the surface stays at two tools no matter how many capabilities exist.

This is a study project. The design follows the public architecture docs of [Kody](https://github.com/kentcdodds/kody) by Kent C. Dodds; the code here is an independent implementation.

## Status

This project is finished. It stops after step 2, and steps 3 to 6 won't be built.

| Step | Scope | Status |
| --- | --- | --- |
| 1 | MCP server with `search` and `execute` (echo), bearer token auth | Done |
| 2 | Code Mode: `execute` runs code in a sandbox with no access to `env` | Done |
| 3 | Per-user memory with tested isolation | Dropped |
| 4 | Secrets via `{{secret:name}}` placeholders and a deny-by-default egress gateway | Dropped |
| 5 | Saved packages running on a schedule, with no LLM in the loop | Dropped |
| 6 | OAuth for remote hosts (optional) | Dropped |

### Why it stopped

I started this to learn how Kody is designed, mainly the two-tool surface and running model-written code in a sandbox. Steps 1 and 2 covered that, and they were the hard part.

The core of the design is one V8 isolate per `execute` call, through the Worker Loader. That needs the Workers Paid plan, and I wanted this to cost nothing. So I added a QuickJS backend that runs on the Free plan. It works and passes the same tests, but its boundary is weaker and its CPU limit is only an approximation.

The remaining steps didn't justify more time. Memory and scheduled packages are mostly storage and cron. The secrets gateway in step 4 is the one new idea left, and I had no real use for it. I also had no use for the server itself. The coding assistants I already work with have a full shell, memory and scheduled tasks, so `execute` would be a weaker version of what they give me.

## Running locally

```sh
npm install
cp .dev.vars.example .dev.vars   # then set AUTH_TOKEN to a long random string
npm run dev                      # http://localhost:8787/mcp, QuickJS sandbox
npm run dev -- --env isolate     # same, with the Worker Loader sandbox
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
- `test/quickjs.test.ts` adds what is specific to QuickJS: the CPU budget stops infinite loops (also after a capability call, and the code can't catch it), the memory limit stops runaway allocation, and there are no timers.
- `test/e2e.test.ts` calls `execute` through the MCP protocol with the Worker's real bindings, once per backend.
- The other tests cover the protocol, auth and search, using a fake Worker Loader.

The Worker Loader's CPU limit is not tested. Local `workerd` ignores `cpuMs`, and a synchronous infinite loop blocks the whole local runtime, so that case can only be checked on a deployed Worker.

## Design notes

- **Stateless Worker.** Each request builds a fresh MCP server and transport (no session id, JSON responses instead of SSE). State will live in storage keyed by user, never in memory.
- **Fail closed.** A missing `AUTH_TOKEN` on the server rejects every request instead of allowing all of them.
- **Constant-time token check.** Both tokens are hashed before comparing, so timing reveals neither the token length nor a matching prefix.
- **Swappable sandbox.** `execute` depends only on the `Sandbox` interface in `src/sandbox/types.ts`. A backend can replace another once it passes the contract tests. The interface pins down behavior, not how strong the boundary is, so each backend documents its own.
- **Capabilities as data.** Code in the sandbox reaches the host through one function: a capability name and JSON input in, JSON or an error out. Errors travel as data, so no exception crosses the boundary. Any backend can bridge that.
- **Limits applied twice.** Logs are capped at 100 lines of 1,000 characters and the return value at 100,000 characters. The guest applies these caps, and the host applies them again, since the code can replace the guest side.
- **No Node compatibility flag.** The Worker only uses Web Standard APIs (`Request`, `Response`, `crypto.subtle`).

### Backends

`SANDBOX` in `wrangler.jsonc` picks the backend. If it asks for `worker-loader` and the binding is missing, requests fail instead of falling back to a different boundary.

| Backend | Boundary | CPU limit | Runs on |
| --- | --- | --- | --- |
| `QuickJsSandbox` (default) | The QuickJS interpreter, compiled to WASM, inside the Worker's own isolate. A new runtime per call, 32 MB memory limit, no `fetch`, no timers | A budget of interpreter interrupts, not a clock (see below) | Local `workerd` and the Workers Free plan |
| `WorkerLoaderSandbox` (`--env isolate`) | A new V8 isolate per call, with an empty `env` and `globalOutbound: null` | 50 ms, enforced by the platform (not locally) | Local `workerd`; deploying needs the Workers Paid plan |

The wall clock limit is 5 s for every backend: after that the host stops waiting and returns a `TimeoutError`.

QuickJS shares the isolate with the Worker, so a bug that escapes the interpreter reaches everything the Worker can reach. The Worker Loader's boundary is stronger; QuickJS is the one that costs nothing to run.

`Date.now()` doesn't advance while a Worker runs code, so QuickJS can't be stopped by a clock. Its CPU limit counts calls to the interrupt handler, and how often those happen depends on the workload. Measured on Node with the same WASM build: 2.31 calls/ms in a tight loop, 0.38 for string concatenation, 0.06 for object creation plus `JSON.stringify`. The budget uses the fastest rate, so a tight loop stops near 50 ms while allocation-heavy code can run much longer. It stops runaway code; it is not a CPU time guarantee.

## Deploying

```sh
npx wrangler secret put AUTH_TOKEN
npm run deploy                   # default environment: QuickJS, Workers Free plan
```

The Free plan allows 10 ms of CPU per request. On Node, creating the QuickJS WASM instance took about 10 ms and a warm run of a small snippet about 1 ms (p50). The instance is reused while the Worker isolate stays warm, so the first request after a cold start is the one at risk of hitting the limit. This has not been measured on a deployed Worker yet.
