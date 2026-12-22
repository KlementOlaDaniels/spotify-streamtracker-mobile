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
  it("records OAuth start denial with a fixed route and no query data", async () => {
    const lines = [];
    vi.spyOn(console, "log").mockImplementation(value => lines.push(String(value)));
    const response = await exports.default.fetch(new Request(
      "https://worker.test/oauth/start?tracking=DO_NOT_LOG_QUERY",
      { headers: { Origin: "https://attacker.example" } }
    ), env);
    expect(response.status).toBe(403);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).toMatchObject({
      event: "oauth_start",
      route: "/oauth/start",
      outcome: "denied",
      status: 403,
      duration_ms: expect.any(Number)
    });
    expect(event.request_id).toEqual(expect.any(String));
    expect(lines.join("\n")).not.toMatch(/DO_NOT_LOG_QUERY|attacker\.example|state=|code=/i);
  });

  it("records unauthenticated Spotify proxy outcomes without resource or query identifiers", async () => {
    const lines = [];
    vi.spyOn(console, "log").mockImplementation(value => lines.push(String(value)));
    const response = await exports.default.fetch(new Request(
      "https://worker.test/spotify/playlists/privatePlaylist123/items?limit=100&secret=DO_NOT_LOG_QUERY",
      { headers: { Origin: "https://tracker.example.test" } }
    ), env);
    expect(response.status).toBe(401);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]);
    expect(event).toMatchObject({
      event: "spotify_proxy",
      route: "/spotify/*",
      outcome: "denied",
      status: 401,
      duration_ms: expect.any(Number)
    });
    expect(event.request_id).toEqual(expect.any(String));
    expect(lines.join("\n")).not.toMatch(/privatePlaylist123|DO_NOT_LOG_QUERY|limit=100/i);
  });


  it("captures the OAuth start failure stage without logging request secrets", async () => {
    const lines = [];
    vi.spyOn(console, "log").mockImplementation(value => lines.push(String(value)));
    const failingEnv = new Proxy(env, {
      get(target, property, receiver) {
        if (property === "DB") {
          return { prepare() { throw new Error("synthetic D1 insert failure"); } };
        }
        return Reflect.get(target, property, receiver);
      }
    });

    const response = await exports.default.fetch(new Request(
      "https://worker.test/oauth/start?state=DO_NOT_LOG_STATE",
      { headers: { Referer: "https://tracker.example.test/" } }
    ), failingEnv);

    expect(response.status).toBe(500);
    const events = lines.map(line => JSON.parse(line));
    const oauthFailure = events.find(event => event.event === "oauth_start_exception");
    expect(oauthFailure).toMatchObject({
      stage: "oauth_transaction_insert",
      error_name: "Error",
      error_message: "synthetic D1 insert failure"
    });
    const workerFailure = events.find(event => event.event === "worker_error");
    expect(workerFailure).toMatchObject({
      route: "/oauth/start",
      stage: "oauth_transaction_insert",
      status: 500,
      reason_code: "unhandled_worker_error"
    });
    expect(lines.join("\n")).not.toMatch(/DO_NOT_LOG_STATE|state=|code=|cookie=|token=/i);
  });

});
