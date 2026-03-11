/**
 * ============================================================
 * FILE: src/config/validateEnv.js
 * PURPOSE: Validate all environment variables at startup
 * ============================================================
 *
 * WHY THIS EXISTS:
 *   Without validation, a missing API key only crashes the app
 *   when it actually makes a call — possibly hours after startup,
 *   deep inside a scheduled job. This file makes the app "fail-fast":
 *   crash immediately at boot with a clear message if anything is wrong.
 *
 * FLOW:
 *   Step 1 → dotenv reads .env file → injects into process.env
 *   Step 2 → Zod schema defines what every variable must look like
 *   Step 3 → safeParse() checks process.env against the schema
 *   Step 4 → If invalid: print all errors and exit(1)
 *   Step 5 → If valid: export a typed `env` object used app-wide
 *
 * USAGE IN OTHER FILES:
 *   import env from '../config/validateEnv.js';
 *   env.ANTHROPIC_API_KEY  // always a string, always present
 *   env.CLAUDE_MAX_TOKENS  // always a number (coerced from string)
 * ============================================================
 */

import { z } from 'zod';        // Runtime schema validation library
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const dotenv  = require('dotenv');
// ─── Step 1: Load the .env file ──────────────────────────────────────────────
//
// config() looks for a file named `.env` in the current working
// directory and parses it line-by-line, injecting KEY=VALUE pairs into
// process.env. This must run BEFORE any schema parsing below.
//
// If .env doesn't exist (e.g., in production where vars come from
// the cloud secrets manager), config() silently does nothing — which is fine.
dotenv.config();

// ─── Step 2: Define the validation schema ─────────────────────────────────────
//
// z.object() creates a schema that validates a plain JS object.
// Each property defines the expected type and any extra constraints.
//
// Key Zod methods used here:
//   z.string()              → must be a non-empty string
//   z.string().min(n)       → string with at least n characters
//   z.string().length(n)    → string with exactly n characters
//   z.string().startsWith() → string beginning with a specific prefix
//   z.enum([...])           → value must be one of the listed options
//   z.coerce.number()       → converts "42" (string) → 42 (number)
//   .default(x)             → use x if the variable is absent from .env
//   .optional()             → variable is allowed to be absent entirely
const envSchema = z.object({

  // ── App-level settings ───────────────────────────────────────────────────
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),
    // Controls: log verbosity, dry-run defaults, error detail level.
    // If omitted from .env, defaults to 'development'.

  LOG_LEVEL: z
    .enum(['error', 'warn', 'info', 'debug'])
    .default('info'),
    // Winston uses this to filter which log messages are written.
    // 'debug' is very noisy; use 'info' for normal operation.

  // ── Anthropic Claude API ─────────────────────────────────────────────────
  ANTHROPIC_API_KEY: z
    .string()
    .min(20, 'ANTHROPIC_API_KEY is required'),
    // Real Anthropic keys start with "sk-ant-" and are ~100 chars.
    // min(20) just catches empty strings or placeholder values.

  CLAUDE_MODEL: z
    .string()
    .default('claude-sonnet-4-20250514'),
    // Which Claude model version to use for the agentic loop.

  CLAUDE_MAX_TOKENS: z
    .coerce.number()   // .env files store everything as strings.
    .default(2048),    // coerce.number() converts "2048" → 2048 automatically.
    // Maximum number of tokens Claude can generate per API response.

  // ── LinkedIn OAuth 2.0 ───────────────────────────────────────────────────
  LINKEDIN_CLIENT_ID: z
    .string()
    .min(1, 'LINKEDIN_CLIENT_ID required'),
    // From your LinkedIn Developer App dashboard.

  LINKEDIN_CLIENT_SECRET: z
    .string()
    .min(1, 'LINKEDIN_CLIENT_SECRET required'),
    // Keep this secret! Never log or expose it.

  LINKEDIN_ACCESS_TOKEN: z
    .string()
    .min(1, 'LINKEDIN_ACCESS_TOKEN required'),
    // Generated via LinkedIn OAuth 2.0 flow.
    // Grants permission to post on behalf of the user.
    // Expires after 60 days — must be refreshed.

  LINKEDIN_PERSON_URN: z
    .string()
    .startsWith('urn:li:person:', 'Must be a valid LinkedIn Person URN'),
    // Format: urn:li:person:XXXXXXXXXXX
    // Find yours: GET https://api.linkedin.com/v2/me
    // This identifies whose profile to post to.

  // ── News / Trending Sources ──────────────────────────────────────────────
  NEWS_API_KEY: z
    .string()
    .min(1, 'NEWS_API_KEY required'),
    // From https://newsapi.org — free tier: 100 requests/day.

  REDDIT_CLIENT_ID: z.string().optional(),
    // Optional. If absent, Reddit source is silently skipped.
    // Get from: https://www.reddit.com/prefs/apps (create a "script" app)

  REDDIT_CLIENT_SECRET: z.string().optional(),

  REDDIT_USER_AGENT: z
    .string()
    .default('LinkedInAIAgent/1.0'),
    // Reddit's API requires a descriptive User-Agent string.
    // Format: AppName/Version (by /u/YourRedditUsername)

  // ── Scheduling ───────────────────────────────────────────────────────────
  CRON_SCHEDULE: z
    .string()
    .default('0 9 * * *'),
    // Standard cron syntax: MINUTE HOUR DAY MONTH WEEKDAY
    // '0 9 * * *' = every day at 9:00 AM (server local time)
    // '0 9 * * 1-5' = weekdays only at 9:00 AM
    // '0 9,17 * * *' = 9 AM and 5 PM daily

  MAX_POSTS_PER_DAY: z
    .coerce.number()
    .min(1)
    .max(5)           // Hard cap — LinkedIn may flag excessive automated posting
    .default(2),

  // ── Rate Limiting ────────────────────────────────────────────────────────
  RATE_LIMIT_POINTS: z.coerce.number().default(10),
    // Max API calls allowed within RATE_LIMIT_DURATION seconds.

  RATE_LIMIT_DURATION: z.coerce.number().default(60),
    // The rolling time window (seconds) for rate limit counting.

  // ── Security ─────────────────────────────────────────────────────────────
  ENCRYPTION_KEY: z
    .string()
    .length(32, 'ENCRYPTION_KEY must be exactly 32 characters'),
    // AES-256-GCM requires a 256-bit (32-byte) key.
    // Generate a safe one:
    //   node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"
    // The output is exactly 32 hex characters.

  API_SECRET: z
    .string()
    .min(16, 'API_SECRET must be at least 16 chars'),
    // Used to sign internal requests or verify webhook payloads.
    // Generate with: openssl rand -hex 32
});

// ─── Step 3–5: Parse, validate, and export ────────────────────────────────────

/**
 * Validates process.env against the Zod schema defined above.
 *
 * We use `safeParse()` instead of `parse()` because:
 *   - parse()     → throws a ZodError on failure (ugly stack trace)
 *   - safeParse() → returns { success, data } or { success, error }
 *                   letting us format a human-friendly error message
 *
 * @returns {z.infer<typeof envSchema>} Validated, typed environment object
 * @throws  Calls process.exit(1) — never actually throws
 */
export function validateEnv() {
  // safeParse checks every field in the schema against process.env
  const result = envSchema.safeParse(process.env);

  // ── Step 4: Validation failed ─────────────────────────────────────────────
  if (!result.success) {
    // result.error.issues is an array of individual validation failures.
    // Each issue has: { path, message, code } fields.
    const errors = result.error.issues
      .map((issue) => `  ✗ ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');

    // Print a clear, actionable error message to stderr
    console.error(`\n❌ Environment validation failed:\n${errors}\n`);
    console.error('👉 Copy .env.example to .env and fill in all required values.\n');

    // Exit with code 1 (failure). This is intentional — it's better to
    // crash loudly here than to silently fail mid-execution in production.
    process.exit(1);
  }

  // ── Step 5: Return the validated data ─────────────────────────────────────
  // result.data is now fully typed:
  //   - Strings confirmed to be strings
  //   - Numbers coerced from strings
  //   - Defaults applied where vars were absent
  return result.data;
}

/**
 * The validated environment object — singleton, evaluated once on import.
 *
 * Because ES modules cache their exports, this object is created exactly
 * once, the first time any module imports from this file. All subsequent
 * imports reuse the same cached object (no re-validation overhead).
 *
 * @type {z.infer<typeof envSchema>}
 */
export const env = validateEnv();

export default env;
