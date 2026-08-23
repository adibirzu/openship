/**
 * Readiness probe internals for `GET /api/health/ready`.
 *
 * Distinct from the two health surfaces that already exist:
 *
 *   - `GET /api/health` (health.routes.ts) is LIVENESS: a constant response
 *     proving the process is serving requests. It stays that way on purpose —
 *     a liveness probe that fails on a dependency outage makes an orchestrator
 *     RESTART a perfectly healthy process, turning a database blip into a
 *     crash loop. Both compose files wire that URL into their container
 *     healthcheck.
 *   - `GET /api/system/health` (modules/system/system-health.controller.ts) is
 *     the deep rollup for `openship doctor`: it really probes the DB, but it's
 *     internal-token-gated and reports project/service counts, so a load
 *     balancer can't use it.
 *
 * Readiness is the missing middle: unauthenticated like liveness, dependency-
 * aware like the deep rollup, and safe to expose publicly. It answers "should
 * this instance receive traffic right now?" — which is what an LB pool, a
 * Kubernetes readinessProbe, or a blue/green cutover actually needs.
 *
 * Two deliberate design points:
 *
 * 1. NOT rate-limited. The limiter is per-IP and an LB probes from one IP every
 *    few seconds; a 429 would read as "unhealthy" and pull a working instance
 *    out of rotation. Worse, when REDIS_REQUIRED the rate-limit store is Redis-
 *    backed — so the very outage this endpoint reports could stop it answering.
 *    Public DB load is bounded by the cache below instead.
 * 2. Results are cached for CACHE_TTL_MS and concurrent callers share one
 *    in-flight probe, so an unauthenticated public route can't be turned into a
 *    database-load amplifier no matter how fast it's hit.
 */

import { db, sql } from "@repo/db";
import { REDIS_REQUIRED } from "../../config/env";
import { isRedisReachable } from "../../lib/redis";

/** "not_required" = Redis is optional in this environment contract (the job
 *  runner, cache store and rate limiter all fall back to in-memory), so its
 *  reachability does not gate readiness. */
export type DependencyState = "up" | "down" | "not_required";

export interface ReadinessReport {
  ready: boolean;
  checks: {
    database: { status: DependencyState; latencyMs?: number };
    redis: { status: DependencyState };
  };
}

/** Long enough that a hammering LB pool costs at most one round-trip per
 *  second, short enough that a real outage is reflected within one probe
 *  interval. */
const CACHE_TTL_MS = 1_000;

/** A probe that hangs is a probe that never fails. Both dependency checks are
 *  hard-bounded so the endpoint always answers well inside an LB timeout. */
const PROBE_TIMEOUT_MS = 2_000;

/** Resolve `fallback` if `promise` hasn't settled in `ms`. The pending promise
 *  is already rejection-handled by its caller, so a late failure can't surface
 *  as an unhandled rejection. */
async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Same trivial round-trip the deep-health rollup uses — it proves the embedded
 * PGlite / remote Postgres actually answers, not merely that a pool object
 * exists.
 *
 * The error is swallowed on purpose: this response is PUBLIC. Driver messages
 * carry connection strings, credentials, internal hostnames and IPs
 * ("connect ECONNREFUSED 10.x.x.x:5432"), and none of that may reach an
 * unauthenticated caller. Operators get the detail from `openship doctor`
 * (`GET /api/system/health`, internal-token-gated) and from server logs.
 */
async function probeDatabase(): Promise<{ status: DependencyState; latencyMs?: number }> {
  const started = performance.now();
  const ok = await withTimeout(
    db.execute(sql`select 1`).then(
      () => true,
      () => false,
    ),
    PROBE_TIMEOUT_MS,
    false,
  );
  return ok ? { status: "up", latencyMs: Math.round(performance.now() - started) } : { status: "down" };
}

/**
 * Redis gates readiness only when the environment contract requires it —
 * REDIS_REQUIRED (CLOUD_MODE, or an explicit OPENSHIP_REQUIRE_REDIS). In that
 * mode the job runner, cache store and rate-limit store force their Redis
 * backends with NO in-memory fallback, so an unreachable Redis means the
 * instance cannot serve correctly. On a self-hosted single-box install Redis is
 * optional and every one of those subsystems degrades to in-memory, so its
 * absence must not pull the instance out of rotation.
 */
async function probeRedis(): Promise<{ status: DependencyState }> {
  if (!REDIS_REQUIRED) return { status: "not_required" };
  const ok = await withTimeout(
    isRedisReachable(PROBE_TIMEOUT_MS).catch(() => false),
    PROBE_TIMEOUT_MS,
    false,
  );
  return { status: ok ? "up" : "down" };
}

async function probeAll(): Promise<ReadinessReport> {
  const [database, redis] = await Promise.all([probeDatabase(), probeRedis()]);
  return {
    ready: database.status === "up" && redis.status !== "down",
    checks: { database, redis },
  };
}

let cached: { at: number; report: ReadinessReport } | null = null;
let inFlight: Promise<ReadinessReport> | null = null;

/** Probe every required dependency, reusing a fresh cached answer and
 *  collapsing concurrent callers onto a single in-flight probe. */
export async function checkReadiness(): Promise<ReadinessReport> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.report;
  if (inFlight) return inFlight;

  inFlight = probeAll()
    .then((report) => {
      cached = { at: Date.now(), report };
      return report;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

/** Test seam — drops the memoised probe result (mirrors clearAuthModeCache). */
export function clearReadinessCache(): void {
  cached = null;
  inFlight = null;
}
