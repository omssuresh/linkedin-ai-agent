/**
 * ============================================================
 * FILE: src/tools/linkedinPostTool.js
 * PURPOSE: Publish text posts to LinkedIn via the UGC Posts API
 * ============================================================
 *
 * LINKEDIN API OVERVIEW:
 *   LinkedIn uses OAuth 2.0. We use the "UGC Posts" endpoint:
 *     POST https://api.linkedin.com/v2/ugcPosts
 *
 *   This requires:
 *     - An access token with the `w_member_social` permission scope
 *     - The user's Person URN (identifies whose profile to post to)
 *     - X-Restli-Protocol-Version: 2.0.0 header (LinkedIn's REST framework)
 *
 * SAFETY FEATURES:
 *   1. Content validation before any API call (length, PII detection)
 *   2. Dry run mode: preview without publishing
 *   3. Token verification before expensive agent cycles
 *   4. Rate limiting (enforced by rateLimiter middleware)
 *
 * FLOW:
 *   Step 1 → Validate post content (length, PII check)
 *   Step 2 → If dry run: log and return early
 *   Step 3 → Check rate limit
 *   Step 4 → Build the UGC payload in LinkedIn's required format
 *   Step 5 → POST to LinkedIn API with Bearer token
 *   Step 6 → Extract post ID from response headers, return result
 * ============================================================
 */

import axios from 'axios';
import axiosRetry from 'axios-retry';
import { checkRateLimit } from '../middleware/rateLimiter.js';
import logger from '../utils/logger.js';
import env from '../config/validateEnv.js';

// Configure auto-retry: 2 retries on network/idempotent errors
// Note: We only retry 2 times here (vs 3 elsewhere) because POST requests
// to LinkedIn are NOT idempotent — retrying a successful post would create duplicates.
// axiosRetry won't retry if the response was successful (2xx), so this is safe.
axiosRetry(axios, {
  retries: 2,
  retryDelay: axiosRetry.exponentialDelay,
});

const LINKEDIN_API   = 'https://api.linkedin.com/v2';
const MAX_POST_LENGTH = 3000; // LinkedIn's character limit for text posts

// ─── Step 1: Content Validation ──────────────────────────────────────────────

/**
 * Validates post content before attempting to publish.
 *
 * Checks:
 *   - Content is a non-empty string
 *   - Content is within LinkedIn's 3000 character limit
 *   - Content doesn't accidentally contain PII (email addresses, SSNs)
 *
 * Why PII detection? Claude is generating this content from web data.
 * If a news article contained someone's email or SSN, Claude might
 * inadvertently include it in the generated post. This catches that.
 *
 * @param {string} content - The post text to validate
 * @returns {true} If valid
 * @throws {Error} With a descriptive message if invalid
 */
function validatePost(content) {
  // Check 1: Must be a non-empty string
  if (!content || typeof content !== 'string') {
    throw new Error('Post content must be a non-empty string');
  }

  // Check 2: Must be within LinkedIn's character limit
  if (content.length > MAX_POST_LENGTH) {
    throw new Error(
      `Post exceeds LinkedIn's ${MAX_POST_LENGTH} character limit. ` +
      `Current length: ${content.length} characters. ` +
      `Please shorten by ${content.length - MAX_POST_LENGTH} characters.`
    );
  }

  // Check 3: Scan for common PII patterns
  // These regex patterns match email addresses and US Social Security Numbers.
  // If found, we refuse to post — better safe than sorry.
  const piiPatterns = [
    { pattern: /\b\d{3}-\d{2}-\d{4}\b/,                              label: 'SSN' },
    { pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,        label: 'email address' },
  ];

  for (const { pattern, label } of piiPatterns) {
    if (pattern.test(content)) {
      throw new Error(
        `Post content appears to contain PII (${label} pattern detected). ` +
        'Please review the content and remove any personal information.'
      );
    }
  }

  return true;
}

// ─── Steps 2–6: Post to LinkedIn ─────────────────────────────────────────────

/**
 * Publishes a text post to LinkedIn using the UGC Posts API.
 *
 * LinkedIn UGC (User Generated Content) Posts API format:
 * {
 *   author: "urn:li:person:...",           ← WHO is posting
 *   lifecycleState: "PUBLISHED",           ← Make it live immediately
 *   specificContent: {
 *     "com.linkedin.ugc.ShareContent": {
 *       shareCommentary: { text: "..." },  ← The post text
 *       shareMediaCategory: "NONE"         ← Text-only (no attached media)
 *     }
 *   },
 *   visibility: {
 *     "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC"  ← Visible to everyone
 *   }
 * }
 *
 * @param {string} content - The post text (must be under 3000 characters)
 * @param {object} options
 * @param {boolean} [options.dryRun=false] - If true, validate and log but don't publish
 * @returns {Promise<{id: string, status: string, content: string}>}
 * @throws {Error} If validation fails or the API call fails
 */
export async function postToLinkedIn(content, { dryRun = false } = {}) {

  // ── Step 1: Validate content before any API interaction ───────────────────
  validatePost(content); // Throws if invalid — stops execution here

  // ── Step 2: Handle dry run mode ───────────────────────────────────────────
  // Dry run is used to:
  //   a) Preview what would be posted without actually posting
  //   b) Test the agent loop in development without spending LinkedIn quota
  //   c) Allow Claude to validate its draft before committing
  if (dryRun) {
    logger.info(`[DRY RUN] Post validated. Would publish to LinkedIn:\n${content}`);
    return {
      id: 'dry-run-id',
      status: 'DRY_RUN',
      content,
    };
  }

  // ── Step 3: Rate limit check ──────────────────────────────────────────────
  // LinkedIn strictly limits automated posting. We enforce our own limit
  // (5 calls/min) to stay well within their thresholds.
  await checkRateLimit('linkedin');

  // ── Step 4: Build the UGC Post payload ───────────────────────────────────
  const payload = {
    author: env.LINKEDIN_PERSON_URN,   // Identifies whose profile this posts to
    lifecycleState: 'PUBLISHED',        // 'DRAFT' is also valid for drafts

    specificContent: {
      // The content type identifier is a full Java class name (LinkedIn's API style)
      'com.linkedin.ugc.ShareContent': {
        shareCommentary: {
          text: content,               // The actual post text
        },
        shareMediaCategory: 'NONE',    // TEXT_ONLY post (vs ARTICLE, IMAGE, VIDEO)
      },
    },

    visibility: {
      // PUBLIC = visible to all LinkedIn members and search engines
      // CONNECTIONS = only 1st-degree connections
      'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC',
    },
  };

  logger.info('📤 Publishing post to LinkedIn...');

  // ── Step 5: Make the API call ─────────────────────────────────────────────
  const response = await axios.post(
    `${LINKEDIN_API}/ugcPosts`,
    payload,
    {
      headers: {
        Authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        // LinkedIn's REST framework (RestLi) requires this specific header version
        'X-Restli-Protocol-Version': '2.0.0',
      },
      timeout: 15_000, // 15 second timeout for posting
    }
  );

  // ── Step 6: Extract the post ID and return ───────────────────────────────
  // LinkedIn returns the new post's ID in the 'x-restli-id' response header.
  // The response body may also contain it, but the header is more reliable.
  const postId = response.headers['x-restli-id'] || response.data?.id;
  logger.info(`✅ LinkedIn post published successfully!`, { postId });

  return {
    id: postId,
    status: 'PUBLISHED',
    content,
    url: `https://www.linkedin.com/feed/update/${postId}/`,
  };
}

// ─── Token verification utility ──────────────────────────────────────────────

/**
 * Verifies the configured LinkedIn access token is valid by making a
 * lightweight GET request to the /me endpoint.
 *
 * Called by the orchestrator BEFORE starting an expensive Claude agent
 * cycle. No point burning API credits if LinkedIn auth is broken.
 *
 * @returns {Promise<boolean>} true if token is valid, false if expired/invalid
 */
export async function verifyLinkedInToken() {
  try {
    // GET /me is a lightweight call that just returns the user's basic profile.
    // If the token is invalid, LinkedIn returns 401 Unauthorized.
    await axios.get(`${LINKEDIN_API}/userinfo`, {
      headers: {
        Authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}`,
      },
      timeout: 5_000,
    });

    logger.debug('LinkedIn access token verified successfully');
    return true;

  } catch (err) {
    // Log the HTTP status code so it's easy to diagnose:
    //   401 = token expired or revoked
    //   403 = insufficient permissions (missing w_member_social scope)
    logger.error('LinkedIn token validation failed', {
      status: err.response?.status,
      message: err.message,
    });
    return false;
  }
}

// ─── Tool Definition (for Claude function calling) ────────────────────────────

export const linkedinPostToolDefinition = {
  name: 'post_to_linkedin',

  description:
    'Publishes a text post to LinkedIn on behalf of the configured user. ' +
    'The post should be professional, insightful, and under 3000 characters. ' +
    'Best practice: call with dryRun=true first to validate, then dryRun=false to publish. ' +
    'Always include 3-5 relevant hashtags at the end of the post.',

  input_schema: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        description:
          'The full text of the LinkedIn post. ' +
          'Should include a hook, body paragraphs, a closing question, ' +
          'and 3-5 hashtags. Under 3000 characters.',
      },
      dryRun: {
        type: 'boolean',
        description:
          'If true, validates and previews the post without actually publishing it. ' +
          'Use this first to confirm the post looks correct before going live.',
      },
    },
    required: ['content'], // `dryRun` is optional (defaults to false in the handler)
  },
};
