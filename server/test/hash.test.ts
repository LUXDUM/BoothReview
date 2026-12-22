import { describe, expect, it } from "vitest";
import { randomToken, sha256Hex } from "../src/lib/hash.js";

describe("sha256Hex / randomToken", () => {
  it("produces a deterministic 64-char hex hash", () => {
    expect(sha256Hex("token-value")).toBe(sha256Hex("token-value"));
    expect(sha256Hex("token-value")).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex("token-value")).not.toBe(sha256Hex("other-value"));
  });

  it("randomToken is unique and url-safe", () => {
    const a = randomToken();
    const b = randomToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a.length).toBeGreaterThanOrEqual(40);
  });
});
