const WINDOW_MS = 60_000;
const MAX_KEYS = 10_000;

/**
 * Limits sign-in attempts per key. An attempt counts when it starts, so parallel guesses cannot slip through.
 * ponytail: kept in memory, each API process counts on its own; move it to the database when running several.
 */
export class LoginThrottle {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();

  /** Seconds to wait, or 0 when the attempt may go ahead. */
  take(key: string, limit: number, now: number = Date.now()): number {
    const entry = this.attempts.get(key);
    if (!entry || entry.resetAt <= now) {
      if (this.attempts.size >= MAX_KEYS) this.prune(now);
      this.attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
      return 0;
    }
    if (entry.count >= limit) return Math.ceil((entry.resetAt - now) / 1000);
    entry.count++;
    return 0;
  }

  clear(key: string): void {
    this.attempts.delete(key);
  }

  private prune(now: number): void {
    for (const [key, entry] of this.attempts) {
      if (entry.resetAt <= now) this.attempts.delete(key);
    }
    // Still full: drop the oldest keys, a Map iterates in insertion order.
    for (const key of this.attempts.keys()) {
      if (this.attempts.size < MAX_KEYS) break;
      this.attempts.delete(key);
    }
  }
}
