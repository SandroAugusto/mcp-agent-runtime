import { describe, expect, it } from "vitest";
import { catalog } from "../src/catalog";
import { DEFAULT_LIMITS, SANDBOX_COMPATIBILITY_DATE, buildSandboxModule, runInSandbox } from "../src/sandbox";
import { FakeLoader } from "./fake-loader";

const answer = (raw: unknown) => new FakeLoader(async () => raw);

describe("runInSandbox (host side)", () => {
  it("loads the code with an empty env, no network and a CPU limit", async () => {
    const loader = answer({ ok: true, valueJson: "1", logs: [] });
    await runInSandbox(loader.asBinding(), "return 1", catalog);

    expect(loader.loaded).toHaveLength(1);
    const code = loader.loaded[0]!;
    expect(code.env).toEqual({});
    expect(code.globalOutbound).toBeNull();
    expect(code.limits).toEqual({ cpuMs: DEFAULT_LIMITS.cpuMs });
    expect(code.compatibilityDate).toBe(SANDBOX_COMPATIBILITY_DATE);
    expect(Object.keys(code.modules)).toEqual([code.mainModule]);
  });

  it("loads a new isolate on every call", async () => {
    const loader = answer({ ok: true, valueJson: "1", logs: [] });
    await runInSandbox(loader.asBinding(), "return 1", catalog);
    await runInSandbox(loader.asBinding(), "return 1", catalog);
    expect(loader.loaded).toHaveLength(2);
  });

  it("parses the returned value and keeps the logs", async () => {
    const loader = answer({ ok: true, valueJson: '{"a":[1,2]}', logs: ["one", "two"] });
    const result = await runInSandbox(loader.asBinding(), "return { a: [1, 2] }", catalog);
    expect(result).toEqual({ ok: true, value: { a: [1, 2] }, logs: ["one", "two"] });
  });

  it("returns undefined when the code returns nothing", async () => {
    const loader = answer({ ok: true, logs: [] });
    const result = await runInSandbox(loader.asBinding(), "console.log(1)", catalog);
    expect(result).toEqual({ ok: true, value: undefined, logs: [] });
  });

  it("truncates a value longer than the limit", async () => {
    const loader = answer({ ok: true, valueJson: JSON.stringify("x".repeat(50)), logs: [] });
    const result = await runInSandbox(loader.asBinding(), "...", catalog, { ...DEFAULT_LIMITS, maxValueChars: 10 });
    expect(result).toMatchObject({ ok: true, truncated: true });
    expect((result as { value: string }).value).toHaveLength(10);
  });

  it("passes through errors thrown by the code", async () => {
    const loader = answer({ ok: false, error: { name: "TypeError", message: "boom" }, logs: ["before"] });
    const result = await runInSandbox(loader.asBinding(), "throw new TypeError('boom')", catalog);
    expect(result).toEqual({ ok: false, error: { name: "TypeError", message: "boom" }, logs: ["before"] });
  });

  it("caps logs and error text even when the isolate ignores its own limits", async () => {
    const loader = answer({
      ok: false,
      error: { name: "E", message: "m".repeat(10_000) },
      logs: [...Array(500).keys()].map(() => "x".repeat(5_000)),
    });
    const result = await runInSandbox(loader.asBinding(), "...", catalog);
    expect(result.ok).toBe(false);
    expect(result.logs).toHaveLength(101);
    expect(result.logs[0]).toHaveLength(1_000);
    expect(result.logs[100]).toBe("(400 more lines dropped)");
    expect((result as { error: { message: string } }).error.message).toHaveLength(2_000);
  });

  it("rejects a value that is not JSON", async () => {
    const loader = answer({ ok: true, valueJson: "{not json", logs: [] });
    const result = await runInSandbox(loader.asBinding(), "...", catalog);
    expect(result).toMatchObject({ ok: false, error: { name: "SandboxError" } });
  });

  it("reports a failure to load or run the isolate as an error", async () => {
    const loader = new FakeLoader(async () => {
      throw new SyntaxError("Unexpected token");
    });
    const result = await runInSandbox(loader.asBinding(), "return (", catalog);
    expect(result).toEqual({ ok: false, error: { name: "SyntaxError", message: "Unexpected token" }, logs: [] });
  });

  it("gives up after the wall clock limit", async () => {
    const loader = new FakeLoader(() => new Promise(() => {}));
    const result = await runInSandbox(loader.asBinding(), "await new Promise(() => {})", catalog, {
      ...DEFAULT_LIMITS,
      wallMs: 20,
    });
    expect(result).toEqual({
      ok: false,
      error: { name: "TimeoutError", message: "Execution took longer than 20 ms" },
      logs: [],
    });
  });
});

describe("buildSandboxModule", () => {
  it("puts the code inside the async main function", () => {
    const source = buildSandboxModule("return 42;", catalog);
    expect(source).toContain("async function main(host) {\nreturn 42;\n}");
  });

  it("embeds capability names and steps, and nothing else from the catalog", () => {
    const source = buildSandboxModule("", catalog);
    for (const capability of catalog) {
      expect(source).toContain(`"name":"${capability.name}"`);
      expect(source).not.toContain(capability.description);
    }
  });
});
