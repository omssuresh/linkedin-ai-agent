/**
 * ============================================================
 * FILE: src/services/claudeService.js
 * PURPOSE: Agentic loop powered by OpenRouter (free AI models)
 * ============================================================
 *
 * WHY OPENROUTER?
 *   - 100% Free tier available (no credit card needed)
 *   - Uses OpenAI-compatible API format (easy to integrate)
 *   - Access to many free models: LLaMA, Mistral, Gemma etc.
 *   - Works in all regions including India
 *
 * GET YOUR FREE API KEY:
 *   1. Go to openrouter.ai
 *   2. Sign up with Google or email
 *   3. Click "Keys" → "Create API Key"
 *   4. Copy key → paste in .env as OPENROUTER_API_KEY
 *
 * FREE MODELS AVAILABLE:
 *   - meta-llama/llama-3.1-8b-instruct:free
 *   - mistralai/mistral-7b-instruct:free
 *   - google/gemma-2-9b-it:free
 * ============================================================
 */

import OpenAI from 'openai';
import pRetry from 'p-retry';
import { checkRateLimit } from '../middleware/rateLimiter.js';
import logger from '../utils/logger.js';
import env from '../config/validateEnv.js';

// ─── Initialize OpenRouter client ─────────────────────────────────────────────
//
// OpenRouter uses the OpenAI SDK with a custom baseURL.
// This is the standard way to use OpenRouter — no special SDK needed.
const client = new OpenAI({
  baseURL: 'https://openrouter.ai/api/v1',
  apiKey: env.OPENROUTER_API_KEY,
  defaultHeaders: {
    'HTTP-Referer': 'http://localhost:3000', // Required by OpenRouter
    'X-Title': 'LinkedInAIAgent',            // Your app name shown on openrouter.ai
  },
});

// ─── System Prompt ────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are an expert technology journalist and LinkedIn content strategist.

Your workflow when the user asks you to post:
1. Use the fetch_trending_topics tool to discover the latest trending tech topics.
2. Carefully analyze all results. Choose the SINGLE most timely, interesting, and insightful story.
3. Write a professional LinkedIn post about it following these requirements:
   - Length: 150–300 words (the engagement sweet spot)
   - Hook: Start with a bold, specific opening line. NOT "Exciting news!" or "I'm thrilled to share..."
   - Body: 2–3 short paragraphs. Add YOUR insight — don't just summarize, tell the reader why it matters.
   - Closing: End with an open-ended question that invites comments and discussion.
   - Hashtags: Add exactly 4–5 relevant hashtags on the last line (e.g., #AI #NodeJS #DevTools #OpenSource).
   - Tone: Professional but human. Authoritative but not arrogant.
   - NEVER use: "game-changer", "revolutionary", "disruptive", "cutting-edge", "paradigm shift"
4. First call post_to_linkedin with dryRun=true to validate.
5. If validation passes, call post_to_linkedin with dryRun=false to publish.
6. Confirm what was posted with a brief summary.

Always reason step by step. Quality over speed.`;

// ─── Convert tool definitions to OpenAI format ────────────────────────────────
//
// Our tools use: { name, description, input_schema }
// OpenAI format: { type: 'function', function: { name, description, parameters } }
//
// input_schema and parameters are both JSON Schema — same format, just renamed.
//
// @param {Array} tools - Tool definitions in our standard format
// @returns {Array} Tools in OpenAI function calling format
function toOpenAITools(tools) {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema, // Same JSON Schema, different key name
    },
  }));
}

// ─── The Agentic Loop ─────────────────────────────────────────────────────────

/**
 * Runs the OpenRouter agentic tool-calling loop until completion.
 *
 * FLOW:
 *   Step 1 → Send initial message with tools available
 *   Step 2 → If response has tool_calls → execute each tool → send results back
 *   Step 3 → If response has no tool_calls → model is done → return text
 *   Step 4 → Repeat until done or MAX_ITERATIONS reached
 *
 * OPENAI TOOL CALLING FORMAT:
 *   Request:  tools array with function definitions
 *   Response: message.tool_calls → array of { id, function: { name, arguments } }
 *   We send back: { role: 'tool', tool_call_id, content: result }
 *
 * @param {Array}    tools        - Tool definitions in standard format
 * @param {Function} toolExecutor - Async fn(toolName, toolInput) => result
 * @returns {Promise<string>} Final text response
 */
export async function runAgentLoop(tools, toolExecutor) {

  const MAX_ITERATIONS = 10;
  let iteration = 0;

  // OpenAI format requires full conversation history sent each call
  // We manually maintain the messages array and append to it each iteration
  const messages = [
    {
      role: 'system',
      content: SYSTEM_PROMPT,
    },
    {
      role: 'user',
      content:
        `Today is ${new Date().toDateString()}. ` +
        `Please find the most trending tech topic right now and create an engaging LinkedIn post. ` +
        `Follow your workflow: fetch trends → analyze → draft → validate → publish.`,
    },
  ];

  // Convert tools to OpenAI format once (reused every iteration)
  const openAITools = toOpenAITools(tools);

  logger.info('🤖 Starting OpenRouter agentic loop...');

  while (iteration < MAX_ITERATIONS) {
    iteration++;
    logger.debug(`Agent iteration ${iteration}/${MAX_ITERATIONS}`);

    // Rate limit check before each API call
    await checkRateLimit('openrouter');

    // Call OpenRouter API with retry on network errors
    const response = await pRetry(
      () => client.chat.completions.create({
        model: env.OPENROUTER_MODEL,  // e.g. meta-llama/llama-3.1-8b-instruct:free
        messages,                      // Full conversation history
        tools: openAITools,            // Available tools
        tool_choice: 'auto',           // Let model decide when to use tools
        max_tokens: Math.max(env.OPENROUTER_MAX_TOKENS),
      }),
      {
        retries: 5,
        minTimeout: 10000,   // Wait 10 seconds before first retry
        maxTimeout: 60000,   // Wait max 60 seconds between retries
        onFailedAttempt: (err) => {
          logger.warn(`OpenRouter API attempt ${err.attemptNumber} failed`, {
            error: err.message,
            retriesLeft: err.retriesLeft,
          });
          // On 429 wait longer — high demand on free models
          if (err.message.includes('429')) {
            return new Promise(resolve => setTimeout(resolve, 15000));
          }
        },
      }
    );

    // Guard: empty choices means model returned nothing (can happen with free models)
    // Retry on next iteration rather than crashing
    if (!response.choices || response.choices.length === 0) {
      logger.warn('OpenRouter returned empty choices — retrying...');
      messageToSend = 'Please continue with the previous task.';
      continue;
    }

    const message = response.choices[0].message;

    logger.info(`🧠 Model used: ${response.model}`);

    // Append assistant response to conversation history
    messages.push(message);

    // ── Check if model wants to call tools ────────────────────────────────
    //
    // message.tool_calls is an array if the model wants to call tools.
    // If null/empty → model is done → return the text response.
    if (!message.tool_calls || message.tool_calls.length === 0) {
      // Model is done — return final text
      const finalText = message.content || 'Agent completed successfully.';
      logger.info('✅ OpenRouter agent loop completed');
      return finalText;
    }

    // ── Execute each tool call ────────────────────────────────────────────
    // Deduplicate tool calls by id — free models sometimes repeat the same call
    const seenIds = new Set();
    const uniqueToolCalls = message.tool_calls.filter(tc => {
      if (seenIds.has(tc.id)) return false;
      seenIds.add(tc.id);
      return true;
    });
    logger.debug(`Model requested ${uniqueToolCalls.length} tool call(s)`);

    for (const toolCall of uniqueToolCalls) {
      const toolName = toolCall.function.name;

      // ── Safe JSON parse ───────────────────────────────────────────────────
      // Free models sometimes return truncated JSON arguments.
      // Instead of crashing, we catch the error and use empty object {} 
      // so the tool still runs with default values.
      let toolInput = {};
      try {
        toolInput = JSON.parse(toolCall.function.arguments);
      } catch (parseErr) {
        logger.warn(`Failed to parse tool arguments for ${toolName} — using empty input`, {
          raw: toolCall.function.arguments?.slice(0, 100),
          error: parseErr.message,
        });
      }

      logger.info(`🔧 Tool called: ${toolName}`, { input: toolInput });

      let toolResult;
      try {
        toolResult = await toolExecutor(toolName, toolInput);
        logger.info(`✅ Tool ${toolName} completed`);
      } catch (err) {
        logger.error(`❌ Tool ${toolName} failed`, { error: err.message });
        toolResult = { error: err.message };
      }

      // ── Send tool result back to model ───────────────────────────────────
      //
      // OpenAI format requires:
      //   role: 'tool'
      //   tool_call_id: must match the id from tool_calls array
      //   content: result as a string (JSON.stringify if object)
      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,               // Links result to the tool call
        content: JSON.stringify(toolResult),      // Must be a string
      });
    }

    // Loop back — model will read tool results and continue
  }

  throw new Error(
    `Agent loop exceeded maximum iterations (${MAX_ITERATIONS}). ` +
    'Check logs for repeated tool errors.'
  );
}