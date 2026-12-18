import { describe, expect, it } from "vitest";
import {
  ALLOWED_HOSTS_ENV,
  capturableUrl,
  hostAllowed,
  mergeExtraHosts,
} from "../src/hosts.js";

describe("host allowlist", () => {
  it("allows openrouter.ai and its subdomains", () => {
    expect(hostAllowed("openrouter.ai", [])).toBe(true);
    expect(hostAllowed("api.openrouter.ai", [])).toBe(true);
    expect(hostAllowed("evilopenrouter.ai", [])).toBe(false);
    expect(hostAllowed("openrouter.ai.example", [])).toBe(false);
  });

  it("allows configured hosts, ports, and URLs", () => {
    const extras = ["127.0.0.1", "localhost:8787", "http://[::1]:9/v1"];
    expect(hostAllowed("127.0.0.1", extras)).toBe(true);
    expect(hostAllowed("localhost", extras)).toBe(true);
    expect(hostAllowed("::1", extras)).toBe(true);
    expect(hostAllowed("example.com", extras)).toBe(false);
  });

  it("matches subdomains of an extra host", () => {
    expect(hostAllowed("api.example.test", ["example.test"])).toBe(true);
    expect(hostAllowed("example.test.evil", ["example.test"])).toBe(false);
  });

  it("merges allowedHosts, extraHosts, and the environment variable", () => {
    expect(
      mergeExtraHosts(["127.0.0.1"], ["localhost"], "10.0.0.1, example.test"),
    ).toEqual(["127.0.0.1", "localhost", "10.0.0.1", "example.test"]);
    expect(ALLOWED_HOSTS_ENV).toBe("DSH_OPENROUTER_COST_ALLOWED_HOSTS");
  });

  it("accepts completion URLs only on allowed hosts", () => {
    expect(
      capturableUrl("https://api.openrouter.ai/api/v1/chat/completions", [])
        ?.hostname,
    ).toBe("api.openrouter.ai");
    expect(
      capturableUrl("http://127.0.0.1:9/api/v1/chat/completions", ["127.0.0.1"])
        ?.hostname,
    ).toBe("127.0.0.1");
    expect(
      capturableUrl("https://api.openrouter.ai/api/v1/models", []),
    ).toBeUndefined();
    expect(
      capturableUrl("https://example.com/api/v1/chat/completions", []),
    ).toBeUndefined();
  });
});
