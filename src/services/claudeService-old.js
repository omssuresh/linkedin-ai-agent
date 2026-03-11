/**
 * ============================================================
 * FILE: src/services/claudeService.js
 * PURPOSE: The core agentic loop — Claude + tool use
 * ============================================================
 *
 * WHAT IS AN "AGENTIC LOOP"?
 *   A standard Claude API call is: send a message → get a reply → done.
 *   An agentic loop is different: Claude can decide mid-conversation
 *   to call "tools" (functions in our code), inspect the results,
 *   and keep reasoning until it's done — without us directing each step.
 *
 *   The loop looks like this:
 *
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  User message: "Find a trending topic and post it"      │
 *   └───────────────────────────┬─────────────────────────────┘
 *                               ↓
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  Claude response: stop_reason = "tool_use"              │
 *   │  → [tool_use: fetch_trending_topics]                    │
 *   └───────────────────────────┬─────────────────────────────┘
 *                               ↓
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  We execute fetch_trending_topics()                     │
 *   │  → returns array of 15 trending articles                │
 *   └───────────────────────────┬─────────────────────────────┘
 *                               ↓
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  We send back tool_result with the articles             │
 *   └───────────────────────────┬─────────────────────────────┘
 *                               ↓
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  Claude response: stop_reason = "tool_use"              │
 *   │  → [tool_use: post_to_linkedin, {content: "...", dryRun: true}]
 *   └───────────────────────────┬─────────────────────────────┘
 *                               ↓  (dry run first — validate)
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  Claude response: stop_reason = "tool_use"              │
 *   │  → [tool_use: post_to_linkedin, {content: "...", dryRun: false}]
 *   └───────────────────────────┬─────────────────────────────┘
 *                               ↓  (publishes!)
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  Claude response: stop_reason = "end_turn"              │
 *   │  → "I found X and published a post about it. Here's..." │
 *   └─────────────────────────────────────────────────────────┘
 *
 * KEY CONCEPTS:
 *   - stop_reason "tool_use" → Claude wants to call a tool; keep looping
 *   - stop_reason "end_turn" → Claude is done; exit the loop
 *   - messages array grows each iteration (full conversation history)
 *   - MAX_ITERATIONS is a hard safety cap — prevents infinite loops
 * ============================================================
 */

import Anthropic from '@anthropic-ai/sdk';
import pRetry from 'p-retry';
import { checkRateLimit } from '../middleware/rateLimiter.js';
import logger from '../utils/logger.js';
import env from '../config/validateEnv.js';

// Initialize the Anthropic SDK client.
// The apiKey is read from the validated env — never hardcoded.
const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });

// ─── System Prompt ────────────────────────────────────────────────────────────
//
// The system prompt defines Claude's role, workflow, and quality standards.
// This is separate from the conversation history (messages array).
// Think of it as "permanent instructions" that Claude always follows.
//
// Good system prompts are:
//   ✓ Specific about the workflow (numbered steps help)
//   ✓ Explicit about format requirements (length, tone, hashtags)
//   ✓ Clear about what NOT to do (no buzzwords, no dry-run skipping)
const SYSTEM_PROMPT = `You are an expert technology journalist and LinkedIn content strategist.

Your workflow when the user asks you to post:
1. Use the fetch_trending_topics tool to discover the latest trending tech topics.
2. Carefully analyze all results. Choose the SINGLE most timely, interesting, and insightful story.
3. Write a professional LinkedIn post about it following these requirements:
   - Length: 150–300 words (the engagement sweet spot — not too short, not too long)
   - Hook: Start with a bold, specific opening line. NOT "Exciting news!" or "I'm thrilled to share..."
   - Body: 2–3 short paragraphs. Add YOUR insight — don't just summarize, tell the reader why it matters.
   - Closing: End with an open-ended question that invites comments and discussion.
   - Hashtags: Add exactly 4–5 relevant hashtags on the last line (e.g., #AI #NodeJS #DevTools #OpenSource).
   - Tone: Professional but human. Authoritative but not arrogant. Like a smart colleague sharing a discovery.
   - NEVER use these buzzwords: "game-changer", "revolutionary", "disruptive", "cutting-edge", "paradigm shift"
4. First call post_to_linkedin with dryRun=true to validate the post formatting and length.
5. If validation passes, call post_to_linkedin with dryRun=false to publish it.
6. Confirm what was posted with a brief summary.

Always reason step by step. Quality over speed.`;

// ─── The Agentic Loop ─────────────────────────────────────────────────────────

/**
 * Runs the Claude agentic tool-calling loop until completion.
 *
 * This function manages the full conversation between us and Claude,
 * including executing tool calls and feeding results back to Claude.
 * It keeps looping until Claude says "end_turn" or we hit MAX_ITERATIONS.
 *
 * @param {Array}    tools        - Tool definitions to pass to Claude API
 *                                  (tells Claude what tools are available)
 * @param {Function} toolExecutor - Async function that executes a tool call
 *                                  Signature: (toolName: string, toolInput: object) => Promise<any>
 * @returns {Promise<string>} The final text response from Claude
 * @throws  {Error} If MAX_ITERATIONS is exceeded (likely an infinite loop)
 */

export async function runAgentLoop(tools, toolExecutor) {
  // The conversation history. We append to this array each iteration.
  // The Anthropic API is stateless — we must send the full history every call.
  const messages = [];

  // Safety counter to prevent infinite loops if something goes wrong.
  // 10 iterations is plenty: fetch trends (1) + draft (1-2) + dryRun post (1) + publish (1) + summary (1)
  let iteration = 0;
  const MAX_ITERATIONS = 10;

  logger.info('🤖 Starting Claude agentic loop...');

  // ── Seed the conversation with an initial user message ────────────────────
  // This is the "trigger" that starts the agent's workflow.
  // We include today's date so Claude knows the temporal context.
  messages.push({
    role: 'user',
    content: `Today is ${new Date().toDateString()}. ` +
             `Please find the most trending tech topic right now and create an engaging LinkedIn post about it. ` +
             `Follow your workflow: fetch trends → analyze → draft → validate → publish.`,
  });

  // ── Main loop ─────────────────────────────────────────────────────────────
  while (iteration < MAX_ITERATIONS) {
    iteration++;
    logger.debug(`Agent iteration ${iteration}/${MAX_ITERATIONS}`);

    // ── Rate limit check before calling Claude API ─────────────────────────
    await checkRateLimit('anthropic');

    // ── Call the Claude API with retry logic ──────────────────────────────
    // pRetry wraps the async call: if it fails with a retryable error
    // (network timeout, 529 overloaded), it waits and retries up to 3 times.
    const response = await pRetry(
      () => client.messages.create({
        model: env.CLAUDE_MODEL,              // e.g. claude-sonnet-4-20250514
        max_tokens: env.CLAUDE_MAX_TOKENS,    // Max tokens Claude generates
        system: SYSTEM_PROMPT,               // Permanent instructions (not in messages)
        tools,                               // Available tools Claude can call
        messages,                            // Full conversation history so far
      }),
      {
        retries: 3,
        onFailedAttempt: (err) => {
          // Log each failed attempt so we can debug rate limit issues
          logger.warn(`Claude API attempt ${err.attemptNumber} failed`, {
            error: err.message,
            retriesLeft: err.retriesLeft,
          });
        },
      }
    );

    logger.debug(`Claude stop_reason: ${response.stop_reason}`, {
      contentBlocks: response.content.length,
    });

    // ── Append Claude's response to conversation history ──────────────────
    // The API requires that every assistant response is added to messages
    // before the next call. This is how Claude "remembers" what it said.
    messages.push({
      role: 'assistant',
      content: response.content, // Array of content blocks (text and/or tool_use)
    });

    // ── Check if Claude is done ────────────────────────────────────────────
    // stop_reason "end_turn" means Claude has finished its task.
    // It won't call any more tools — we exit the loop and return the text.
    if (response.stop_reason === 'end_turn') {
      // Find the text block in the response content array
      // (there may be multiple blocks if Claude mixed text with tool calls)
      const textBlock = response.content.find((block) => block.type === 'text');
      const finalText = textBlock?.text || 'Agent completed successfully (no summary text).';

      logger.info('✅ Claude agent loop completed');
      return finalText;
    }

    // ── Handle tool calls ─────────────────────────────────────────────────
    // stop_reason "tool_use" means Claude wants to call one or more tools.
    // Claude may request MULTIPLE tools in a single response — we handle all.
    if (response.stop_reason === 'tool_use') {
      // Filter the content blocks to find all tool_use blocks
      const toolUseBlocks = response.content.filter(
        (block) => block.type === 'tool_use'
      );

      // Execute each tool call and collect the results
      const toolResults = [];

      for (const toolCall of toolUseBlocks) {
        logger.info(`🔧 Tool called by Claude: ${toolCall.name}`, {
          toolUseId: toolCall.id,
          input: toolCall.input,
        });

        let result;
        try {
          // Delegate to the toolExecutor provided by the orchestrator.
          // The orchestrator's TOOL_REGISTRY maps tool names to handler functions.
          result = await toolExecutor(toolCall.name, toolCall.input);
          logger.info(`✅ Tool ${toolCall.name} completed successfully`);

        } catch (toolError) {
          // If a tool fails, we don't crash — we tell Claude what went wrong.
          // Claude can then decide to retry, use a different approach, or give up.
          logger.error(`❌ Tool ${toolCall.name} failed`, { error: toolError.message });
          result = { error: toolError.message, toolName: toolCall.name };
        }

        // Build the tool_result block that Claude expects in response to tool_use.
        // The tool_use_id MUST match the id from the tool_use block — this is
        // how Claude knows which tool call this result belongs to.
        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolCall.id,        // Must match the tool_use block id
          content: JSON.stringify(result), // Serialize to string (API requirement)
        });
      }

      // ── Feed tool results back to Claude ────────────────────────────────
      // Add a "user" message containing all the tool results.
      // On the next loop iteration, Claude will read these and continue.
      messages.push({
        role: 'user',
        content: toolResults,
      });

      // Loop back to call Claude again with the updated conversation history
      continue;
    }

    // ── Unexpected stop reason ─────────────────────────────────────────────
    // This shouldn't happen, but if it does we don't want to loop forever.
    logger.warn(`Unexpected stop_reason: ${response.stop_reason}. Exiting loop.`);
    break;
  }

  // If we exit the while loop without returning, we hit MAX_ITERATIONS.
  // This likely means a tool is failing repeatedly or Claude is in a loop.
  throw new Error(
    `Agent loop exceeded the maximum iteration limit (${MAX_ITERATIONS}). ` +
    'This may indicate a tool is failing repeatedly or an unexpected loop. ' +
    'Check logs for tool errors.'
  );

}
