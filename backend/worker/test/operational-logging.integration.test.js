import { afterEach, describe, expect, it, vi } from "vitest";
import { env, exports } from "cloudflare:workers";

describe("operational event redaction", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs scheduled cleanup using aggregate fields only", async () => {
    const lines = [];
    vi.spyOn(console, "log").mockImplementation(value => lines.push(String(value)));

    await exports.default.scheduled({ scheduledTime: Date.now() }, env, {});

    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).toMatchObject({
      event: "scheduled_oauth_cleanup",
      outcome: "success",
      count: expect.any(Number),
      batch_limit_reached: expect.any(Boolean),
      duration_ms: expect.any(Number)
    });
    expect(event.timestamp).toEqual(expect.any(String));
    expect(Object.keys(event).sort()).toEqual([
      "batch_limit_reached",
      "count",
      "duration_ms",
      "event",
      "outcome",
      "timestamp"
    ]);
    expect(lines[0]).not.toMatch(/token|cookie|authorization|spotify_user|transaction_id|ciphertext|nonce/i);
  });

  it("does not expose secret-like environment values in scheduled telemetry", async () => {
    const sentinel = "DO_NOT_LOG_SECRET_7f91a3";
    const lines = [];
    vi.spyOn(console, "log").mockImplementation(value => lines.push(String(value)));

    await exports.default.scheduled({ scheduledTime: Date.now() }, {
      DB: env.DB,
      TOKEN_ENCRYPTION_KEY: sentinel,
      SPOTIFY_CLIENT_SECRET: sentinel
    }, {});

    expect(lines.join("\n")).not.toContain(sentinel);
  });
});
