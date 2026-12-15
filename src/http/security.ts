import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Config } from "../config";
import { ApiError, forbidden } from "../errors";

/** Fixed-window limiter. Process-local: fine for one instance, per-instance if scaled out. */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private lastSweep = 0;

  constructor(private readonly now: () => number = Date.now) {}

  hit(key: string, limit: number, windowMs = 60_000): { allowed: boolean; retryAfter: number } {
    const now = this.now();
    this.sweep(now);
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfter: 0 };
    }
    current.count += 1;
    if (current.count > limit) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
    }
    return { allowed: true, retryAfter: 0 };
  }

  private sweep(now: number) {
    if (now - this.lastSweep < 30_000) return;
    this.lastSweep = now;
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
  }
}

export function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
    const real = c.req.header("x-real-ip")?.trim();
    if (real) return real;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

export function rateLimit(
  limiter: RateLimiter,
  config: Config,
  bucket: string,
  limit: number,
  message: string,
): MiddlewareHandler {
  return async (c, next) => {
    const result = limiter.hit(`${bucket}:${clientIp(c, config.TRUST_PROXY)}`, limit);
    if (!result.allowed) {
      throw new ApiError(429, message, { retryAfter: result.retryAfter });
    }
    await next();
  };
}

function hostOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

function isLocalOrigin(origin: string): boolean {
  const host = hostOf(origin);
  return host !== null && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
}

export function isTrustedOrigin(c: Context, config: Config, origin: string): boolean {
  const normalized = origin.replace(/\/$/, "");
  if (config.ALLOWED_ORIGINS.includes(normalized)) return true;
  if (config.NODE_ENV !== "production" && isLocalOrigin(normalized)) return true;
  const originHost = hostOf(normalized);
  if (originHost === null) return false;
  const forwardedHost = c.req.header("x-forwarded-host")?.split(",")[0]?.trim().toLowerCase();
  const requestHost = c.req.header("host")?.toLowerCase();
  return originHost === forwardedHost || originHost === requestHost;
}

/**
 * Rejects cross-site browser requests. With `requireOrigin` the request must
 * carry a trusted Origin (or a same-origin Fetch Metadata header), which is
 * what protects cookie-authenticated, state-changing endpoints from CSRF.
 */
export function originGuard(config: Config, message: string, requireOrigin: boolean): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header("origin");
    if (origin) {
      if (!isTrustedOrigin(c, config, origin)) throw forbidden(message);
    } else {
      const site = c.req.header("sec-fetch-site");
      const crossSite = site === "cross-site" || site === "same-site";
      if (crossSite) throw forbidden(message);
      if (requireOrigin && site !== "same-origin" && site !== "none") throw forbidden(message);
    }
    await next();
  };
}
