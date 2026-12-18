import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { apply, Config, name } from "../src/index.js";

describe("dsh-openrouter-cost", () => {
  it("exports its plugin name", () => {
    expect(name).toBe("dsh-openrouter-cost");
  });

  it("exposes an apply function and a schemastery config", () => {
    expect(typeof apply).toBe("function");
    expect(typeof Config).toBe("function");
    const config = Config({}) as {
      allowedHosts: string[];
      extraHosts: string[];
      captureTtlMs: number;
      maxCaptures: number;
      awaitTimeoutMs: number;
    };
    expect(config.allowedHosts).toEqual([]);
    expect(config.extraHosts).toEqual([]);
    expect(config.captureTtlMs).toBe(5 * 60 * 1000);
    expect(config.maxCaptures).toBe(256);
    expect(config.awaitTimeoutMs).toBe(2000);
    expect(() => Config({ captureTtlMs: -1 })).toThrow();
  });

  it("declares its bundle patch in package.json", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { dsh?: { bundle?: { patch?: string } } };
    expect(pkg.dsh?.bundle?.patch).toBe("./cordis.patch.yml");
    const patch = readFileSync(
      new URL("../cordis.patch.yml", import.meta.url),
      "utf8",
    );
    expect(patch).toContain("name: dsh-openrouter-cost");
  });
});
