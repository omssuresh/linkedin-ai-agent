// tests/integration/agentCycle.test.js
/**
 * Integration test for the agent cycle.
 * Uses real Claude API but mocks LinkedIn and News APIs.
 *
 * Run with: NODE_ENV=test node --experimental-vm-modules node_modules/.bin/jest tests/integration
 */

import { jest } from '@jest/globals';

// Mock external services
jest.mock('../../src/tools/trendSearchTool.js', () => ({
  fetchTrendingTopics: jest.fn().mockResolvedValue([
    {
      source: 'newsapi',
      title: 'Node.js 22 Released With New Features',
      description: 'The latest Node.js version ships with native TypeScript support',
      url: 'https://example.com/nodejs-22',
      publishedAt: new Date().toISOString(),
    },
  ]),
  trendSearchToolDefinition: {
    name: 'fetch_trending_topics',
    description: 'Fetch trending topics',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
}));

jest.mock('../../src/tools/linkedinPostTool.js', () => ({
  postToLinkedIn: jest.fn().mockResolvedValue({ id: 'test-post-id', status: 'DRY_RUN' }),
  verifyLinkedInToken: jest.fn().mockResolvedValue(true),
  linkedinPostToolDefinition: {
    name: 'post_to_linkedin',
    description: 'Post to LinkedIn',
    input_schema: {
      type: 'object',
      properties: { content: { type: 'string' }, dryRun: { type: 'boolean' } },
      required: ['content'],
    },
  },
}));

describe('Agent Cycle Integration', () => {
  test('completes a dry run cycle without errors', async () => {
    const { runAgentCycle } = await import('../../src/agents/orchestrator.js');
    const result = await runAgentCycle({ dryRun: true });
    expect(result.success).toBe(true);
    expect(result.dryRun).toBe(true);
  }, 60_000); // Allow 60s for Claude API call
});
