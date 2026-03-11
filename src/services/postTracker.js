/**
 * ============================================================
 * FILE: src/services/postTracker.js
 * PURPOSE: Track daily post count to enforce the MAX_POSTS_PER_DAY limit
 * ============================================================
 *
 * WHY THIS EXISTS:
 *   LinkedIn's API doesn't prevent you from posting 100 times in a day —
 *   but doing so would likely get your account flagged as spam.
 *   This service tracks how many posts we've made today and refuses
 *   to proceed if we've hit the configured daily maximum.
 *
 * STORAGE STRATEGY:
 *   We use a simple JSON file (data/post-tracker.json) for persistence.
 *   The file stores: { "date": "2025-01-15", "count": 2 }
 *
 *   When a new day begins, the date won't match, so the count resets to 0.
 *   This means the file never grows — it always contains exactly one object.
 *
 * PRODUCTION NOTE:
 *   For multi-instance deployments (multiple servers running the agent),
 *   replace this with a Redis counter or a database row to avoid race conditions.
 *   File-based storage is only safe when a single process runs the agent.
 *
 * USAGE:
 *   const tracker = new PostTracker();
 *   const count = await tracker.getTodayCount();   // → 1
 *   if (count < MAX_POSTS_PER_DAY) {
 *     await doPost();
 *     await tracker.incrementTodayCount();         // → 2
 *   }
 * ============================================================
 */

import fs from 'fs/promises';   // Promise-based file system API (no callbacks)
import path from 'path';
import { fileURLToPath } from 'url';
import logger from '../utils/logger.js';

// Resolve paths relative to this file's location
// ES modules don't have __dirname natively, so we derive it from import.meta.url
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// data/ directory lives at the project root (two levels up from src/services/)
const DATA_DIR      = path.join(__dirname, '../../data');
const TRACKER_FILE  = path.join(DATA_DIR, 'post-tracker.json');

/**
 * PostTracker manages the daily post count using a JSON file.
 *
 * Uses a class so each caller creates its own instance,
 * making it easy to swap with a database-backed version later.
 */
export class PostTracker {

  /**
   * Ensures the data directory and tracker file exist.
   * Called before every read/write operation.
   *
   * fs.mkdir with recursive:true is idempotent — safe to call even if
   * the directory already exists (won't throw "EEXIST").
   *
   * @private
   */
  async #ensureFile() {
    // Create the data/ directory if it doesn't exist
    await fs.mkdir(DATA_DIR, { recursive: true });

    try {
      // Check if the tracker file exists by trying to access it
      // fs.access() throws if the file doesn't exist
      await fs.access(TRACKER_FILE);
    } catch {
      // File doesn't exist → create it with a blank initial state
      // date: '' ensures that the first call to getTodayCount() returns 0
      await fs.writeFile(
        TRACKER_FILE,
        JSON.stringify({ date: '', count: 0 }, null, 2)
      );
      logger.debug('Post tracker file initialized');
    }
  }

  /**
   * Reads and parses the tracker JSON file.
   *
   * @private
   * @returns {Promise<{date: string, count: number}>} The tracker state
   */
  async #read() {
    await this.#ensureFile(); // Always ensure file exists before reading
    const raw = await fs.readFile(TRACKER_FILE, 'utf8');
    return JSON.parse(raw);
  }

  /**
   * Writes new tracker state to the JSON file.
   *
   * Using JSON.stringify with null, 2 makes the file human-readable
   * (indented), which is nice for debugging.
   *
   * @private
   * @param {{date: string, count: number}} data - New state to write
   */
  async #write(data) {
    await fs.writeFile(TRACKER_FILE, JSON.stringify(data, null, 2));
  }

  /**
   * Returns the number of posts made today.
   *
   * Compares the stored date against today's date in YYYY-MM-DD format.
   * If the dates don't match (new day), returns 0 without modifying the file.
   * The file is updated on the next increment call.
   *
   * @returns {Promise<number>} Number of posts made today (0 if new day)
   */
  async getTodayCount() {
    const today = new Date().toISOString().split('T')[0]; // "2025-01-15"
    const data = await this.#read();

    // If the stored date isn't today, the counter effectively resets.
    // We return 0 here but don't write to the file — that happens in increment().
    if (data.date !== today) {
      logger.debug(`New day detected (${today}). Post count reset.`);
      return 0;
    }

    return data.count;
  }

  /**
   * Increments the post count for today.
   *
   * If the stored date is different from today (new day), resets count to 1.
   * If the dates match, increments the existing count.
   *
   * @returns {Promise<void>}
   */
  async incrementTodayCount() {
    const today = new Date().toISOString().split('T')[0];
    const data = await this.#read();

    if (data.date !== today) {
      // It's a new day — reset the counter starting at 1 for this post
      await this.#write({ date: today, count: 1 });
      logger.info(`Post tracker reset for new day: ${today}. Count: 1`);
    } else {
      // Same day — increment the existing count
      const newCount = data.count + 1;
      await this.#write({ date: today, count: newCount });
      logger.info(`Post tracker updated for ${today}. Count: ${newCount}`);
    }
  }

  /**
   * Resets the tracker to zero.
   *
   * Used in tests to ensure a clean state between test runs.
   * Setting date to '' means getTodayCount() will return 0 next call.
   *
   * @returns {Promise<void>}
   */
  async resetForTesting() {
    await this.#write({ date: '', count: 0 });
    logger.debug('Post tracker reset for testing');
  }
}
