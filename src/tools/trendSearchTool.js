/**
 * ============================================================
 * FILE: src/tools/trendSearchTool.js
 * PURPOSE: Fetch trending tech topics — NO Reddit, no registration needed
 * ============================================================
 *
 * WHY REDDIT WAS REMOVED:
 *   Reddit's "Responsible Builder Policy" now requires a manual application
 *   review process before you can register an API app. Many developers
 *   cannot get approved, and the free tier is heavily restricted.
 *
 * REPLACEMENT SOURCES (all FREE, no registration required):
 *
 *   1. NewsAPI          → Published tech news articles
 *                         Requires: free API key from https://newsapi.org
 *                         Free tier: 100 requests/day
 *
 *   2. Hacker News API  → Y Combinator's tech community "top stories"
 *                         Requires: NOTHING — 100% public, no key, no auth
 *                         URL: https://hacker-news.firebaseio.com/v0
 *
 *   3. DEV.to API       → Developer blog posts and articles
 *                         Requires: NOTHING — public read API, no key needed
 *                         URL: https://dev.to/api/articles
 *
 *   4. GitHub Trending  → Recently starred JavaScript repositories
 *                         Requires: NOTHING — public GitHub Search API
 *                         URL: https://api.github.com/search/repositories
 *
 * TOGETHER THESE GIVE US:
 *   ✓ Breaking tech news  (NewsAPI)
 *   ✓ Developer community hot topics  (Hacker News)
 *   ✓ In-depth technical articles  (DEV.to)
 *   ✓ Trending open source projects  (GitHub)
 *
 * RESILIENCE:
 *   All four sources run in parallel via Promise.allSettled().
 *   If any individual source fails, the others still return results.
 * ============================================================
 */

import axios from 'axios';
import axiosRetry from 'axios-retry';
import { checkRateLimit } from '../middleware/rateLimiter.js';
import logger from '../utils/logger.js';
import env from '../config/validateEnv.js';

// ─── Configure automatic retry logic ─────────────────────────────────────────
//
// axiosRetry wraps axios: on network error or HTTP 429 (rate limited),
// it waits and retries automatically using exponential backoff.
//   Attempt 1 fails → wait ~100ms → retry
//   Attempt 2 fails → wait ~200ms → retry
//   Attempt 3 fails → wait ~400ms → give up and throw
axiosRetry(axios, {
  retries: 3,
  retryDelay: axiosRetry.exponentialDelay,
  retryCondition: (err) =>
    axiosRetry.isNetworkOrIdempotentRequestError(err) ||
    err.response?.status === 429,
});

// ─── SOURCE 1: NewsAPI ────────────────────────────────────────────────────────
//
// NewsAPI aggregates articles from thousands of news sources worldwide.
// The /v2/everything endpoint lets us search by keyword and sort by popularity.
// Free tier: 100 requests/day — plenty for our scheduler.
//
// Sign up at: https://newsapi.org/register (email only, instant approval)

/**
 * Fetches recent popular technology articles from NewsAPI.
 *
 * Query strategy: we search broadly (AI, ML, developer tools, Node.js)
 * so Claude has a good variety of topics to choose the best one from.
 *
 * @param {string} [query] - Custom search query (optional)
 * @returns {Promise<Array>} Normalized array of article objects
 */
async function fetchNewsAPITrends(
  query = 'artificial intelligence OR machine learning OR developer tools OR nodejs OR typescript'
) {
  // Step 1: Consume one rate-limit point for NewsAPI
  await checkRateLimit('newsapi');

  const response = await axios.get('https://newsapi.org/v2/everything', {
    params: {
      q: query,
      sortBy: 'popularity',   // Rank by social shares, not just recency
      language: 'en',
      pageSize: 10,           // Top 10 articles is enough for Claude to analyze
      // Only include articles published in the last 2 days — freshness matters
      from: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
        .toISOString()
        .split('T')[0],       // Format: YYYY-MM-DD
    },
    headers: {
      'X-Api-Key': env.NEWS_API_KEY, // NewsAPI uses a custom header for auth
    },
    timeout: 10_000, // Fail after 10 seconds rather than hanging
  });

  // Step 2: Normalize to our common shape
  // All sources return different field names — we unify them here
  // so Claude receives consistent data regardless of the source.
  return response.data.articles.map((article) => ({
    source: 'newsapi',
    title: article.title,
    description: article.description,
    url: article.url,
    publishedAt: article.publishedAt,
    sourceName: article.source?.name, // e.g. "TechCrunch", "Wired"
  }));
}

// ─── SOURCE 2: Hacker News (via Algolia Search API) ──────────────────────────
//
// The old Firebase URL (hacker-news.firebaseio.com) shows a sign-in page
// when opened in a browser, which is confusing — so we replaced it.
//
// Instead we use the Algolia HN Search API:
//   URL : https://hn.algolia.com/api/v1/search
//   Docs: https://hn.algolia.com/api
//
// WHY ALGOLIA IS BETTER HERE:
//   ✓ Single HTTP request → returns full story details (title, url, score)
//   ✓ No sign-in page — it's a plain JSON REST endpoint
//   ✓ No API key required — 100% public
//   ✓ Built-in search + tag filtering (we use tag:front_page for top stories)
//   ✓ Returns stories from the last 24 hours ranked by points
//
// The old Firebase approach needed 2 steps (fetch IDs → fetch each story).
// Algolia gives us everything in one call.

/**
 * Fetches today's top Hacker News stories via the Algolia Search API.
 *
 * Filter: tag:front_page → only stories that made it to the HN front page.
 * Sort  : by points (most upvoted first).
 * Window: last 24 hours (numericFilters created_at_i > yesterday).
 *
 * @param {number} [limit=8] - Number of stories to return
 * @returns {Promise<Array>} Normalized array of story objects
 */
async function fetchHackerNewsTrends(limit = 8) {
  // Calculate Unix timestamp for 24 hours ago
  // Algolia filters use Unix epoch seconds (not milliseconds)
  const oneDayAgoUnix = Math.floor((Date.now() - 24 * 60 * 60 * 1000) / 1000);

  const response = await axios.get('https://hn.algolia.com/api/v1/search', {
    params: {
      tags: 'front_page',                          // Only front-page stories
      numericFilters: `created_at_i>${oneDayAgoUnix}`, // Published in last 24h
      hitsPerPage: limit,                          // Number of results
    },
    timeout: 10_000,
  });

  // response.data.hits is the array of story objects
  // Each hit has: title, url, points, num_comments, created_at, objectID
  return response.data.hits
    .filter((hit) => hit.title) // Skip any malformed entries
    .map((hit) => ({
      source: 'hackernews',
      title: hit.title,
      description: hit.story_text
        ? hit.story_text.replace(/<[^>]+>/g, '').slice(0, 200) // Strip HTML, truncate
        : `${hit.points} points · ${hit.num_comments || 0} comments`,
      url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
      score: hit.points,
      comments: hit.num_comments || 0,
      publishedAt: hit.created_at, // Already ISO 8601 string
    }));
}

// ─── SOURCE 3: DEV.to API ─────────────────────────────────────────────────────
//
// DEV.to (dev.to) is a developer blogging platform with high-quality
// technical articles. Their API has a PUBLIC read endpoint — no key needed.
//
// The /articles endpoint returns articles sorted by:
//   - 'top'        → most reactions in the past `top_articles_filter` days
//   - 'rising'     → gaining traction right now
//   - 'latest'     → most recent
//   - 'relevant'   → personalised (requires auth)
//
// We use 'top' with a 7-day window to get the most engaging recent articles.

/**
 * Fetches top developer articles from DEV.to.
 *
 * @returns {Promise<Array>} Normalized array of article objects
 */
async function fetchDevToTrends() {
  const response = await axios.get('https://dev.to/api/articles', {
    params: {
      top: 7,         // Articles trending in the last 7 days
      per_page: 8,    // Fetch 8 articles
    },
    headers: {
      'User-Agent': 'LinkedInAIAgent/1.0', // DEV.to prefers a descriptive UA
    },
    timeout: 10_000,
  });

  return response.data.map((article) => ({
    source: 'devto',
    title: article.title,
    description: article.description,
    url: article.url,
    publishedAt: article.published_at,
    reactions: article.public_reactions_count, // "Likes" equivalent
    comments: article.comments_count,
    tags: article.tag_list, // e.g. ["javascript", "webdev", "tutorial"]
    readingTime: article.reading_time_minutes,
  }));
}

// ─── SOURCE 4: GitHub Trending ────────────────────────────────────────────────
//
// GitHub's Search API is fully public for read operations.
// We search for recently-active repositories with growing star counts.
// No authentication required — the public rate limit is 10 req/min,
// which is plenty for our use case (one fetch per scheduled run).

/**
 * Fetches recently trending GitHub repositories.
 *
 * Strategy: search for repos pushed in the last 7 days, sorted by stars.
 * This surfaces projects that are newly popular — not just historically famous ones.
 *
 * @returns {Promise<Array>} Normalized array of repository objects
 */
async function fetchGitHubTrending() {
  // Build the "7 days ago" date string for the query filter
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    .toISOString()
    .split('T')[0]; // Format: YYYY-MM-DD

  const response = await axios.get(
    'https://api.github.com/search/repositories',
    {
      params: {
        // Query: JavaScript repos that had a commit in the last 7 days
        q: `language:javascript pushed:>${sevenDaysAgo}`,
        sort: 'stars',       // Sort by star count (highest first)
        order: 'desc',
        per_page: 5,
      },
      headers: {
        Accept: 'application/vnd.github.v3+json', // Pin to API v3 for stability
      },
      timeout: 10_000,
    }
  );

  return response.data.items.map((repo) => ({
    source: 'github',
    title: repo.full_name,          // e.g. "vercel/next.js"
    description: repo.description,
    url: repo.html_url,
    stars: repo.stargazers_count,   // Total stars (popularity signal)
    language: repo.language,
    topics: repo.topics,            // e.g. ["react", "typescript", "framework"]
  }));
}

// ─── Main combined fetch ──────────────────────────────────────────────────────

/**
 * Fetches trending tech content from ALL four sources simultaneously.
 *
 * PARALLELISM: All four requests fire at the same time via Promise.allSettled().
 * Total wait time = max(NewsAPI, HN, DEV.to, GitHub) — not their sum.
 *
 * RESILIENCE: Promise.allSettled() (not Promise.all()) means:
 *   - If NewsAPI is down → HN, DEV.to, GitHub still return results
 *   - If GitHub rate-limits us → other three still work
 *   - The agent always gets SOME data to work with
 *
 * @param {string} [query] - Optional custom search query for NewsAPI
 * @returns {Promise<Array>} Combined array of trend objects from all sources
 */
export async function fetchTrendingTopics(query) {
  logger.info('🔍 Fetching trending topics from all sources (NewsAPI, HackerNews, DEV.to, GitHub)...');

  // Fire all four fetches simultaneously
  const [news, hn, devto, github] = await Promise.allSettled([
    fetchNewsAPITrends(query),   // NewsAPI (requires key)
    fetchHackerNewsTrends(),     // Hacker News (no auth)
    fetchDevToTrends(),          // DEV.to (no auth)
    fetchGitHubTrending(),       // GitHub (no auth)
  ]);

  // Log any sources that failed so we can investigate
  if (news.status   === 'rejected') logger.error('NewsAPI failed',      { error: news.reason?.message });
  if (hn.status     === 'rejected') logger.error('Hacker News failed',  { error: hn.reason?.message });
  if (devto.status  === 'rejected') logger.error('DEV.to failed',       { error: devto.reason?.message });
  if (github.status === 'rejected') logger.error('GitHub failed',       { error: github.reason?.message });

  // Collect results from sources that succeeded
  const results = [
    ...(news.status   === 'fulfilled' ? news.value   : []),
    ...(hn.status     === 'fulfilled' ? hn.value     : []),
    ...(devto.status  === 'fulfilled' ? devto.value  : []),
    ...(github.status === 'fulfilled' ? github.value : []),
  ];

  logger.info(`✅ Fetched ${results.length} trending items across all sources`);
  return results;
}

// ─── Tool Definition (Claude function calling schema) ────────────────────────
//
// This object is passed to the Anthropic API in the `tools` array.
// It tells Claude what the tool is called, what it does, and what
// arguments it accepts. Claude uses this metadata to decide when/how to call it.

export const trendSearchToolDefinition = {
  name: 'fetch_trending_topics',

  description:
    'Fetches the latest trending technology topics from four sources: ' +
    'NewsAPI (tech news articles), Hacker News (developer community hot topics), ' +
    'DEV.to (technical blog posts), and GitHub (trending open-source repositories). ' +
    'Returns a combined list ranked by recency and engagement. ' +
    'Call this FIRST before writing any LinkedIn post.',

  input_schema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'Optional custom search query for the NewsAPI source only. ' +
          'Supports Boolean operators: "kubernetes OR docker" or "AI AND security". ' +
          'If omitted, defaults to a broad AI/developer-tools search.',
      },
    },
    required: [], // No required fields — works perfectly with defaults
  },
};