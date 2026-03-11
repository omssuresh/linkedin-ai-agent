/**
 * ============================================================
 * FILE: src/middleware/rateLimiter.js
 * PURPOSE: Per-service API rate limiting to prevent quota exhaustion
 * ============================================================
 *
 * WHY THIS EXISTS:
 *   Every external API (Claude, LinkedIn, NewsAPI, Reddit) has rate limits.
 *   If we exceed them, we get HTTP 429 errors and may get banned.
 *   This module enforces conservative limits on our side BEFORE sending
 *   requests, so we stay well within each API's allowed quota.
 *
 * HOW IT WORKS (Token Bucket / Sliding Window):
 *   Each service gets a "bucket" with a fixed number of "points" (tokens).
 *   Each API call consumes 1 point. Points refill automatically over time.
 *
 *   Example (LinkedIn limiter: 5 points per 60 seconds):
 *   - Call 1: bucket has 5 → consume 1 → bucket has 4 ✓
 *   - Call 2: bucket has 4 → consume 1 → bucket has 3 ✓
 *   - ... after 5 calls: bucket has 0
 *   - Call 6: bucket empty → WAIT until points refill → then proceed
 *
 * USAGE:
 *   import { checkRateLimit, withRateLimit } from '../middleware/rateLimiter.js';
 *
 *   // Option A: Manual check before an API call
 *   await checkRateLimit('linkedin');  // throws if rate-limited
 *   await axios.post('/linkedin/post', data);
 *
 *   // Option B: Wrap a function
 *   const safeFetch = withRateLimit('newsapi', fetchNews);
 *   await safeFetch();  // rate limit applied automatically
 * ============================================================
 */

import { RateLimiterMemory } from 'rate-limiter-flexible';
import logger from '../utils/logger.js';

// ─── Service-specific rate limiters ──────────────────────────────────────────
//
// RateLimiterMemory stores counters in-process RAM.
// For multi-instance deployments, swap to RateLimiterRedis.
//
// Constructor options:
//   points   → number of allowed calls within the duration window
//   duration → rolling time window in seconds
//
// These limits are intentionally conservative — set below each API's
// actual limit to give ourselves a buffer margin.

const limiters = {
  // OpenRouter free tier: 20 requests per 60 seconds
  // Stay at 15 to give a safe buffer below the limit
  openrouter: new RateLimiterMemory({ points: 15, duration: 60 }),

  // LinkedIn UGC Posts API: 5 requests per 60 seconds
  // LinkedIn is strict about automated posting — stay conservative
  linkedin: new RateLimiterMemory({ points: 5, duration: 60 }),

  // NewsAPI: 30 requests per 60 seconds
  // Free tier allows 100/day; we spread them safely across minutes
  newsapi: new RateLimiterMemory({ points: 30, duration: 60 }),

  // Reddit OAuth API: 60 requests per 60 seconds
  // Reddit allows 60 req/min for OAuth script apps
  reddit: new RateLimiterMemory({ points: 60, duration: 60 }),
};

/**
 * Consumes one rate limit point for the specified service.
 *
 * If the bucket has available points:
 *   → Deducts one point and returns immediately (no delay)
 *
 * If the bucket is empty:
 *   → Throws an error with a `retryAfter` property (seconds to wait)
 *   → Callers can catch this and implement retry logic
 *
 * The calling code (e.g. trendSearchTool.js) is responsible for
 * calling this BEFORE making the actual HTTP request.
 *
 * @param {string} service - Key from the `limiters` object above
 *                           e.g. 'anthropic', 'linkedin', 'newsapi', 'reddit'
 * @returns {Promise<void>} Resolves if the call is allowed
 * @throws  {Error} With code 'RATE_LIMITED' and retryAfter seconds if exceeded
 */
export async function checkRateLimit(service) {
  // Validate that we have a limiter configured for this service name
  const limiter = limiters[service];
  if (!limiter) {
    throw new Error(
      `Unknown rate limit service: "${service}". ` +
      `Valid services: ${Object.keys(limiters).join(', ')}`
    );
  }

  try {
    // limiter.consume(key, points) deducts `points` (default 1) from the bucket.
    //
    // We use the service name as the "key" — in a multi-user system you'd
    // use a user ID here to apply limits per user, not globally.
    //
    // If successful: returns RateLimiterRes with remaining points info
    // If bucket empty: throws RateLimiterRes with msBeforeNext
    await limiter.consume(service);

    logger.debug(`Rate limit OK for service: ${service}`);

  } catch (rateLimitError) {
    // rateLimitError is a RateLimiterRes object (not a standard Error).
    // It has a `msBeforeNext` property: milliseconds until points refill.
    const retryAfter = Math.ceil(rateLimitError.msBeforeNext / 1000);

    logger.warn(`Rate limit exceeded for service: ${service}`, {
      retryAfterSeconds: retryAfter,
    });

    // Wrap in a standard Error so callers can catch normally
    const error = new Error(
      `Rate limit exceeded for ${service}. Try again in ${retryAfter} seconds.`
    );
    error.retryAfter = retryAfter; // Attach retry-after info for callers
    error.code = 'RATE_LIMITED';   // Standardized error code for programmatic checks
    throw error;
  }
}

/**
 * Higher-order function: wraps an async function with automatic rate limiting.
 *
 * Instead of manually calling checkRateLimit() before every API call,
 * you can wrap the function once and the limit is applied transparently.
 *
 * @param {string}   service - Rate limit service key (e.g. 'newsapi')
 * @param {Function} fn      - The async function to wrap
 * @returns {Function} Wrapped function with rate limiting applied
 *
 * @example
 *   // Before:
 *   async function fetchNews() { ... }
 *   await checkRateLimit('newsapi');
 *   await fetchNews();
 *
 *   // After:
 *   const safeFetchNews = withRateLimit('newsapi', fetchNews);
 *   await safeFetchNews(); // rate limit is built-in
 */
export function withRateLimit(service, fn) {
  // Return a new async function that:
  //   1. Checks the rate limit (may throw)
  //   2. If allowed, calls the original function with all its arguments
  return async (...args) => {
    await checkRateLimit(service); // Will throw if rate-limited
    return fn(...args);            // Pass through all original arguments
  };
}