/**
 * ============================================================
 * FILE: src/index.js
 * PURPOSE: Application entry point — startup, scheduling, shutdown
 * ============================================================
 *
 * THIS FILE IS RESPONSIBLE FOR:
 *   1. Environment validation (via validateEnv import — fail fast)
 *   2. Registering signal handlers for graceful shutdown
 *   3. Registering handlers for uncaught errors (last safety net)
 *   4. Checking command-line flags for one-shot vs scheduled mode
 *   5. Setting up and starting the cron scheduler
 *
 * TWO OPERATING MODES:
 *
 *   A) SCHEDULED MODE (default — `npm start`):
 *      Starts a cron scheduler that triggers runAgentCycle() on a
 *      configurable schedule (default: every day at 9 AM).
 *      The process runs indefinitely until killed.
 *
 *   B) ONE-SHOT MODE (`node src/index.js --run-now`):
 *      Runs one agent cycle immediately and then exits.
 *      Add --dry-run to preview without posting.
 *      Perfect for: manual testing, CI pipelines, debugging.
 *
 * COMMAND LINE FLAGS:
 *   --run-now   → Execute one cycle immediately (then exit)
 *   --dry-run   → Preview mode: no real posts sent to LinkedIn
 *
 * EXAMPLES:
 *   npm start                                   → scheduled mode
 *   node src/index.js --run-now                 → one live cycle
 *   node src/index.js --run-now --dry-run       → preview only
 * ============================================================
 */

// ─── Step 1: Validate environment (MUST be first import) ─────────────────────
//
// This import triggers validateEnv() which checks all required env vars.
// If anything is wrong, it calls process.exit(1) with a clear error message
// BEFORE any other code runs — this is the "fail-fast" pattern.
// All subsequent modules can safely import `env` knowing it's already validated.
// Global error handler — catches silent crashes during import
process.on('uncaughtException', (err) => {
  console.error('STARTUP ERROR:', err.message);
  console.error(err.stack);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('UNHANDLED REJECTION:', reason);
  process.exit(1);
});

import './config/validateEnv.js';

import cron from 'node-cron';           // Cron scheduler for recurring jobs
import { runAgentCycle } from './agents/orchestrator.js';
import logger from './utils/logger.js';
import env from './config/validateEnv.js';

// ─── Step 2: Graceful shutdown handler ───────────────────────────────────────
//
// When the process receives a shutdown signal (CTRL+C, docker stop, etc.),
// we want to finish the current work before exiting.
// A graceful shutdown avoids:
//   - Partially-written log files
//   - Abrupt LinkedIn API calls with no response handling
//   - Docker reporting "unhealthy" because the process was killed mid-operation
//
// `isShuttingDown` flag prevents handling the same signal twice
// (e.g., impatient user presses CTRL+C twice)

let isShuttingDown = false;

/**
 * Initiates a graceful shutdown sequence.
 * Logs the signal received and exits cleanly with code 0.
 *
 * In a more complex app, you'd add:
 *   - await jobQueue.onIdle() to wait for queued work to finish
 *   - database connection cleanup
 *   - HTTP server graceful close
 *
 * @param {string} signal - The OS signal that triggered shutdown (SIGTERM, SIGINT)
 */
async function shutdown(signal) {
  if (isShuttingDown) return; // Prevent double-shutdown on rapid signal
  isShuttingDown = true;
  logger.info(`Received ${signal}. Shutting down gracefully...`);
  // In production: await queue.onIdle() here to finish pending work
  process.exit(0); // 0 = clean exit (not an error)
}

// SIGTERM: sent by `docker stop`, Kubernetes, Heroku, systemd stop
// We handle it to enable clean container/service shutdowns
process.on('SIGTERM', () => shutdown('SIGTERM'));

// SIGINT: sent by CTRL+C in the terminal
process.on('SIGINT',  () => shutdown('SIGINT'));

// ─── Step 3: Last-resort error handlers ──────────────────────────────────────
//
// These catch errors that weren't caught anywhere else in the application.
// Without these, Node.js would exit with a cryptic error or (worse) silently
// continue in an undefined state.
//
// We log the full error with stack trace, then exit with code 1 (failure).
// Exiting is the right choice: a process in an unknown state is dangerous.

/**
 * Handles synchronous exceptions that weren't caught by any try/catch.
 * Example: a syntax error in a dynamically eval'd string.
 */
process.on('uncaughtException', (err) => {
  logger.error('💥 Uncaught exception — exiting to prevent undefined state', {
    error: err.message,
    stack: err.stack,
  });
  process.exit(1); // 1 = error exit
});

/**
 * Handles async rejections (Promise.reject()) that weren't .catch()'d.
 * Example: await somePromise() with no try/catch around it.
 *
 * In Node.js 15+, unhandled rejections automatically crash the process.
 * We add this handler to ensure we log the reason before exiting.
 */
process.on('unhandledRejection', (reason) => {
  logger.error('💥 Unhandled promise rejection — exiting to prevent undefined state', {
    reason: String(reason),
  });
  process.exit(1);
});

// ─── Step 4: Main function ────────────────────────────────────────────────────

/**
 * Application entry point.
 * Determines operating mode (one-shot vs scheduled) and starts accordingly.
 */
async function main() {
  logger.info('🤖 LinkedIn AI Agent starting up...', {
    nodeEnv:       env.NODE_ENV,
    cronSchedule:  env.CRON_SCHEDULE,
    maxPostsPerDay: env.MAX_POSTS_PER_DAY,
    claudeModel:   env.CLAUDE_MODEL,
  });

  // ── Mode A: One-shot execution ────────────────────────────────────────────
  //
  // If the user passed --run-now, run one cycle and exit.
  // This is useful for:
  //   - Testing without waiting for the scheduler
  //   - CI/CD pipelines that trigger posting manually
  //   - Manual "post now" command from an admin
  if (process.argv.includes('--run-now')) {
    const dryRun = process.argv.includes('--dry-run');

    logger.info(`--run-now flag detected. Running ${dryRun ? 'DRY RUN' : 'LIVE'} cycle now...`);

    try {
      const result = await runAgentCycle({ dryRun });
      logger.info('One-shot cycle completed successfully', result);
    } catch (err) {
      logger.error('One-shot cycle failed', { error: err.message });
      process.exit(1); // Propagate failure to caller (useful for CI)
    }

    // After a one-shot run, exit cleanly — don't start the scheduler
    process.exit(0);
  }

  // ── Mode B: Scheduled mode ────────────────────────────────────────────────
  //
  // Validate the cron expression before scheduling.
  // cron.validate() returns false for invalid patterns like "99 99 * * *"
  if (!cron.validate(env.CRON_SCHEDULE)) {
    logger.error(`Invalid CRON_SCHEDULE: "${env.CRON_SCHEDULE}". ` +
                 'Check crontab.guru to verify your cron expression.');
    process.exit(1);
  }

  // Schedule the agent cycle using node-cron.
  //
  // cron.schedule(cronExpression, callback) runs the callback each time
  // the cron expression matches the current time.
  //
  // Options:
  //   scheduled: true (default) → starts immediately
  //   timezone: 'America/New_York' → evaluate cron in specific timezone
  cron.schedule(env.CRON_SCHEDULE, async () => {
    // Check isShuttingDown inside the callback too —
    // if we're mid-shutdown, skip firing the job
    if (isShuttingDown) {
      logger.info('Shutdown in progress — skipping scheduled cycle');
      return;
    }

    logger.info('⏰ Scheduled agent cycle triggered by cron');

    try {
      const result = await runAgentCycle();
      logger.info('Scheduled cycle completed', { success: result.success });
    } catch (err) {
      // IMPORTANT: We catch errors here and log them, but DON'T re-throw.
      // If we threw here, it would bubble up to an unhandledRejection
      // and crash the process — killing the scheduler for all future runs.
      // Instead: log the error and let the scheduler continue for next run.
      logger.error('Scheduled cycle failed — will retry on next scheduled run', {
        error: err.message,
      });
    }
  });

  // ── Step 5: Log startup success ──────────────────────────────────────────
  logger.info('✅ Scheduler active and waiting for next trigger', {
    schedule: env.CRON_SCHEDULE,
    hint: 'Run with --run-now flag to trigger immediately',
    dryRunHint: 'Add --dry-run to preview without posting',
  });

  // The process stays alive here because the cron scheduler holds
  // the Node.js event loop open (it registers a timer internally).
  // The process will only exit via shutdown signals or uncaught errors.
}

// ─── Start the application ────────────────────────────────────────────────────
//
// We wrap main() in a .catch() as a final safety net.
// If main() itself throws (e.g., cron.schedule() has a bug), we log
// and exit rather than silently hang.
main().catch((err) => {
  logger.error('Fatal startup error', {
    error: err.message,
    stack: err.stack,
  });
  process.exit(1);
});