import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A load balancer in front of a self-hosted instance probes `GET /api/health`
// (docker-compose.yml + docker/docker-compose.yml wire exactly that URL into
// their container healthchecks). That handler returns a constant `{status:"ok"}`
// — it touches neither Postgres nor Redis — so an instance whose database is
// unreachable keeps reporting healthy and keeps receiving traffic, and every
// real request behind the probe 500s.
//
// The fix is NOT to make /api/health honest: it is the liveness contract, and a
// liveness probe that fails on a dependency outage makes an orchestrator restart
// a perfectly healthy process. Instead `/api/health/ready` is the readiness
// contract, and these tests pin the divergence: during a dependency outage
// liveness stays 200 while readiness goes 503.

let dbDown = false;
let redisReachable = true;
let redisRequired = false;

vi.mock("@repo/db", () => ({
  db: {
    execute: async () => {
      if (dbDown) {
        // Deliberately credential-and-topology-bearing: the readiness payload is
        // public, so it must never echo any of this back.
        throw new Error(
          'connect ECONNREFUSED 10.20.30.40:5432 (postgres://openship:hunter2@db.internal:5432/openship)',
        );
      }
      return [];
    },
  },
  sql: (strings: TemplateStringsArray) => strings.join(""),
}));

vi.mock("../../src/lib/redis", () => ({
  isRedisReachable: async () => redisReachable,
}));

vi.mock("../../src/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config/env")>();
  return {
    ...actual,
    get REDIS_REQUIRED() {
      return redisRequired;
    },
  };
});

async function request(path: string) {
  const { Hono } = await import("hono");
  const { healthRoutes } = await import("../../src/modules/health/health.routes");
  const app = new Hono();
  app.route("/api/health", healthRoutes);
  const res = await app.request(`/api/health${path}`);
  const raw = await res.text();
  return { res, raw, body: JSON.parse(raw) as Record<string, any> };
}

beforeEach(async () => {
  dbDown = false;
  redisReachable = true;
  redisRequired = false;
  // The probe result is cached for a beat so an unauthenticated public route
  // can't be turned into a database-load amplifier. Clear it between cases.
  const { clearReadinessCache } = await import("../../src/modules/health/readiness");
  clearReadinessCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/health/ready", () => {
  it("returns 200 when the required dependencies answer", async () => {
    const { res, body } = await request("/ready");
    expect(res.status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.checks.database.status).toBe("up");
  });

  it("returns 503 when Postgres is unreachable", async () => {
    dbDown = true;
    const { res, body } = await request("/ready");
    expect(res.status).toBe(503);
    expect(body.status).toBe("not_ready");
    expect(body.checks.database.status).toBe("down");
  });

  it("diverges from the liveness probe during a database outage", async () => {
    dbDown = true;
    // This is the whole point of the change: the two endpoints must disagree.
    const live = await request("");
    const ready = await request("/ready");
    expect(live.res.status).toBe(200);
    expect(live.body.status).toBe("ok");
    expect(ready.res.status).toBe(503);
  });

  it("skips Redis when the environment does not require it", async () => {
    redisRequired = false;
    redisReachable = false; // unreachable, but optional → still ready
    const { res, body } = await request("/ready");
    expect(res.status).toBe(200);
    expect(body.checks.redis.status).toBe("not_required");
  });

  it("returns 503 when Redis is required and unreachable", async () => {
    // REDIS_REQUIRED (CLOUD_MODE or OPENSHIP_REQUIRE_REDIS=true) makes the job
    // runner, cache store and rate-limit store force their Redis backends with
    // no in-memory fallback — so an unreachable Redis means the instance cannot
    // serve correctly, even though the process is alive.
    redisRequired = true;
    redisReachable = false;
    const { res, body } = await request("/ready");
    expect(res.status).toBe(503);
    expect(body.status).toBe("not_ready");
    expect(body.checks.database.status).toBe("up");
    expect(body.checks.redis.status).toBe("down");
  });

  it("reports Redis up when it is required and reachable", async () => {
    redisRequired = true;
    redisReachable = true;
    const { res, body } = await request("/ready");
    expect(res.status).toBe(200);
    expect(body.checks.redis.status).toBe("up");
  });

  it("never leaks credentials, connection strings, hosts or stack traces", async () => {
    dbDown = true;
    redisRequired = true;
    redisReachable = false;
    const { raw } = await request("/ready");
    for (const secret of [
      "hunter2",
      "postgres://",
      "db.internal",
      "10.20.30.40",
      "ECONNREFUSED",
      "5432",
      "at Object",
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it("leaves the liveness probe's existing contract untouched", async () => {
    const { res, body } = await request("");
    expect(res.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(typeof body.timestamp).toBe("string");
    expect(body).toHaveProperty("cloudMode");
  });
});
