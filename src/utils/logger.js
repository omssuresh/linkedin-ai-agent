/**
 * ============================================================
 * FILE: src/utils/logger.js
 * PURPOSE: Centralized structured logging with secret redaction
 * ============================================================
 *
 * WHY THIS EXISTS:
 *   console.log() is fine for scripts, but production apps need:
 *   ✓ Severity levels (error/warn/info/debug) — filter noise
 *   ✓ Structured JSON output — machine-parseable by log aggregators
 *   ✓ File rotation — prevent disk from filling up
 *   ✓ Secret redaction — NEVER log API keys or tokens accidentally
 *   ✓ Timestamps — know exactly when things happened
 *
 * HOW IT WORKS:
 *   Step 1 → Define regex patterns that match sensitive data
 *   Step 2 → Build a custom Winston format that scrubs those patterns
 *   Step 3 → Create rotating file transports (new file each day)
 *   Step 4 → Create a colorized console transport for development
 *   Step 5 → Combine everything into a single exported logger instance
 *
 * USAGE:
 *   import logger from '../utils/logger.js';
 *   logger.info('Agent started');
 *   logger.error('API call failed', { status: 500, url: '...' });
 *   logger.debug('Tool result', { result }); // only shown if LOG_LEVEL=debug
 * ============================================================
 */

import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import path from 'path';
import { fileURLToPath } from 'url';

// ES module equivalent of __dirname (not available natively in ESM)
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve the logs/ directory relative to the project root
// __dirname = .../src/utils, so ../../logs = .../logs
const logDir = path.join(__dirname, '../../logs');

// ─── Step 1: Define sensitive data patterns to redact ─────────────────────────
//
// These RegExp patterns match common formats of secrets that might
// accidentally get passed to a logger call. The redact format (Step 2)
// replaces any match with the string "[REDACTED]".
//
// Why this matters: if any code ever does `logger.info(response.headers)`
// and those headers contain a Bearer token, this saves you from leaking
// credentials into your log files.
const SENSITIVE_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]+/g,         // Anthropic API keys (start with sk-ant-)
  /Bearer\s+[A-Za-z0-9._-]+/g,       // Any Bearer token in Authorization headers
  /"access_token"\s*:\s*"[^"]+"/g,   // JSON fields named access_token
  /"client_secret"\s*:\s*"[^"]+"/g,  // JSON fields named client_secret
  /[A-Za-z0-9+/]{60,}={0,2}/g,       // Long Base64 strings (likely encoded secrets)
];

// ─── Step 2: Build the redaction format ──────────────────────────────────────
//
// Winston "formats" are middleware functions that transform log entries.
// winston.format((info) => info) is the factory for a custom format.
// `info` is the log entry object: { level, message, timestamp, ...meta }
//
// This format runs before every log write and replaces sensitive content.

/**
 * Replaces all matches of SENSITIVE_PATTERNS in a string with "[REDACTED]".
 * Safely handles non-string input by returning it unchanged.
 *
 * @param {*} value - The value to scan and redact
 * @returns {*} Redacted string, or original value if not a string
 */
function redactSecrets(value) {
  if (typeof value !== 'string') return value; // Only process strings

  let redacted = value;
  for (const pattern of SENSITIVE_PATTERNS) {
    // Reset lastIndex because we reuse global RegExp objects across calls.
    // Without this, alternating calls would skip matches (stateful regex bug).
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, '[REDACTED]');
  }
  return redacted;
}

/**
 * Winston format plugin that redacts secrets from log messages and stack traces.
 * Applied to every log entry before it reaches any transport.
 */
const redactFormat = winston.format((info) => {
  // Redact the main message string
  info.message = redactSecrets(String(info.message));

  // Also redact stack traces from Error objects
  if (info.stack) {
    info.stack = redactSecrets(info.stack);
  }

  return info; // Return modified info object to the next format in the chain
});

// ─── Step 3: Configure rotating file transports ──────────────────────────────
//
// DailyRotateFile creates a new log file each day, named with the date.
// Old files are automatically deleted after `maxFiles` days.
// This prevents log directories from growing forever.
//
// Example filenames generated:
//   logs/agent-2025-01-15.log
//   logs/error-2025-01-15.log

/**
 * Transport for ALL log levels (info, warn, error, debug).
 * Kept for 14 days, max 20MB per file.
 */
const allLogsTransport = new DailyRotateFile({
  dirname: logDir,
  filename: 'agent-%DATE%.log',    // %DATE% is replaced with YYYY-MM-DD
  datePattern: 'YYYY-MM-DD',
  maxFiles: '14d',                 // Auto-delete files older than 14 days
  maxSize: '20m',                  // Rotate if file exceeds 20MB
});

/**
 * Transport for ERRORS ONLY — retained longer (30 days) for incident review.
 */
const errorLogsTransport = new DailyRotateFile({
  dirname: logDir,
  filename: 'error-%DATE%.log',
  datePattern: 'YYYY-MM-DD',
  level: 'error',                  // Only capture error-level messages
  maxFiles: '30d',
});

// ─── Step 4: Configure console transport ─────────────────────────────────────
//
// In development, colorized single-line output is easier to read than JSON.
// In production, you'd typically forward structured JSON to a log aggregator.

/**
 * Console transport with colorized, human-friendly format.
 * Example output:
 *   2025-01-15 09:00:01 [info] Agent cycle started
 *   2025-01-15 09:00:02 [error] Tool failed
 *     {"toolName":"post_to_linkedin","status":401}
 */
const consoleTransport = new winston.transports.Console({
  format: winston.format.combine(
    winston.format.colorize(),   // Adds ANSI color codes based on log level
    winston.format.printf(({ timestamp, level, message, service, ...meta }) => {
      // Remove the `service` field from meta — it's redundant in console output
      const metaStr = Object.keys(meta).length
        ? `\n  ${JSON.stringify(meta, null, 2)}` // Pretty-print extra fields
        : '';                                     // Nothing extra — no clutter
      return `${timestamp} [${level}] ${message}${metaStr}`;
    })
  ),
});

// ─── Step 5: Assemble the logger ─────────────────────────────────────────────
//
// winston.createLogger() combines:
//   - A global format applied to ALL transports (timestamps, JSON, redaction)
//   - Multiple transports (where to send logs: file, console, etc.)
//   - A minimum log level (messages below this level are silently dropped)

const logger = winston.createLogger({
  // Global log level — messages below this are ignored.
  // Reads from LOG_LEVEL env var, falls back to 'info'.
  level: process.env.LOG_LEVEL || 'info',

  // Global format pipeline — runs for every log entry, on every transport.
  // winston.format.combine() chains multiple formats left to right.
  format: winston.format.combine(
    redactFormat(),                                      // 1. Scrub secrets first
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }), // 2. Add timestamp
    winston.format.errors({ stack: true }),              // 3. Include stack traces on Error objects
    winston.format.json()                                // 4. Serialize to JSON for file transports
  ),

  // Default metadata added to every log entry automatically.
  // Useful when aggregating logs from multiple services.
  defaultMeta: { service: 'linkedin-ai-agent' },

  // Where logs are sent. Winston writes to ALL transports simultaneously.
  transports: [
    consoleTransport,    // → Terminal output (colorized)
    allLogsTransport,    // → logs/agent-YYYY-MM-DD.log
    errorLogsTransport,  // → logs/error-YYYY-MM-DD.log (errors only)
  ],
});

export default logger;
