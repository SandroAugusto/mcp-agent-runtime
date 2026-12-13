import type { Capability } from "./catalog";
import type { HostApi, JsonValue } from "./sandbox/types";

/**
 * The capabilities code in the sandbox can call. For now every catalog entry
 * is planned, so each call fails with the step where it lands. From step 3 on,
 * available capabilities get handlers here, scoped to the caller.
 */
export function createCatalogHost(catalog: readonly Capability[]): HostApi {
  const byName = new Map(catalog.map((capability) => [capability.name, capability]));

  return {
    capabilities: catalog.map((capability) => capability.name),
    async call(name: string, _input: JsonValue): Promise<JsonValue> {
      const capability = byName.get(name);
      if (!capability) throw new Error(`Unknown capability: ${name}`);
      throw new Error(`${name} is not available yet (planned for step ${capability.step})`);
    },
  };
}
