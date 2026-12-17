'use strict';

/**
 * Small in-memory rate limiters. They are fine for a single Node process (this app runs one
 * PM2 instance because call state lives in memory). Nginx adds a second layer in front.
 */

class FixedWindowLimiter {
  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    this.hits = new Map();
    this.sweeper = setInterval(() => this.sweep(), Math.max(windowMs, 30_000));
    this.sweeper.unref();
  }

  /** Records one hit for key. Returns { ok, retryAfterMs }. */
  hit(key) {
    const now = Date.now();
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.count += 1;
    return { ok: entry.count <= this.max, retryAfterMs: Math.max(0, entry.resetAt - now) };
  }

  /** True if the key is already over its limit, without recording a hit. */
  isBlocked(key) {
    const entry = this.hits.get(key);
    return !!entry && entry.resetAt > Date.now() && entry.count >= this.max;
  }

  reset(key) {
    this.hits.delete(key);
  }

  sweep() {
    const now = Date.now();
    for (const [key, entry] of this.hits) {
      if (entry.resetAt <= now) this.hits.delete(key);
    }
  }
}

/** Token bucket: allows bursts (for example a flurry of ICE candidates) but caps the average rate. */
class TokenBucket {
  constructor(capacity, refillPerSecond) {
    this.capacity = capacity;
    this.refillPerMs = refillPerSecond / 1000;
    this.tokens = capacity;
    this.last = Date.now();
  }

  take(n = 1) {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + (now - this.last) * this.refillPerMs);
    this.last = now;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

/** Express middleware factory. keyFn(req) returns the key, or null to skip. */
function httpRateLimit(limiter, keyFn, message = 'Too many requests, please try again later.') {
  return (req, res, next) => {
    const key = keyFn(req);
    if (key == null) return next();
    const { ok, retryAfterMs } = limiter.hit(key);
    if (ok) return next();
    res.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
    return res.status(429).json({ error: message });
  };
}

module.exports = { FixedWindowLimiter, TokenBucket, httpRateLimit };
