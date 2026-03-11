/**
 * ============================================================
 * FILE: src/agents/orchestrator.js
 * PURPOSE: Coordinate the full agent cycle — the brain of the operation
 * ============================================================
 *
 * THE ORCHESTRATOR'S ROLE:
 *   The orchestrator sits between the scheduler (index.js) and the
 *   agent loop (claudeService.js). It handles all the "plumbing":
 *
 *   1. Maintains the TOOL REGISTRY — a map of tool names to handler functions
 *   2. Enforces pre-flight checks (daily limit, token validity)
 *   3. Serializes execution — ensures only one agent cycle runs at a time
 *   4. Handles dry run mode — swaps live tools for safe previews
 *   5. Tracks post counts after each successful cycle
 *
 * WHY A TOOL REGISTRY?
 *   Claude's API tells us WHICH tool to call (by name) and with WHAT arguments.
 *   The registry maps the string name → the actual JavaScript function.
 *   This makes it trivial to add or swap tools without changing the loop logic.
 *
 * WHY A QUEUE?
 *   Without a queue, if the scheduler fires while a previous cycle is still
 *   running (e.g., Claude is taking a long time), we'd have two cycles running
 *   simultaneously — potentially double-posting to LinkedIn.
 *   PQueue with concurrency:1 guarantees sequential execution.
 *
 * FLOW:
 *   Step 1 → Enqueue the work (queue serializes concurrent calls)
 *   Step 2 → Guard: check daily post limit
 *   Step 3 → Guard: verify LinkedIn token is valid
 *   Step 4 → Run the Claude agentic loop
 *   Step 5 → On success: increment post counter, return result
 * ============================================================
 */

import PQueue from 'p-queue';
import { runAgentLoop } from '../services/claudeService.js';
import {
  fetchTrendingTopics,
  trendSearchToolDefinition,
} from '../tools/trendSearchTool.js';
import {
  postToLinkedIn,
  linkedinPostToolDefinition,
  verifyLinkedInToken,
} from '../tools/linkedinPostTool.js';
import logger from '../utils/logger.js';
import { PostTracker } from '../services/postTracker.js';

// ─── Tool Registry ────────────────────────────────────────────────────────────
//
// Maps tool names (strings) to their handler functions (async functions).
// When Claude calls a tool by name, we look it up here and execute it.
//
// Key format: must match the `name` field in the tool's definition object.
// Handler signature: async (input: object) => any (result serialized to JSON)
//
// To add a new tool:
//   1. Create the tool in src/tools/myTool.js
//   2. Add it here: TOOL_REGISTRY['my_tool_name'] = myHandler;
//   3. Add its definition to ALL_TOOL_DEFINITIONS below
//   4. Mention it in claudeService.js SYSTEM_PROMPT

// Module-level dryRun flag — set by runAgentCycle() before each cycle
// This ensures the model cannot override our dryRun decision
let CURRENT_DRY_RUN = false;

const TOOL_REGISTRY = {

  /**
   * Handler for the "fetch_trending_topics" tool.
   * Calls all three data sources (NewsAPI, Reddit, GitHub) in parallel.
   *
   * @param {object} input - Tool input from Claude (optional `query` field)
   * @returns {Promise<{topics: Array, count: number}>}
   */
  fetch_trending_topics: async (input) => {
    // Pass the optional query param if Claude provided one
    const topics = await fetchTrendingTopics(input?.query);

    // Return both the data AND a count so Claude can reference it
    // ("I found 18 trending topics and selected the most relevant one")
    return { topics, count: topics.length };
  },

  /**
   * Handler for the "post_to_linkedin" tool.
   * Validates the content and optionally publishes it.
   *
   * @param {object} input - Tool input from Claude
   * @param {string} input.content - The post text
   * @param {boolean} [input.dryRun] - If true, preview only
   * @returns {Promise<{id: string, status: string, content: string}>}
   */
  post_to_linkedin: async (input) => {
    // IMPORTANT: Never trust the model's dryRun value in live mode.
    // We control dryRun from the cycle level — not from the model.
    // isDryRun is set by runAgentCycle() before the loop starts.
    return postToLinkedIn(input.content, {
      dryRun: CURRENT_DRY_RUN,  // Always use the cycle-level dryRun flag
    });
  },
};

// ─── Tool Definitions ─────────────────────────────────────────────────────────
//
// This array is passed to the Claude API as the `tools` parameter.
// It tells Claude: "These are the tools you can call. Here's what they do
// and what arguments they accept." Claude uses this to decide when to call them.
const ALL_TOOL_DEFINITIONS = [
  trendSearchToolDefinition,   // fetch_trending_topics
  linkedinPostToolDefinition,  // post_to_linkedin
];

// ─── Execution Queue ──────────────────────────────────────────────────────────
//
// PQueue with concurrency:1 means only ONE agent cycle runs at a time.
// If runAgentCycle() is called while a cycle is already running,
// the new call waits in the queue until the current one finishes.
//
// This prevents double-posting if:
//   - The scheduler fires while a previous cycle is still running
//   - runAgentCycle() is called manually at the same time as scheduled
const queue = new PQueue({ concurrency: 1 });

// ─── Tool Executor ────────────────────────────────────────────────────────────

/**
 * Dispatches a tool call from Claude to the registered handler function.
 *
 * This function is passed as a callback to runAgentLoop().
 * The agent loop calls it whenever Claude requests a tool use.
 *
 * @param {string} toolName  - The name Claude specified (e.g. "fetch_trending_topics")
 * @param {object} toolInput - The arguments Claude provided for the tool call
 * @returns {Promise<any>}   - The tool's result (will be JSON-serialized for Claude)
 * @throws {Error} If the tool name is not in the registry
 */
async function executeToolCall(toolName, toolInput) {
  const handler = TOOL_REGISTRY[toolName];

  if (!handler) {
    // This shouldn't happen in normal operation, but if Claude somehow
    // requests a tool that doesn't exist, throw a clear error.
    throw new Error(
      `Unknown tool: "${toolName}". ` +
      `Available tools: ${Object.keys(TOOL_REGISTRY).join(', ')}`
    );
  }

  return handler(toolInput);
}

// ─── Main Agent Cycle ─────────────────────────────────────────────────────────

/**
 * Runs one complete agent cycle:
 *   1. Check daily post limit
 *   2. Verify LinkedIn token
 *   3. Run Claude agentic loop (fetch trends → write post → publish)
 *   4. Increment post counter on success
 *
 * This is the primary function called by:
 *   - The cron scheduler (index.js) on each scheduled run
 *   - Direct invocation via --run-now flag
 *
 * @param {object}  [options]
 * @param {boolean} [options.dryRun=false] - If true, previews without posting
 * @returns {Promise<{success: boolean, dryRun: boolean, result: string}>}
 * @throws {Error} If any critical step fails (token invalid, API error, etc.)
 */
export async function runAgentCycle({ dryRun = false } = {}) {

  // Set the module-level flag so TOOL_REGISTRY can access it
  CURRENT_DRY_RUN = dryRun;

  // Wrap everything in the queue to ensure sequential execution
  return queue.add(async () => {
    logger.info('🚀 Starting agent cycle', { dryRun });

    // ── Step 2: Guard — check daily post limit ───────────────────────────
    //
    // Create a new tracker instance for this cycle.
    // getTodayCount() returns the number of posts already made today.
    const tracker = new PostTracker();
    const todayCount = await tracker.getTodayCount();
    const maxPosts = parseInt(process.env.MAX_POSTS_PER_DAY || '2', 10);

    if (todayCount >= maxPosts) {
      // We've already hit our limit for today — skip this cycle
      logger.warn(`Daily post limit reached (${todayCount}/${maxPosts}). Skipping cycle.`);
      return {
        skipped: true,
        reason: 'daily_limit_reached',
        todayCount,
        maxPosts,
      };
    }

    logger.info(`Daily post count: ${todayCount}/${maxPosts}. Proceeding.`);

    // ── Step 3: Guard — verify LinkedIn token before running agent ────────
    //
    // There's no point burning Claude API credits if the LinkedIn token
    // is expired. We do a cheap /me check first.
    // Skip in dry run mode — no LinkedIn posting will happen anyway.
    if (!dryRun) {
      const tokenValid = await verifyLinkedInToken();
      if (!tokenValid) {
        // Token is expired or revoked — hard stop with a clear error
        throw new Error(
          'LinkedIn access token is invalid or expired. ' +
          'Please refresh your token at https://developer.linkedin.com and update LINKEDIN_ACCESS_TOKEN in .env'
        );
      }
      logger.info('LinkedIn token verified ✓');
    }

    // ── Step 4: Run the Claude agentic loop ───────────────────────────────
    const startTime = Date.now();
    let result;

    try {
      // runAgentLoop handles:
      //   - Calling Claude with the system prompt and tools
      //   - Detecting tool_use blocks and dispatching to executeToolCall
      //   - Looping until stop_reason === 'end_turn'
      result = await runAgentLoop(ALL_TOOL_DEFINITIONS, executeToolCall);

      const durationSeconds = ((Date.now() - startTime) / 1000).toFixed(1);
      logger.info(`✅ Agent cycle completed in ${durationSeconds}s`);

    } catch (agentError) {
      // Log the full error with stack trace for debugging
      logger.error('❌ Agent cycle failed', {
        error: agentError.message,
        stack: agentError.stack,
        durationMs: Date.now() - startTime,
      });
      throw agentError; // Re-throw so the scheduler can handle it
    }

    // ── Step 5: Increment post counter on success ─────────────────────────
    //
    // Only increment if this was a real post (not a dry run)
    // and the agent actually completed (didn't throw above)
    if (!dryRun) {
      await tracker.incrementTodayCount();
    }

    return {
      success: true,
      dryRun,
      result,  // Claude's final summary text
    };
  });
}