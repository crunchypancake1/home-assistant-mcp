import { describe, it, expect } from "vitest";
import { isAuthorized } from "../src/auth";

const req = (authorization?: string) =>
  new Request("https://example.com/mcp", { headers: authorization ? { Authorization: authorization } : {} });

describe("isAuthorized", () => {
  it("rejects a missing header", async () => {
    expect(await isAuthorized(req(), "secret")).toBe(false);
  });

  it("rejects a wrong token or scheme", async () => {
    expect(await isAuthorized(req("Bearer nope"), "secret")).toBe(false);
    expect(await isAuthorized(req("Basic secret"), "secret")).toBe(false);
    expect(await isAuthorized(req("Bearer secret-and-more"), "secret")).toBe(false);
  });

  it("accepts the right token", async () => {
    expect(await isAuthorized(req("Bearer secret"), "secret")).toBe(true);
    expect(await isAuthorized(req("bearer secret"), "secret")).toBe(true);
  });

  it("rejects everything when no token is configured", async () => {
    expect(await isAuthorized(req("Bearer "), "")).toBe(false);
    expect(await isAuthorized(req("Bearer x"), "")).toBe(false);
  });
});
