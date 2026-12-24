import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/services/rateLimit";

describe("RateLimiter", () => {
  it("allows up to the limit per minute, then blocks", () => {
    let now = 1_700_000_000_000;
    const limiter = new RateLimiter(3, () => now);
    expect(limiter.allow("ws-1")).toBe(true);
    expect(limiter.allow("ws-1")).toBe(true);
    expect(limiter.allow("ws-1")).toBe(true);
    expect(limiter.allow("ws-1")).toBe(false);
  });

  it("tracks workspaces independently", () => {
    const limiter = new RateLimiter(1, () => 1_700_000_000_000);
    expect(limiter.allow("ws-1")).toBe(true);
    expect(limiter.allow("ws-1")).toBe(false);
    expect(limiter.allow("ws-2")).toBe(true);
  });

  it("resets in the next minute window", () => {
    let now = 1_700_000_000_000;
    const limiter = new RateLimiter(1, () => now);
    expect(limiter.allow("ws-1")).toBe(true);
    expect(limiter.allow("ws-1")).toBe(false);
    now += 61_000;
    expect(limiter.allow("ws-1")).toBe(true);
  });
});
