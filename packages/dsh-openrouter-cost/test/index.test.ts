import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { apply, name } from "../src/index.js";

describe("dsh-openrouter-cost", () => {
  it("exports its plugin name", () => {
    expect(name).toBe("dsh-openrouter-cost");
  });

  it("exposes an apply function", () => {
    expect(typeof apply).toBe("function");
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
