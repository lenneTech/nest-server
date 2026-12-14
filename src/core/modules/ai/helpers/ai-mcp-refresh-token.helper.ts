import { AI_MCP_REFRESH_TOKEN_IDLE_DAYS } from '../core-ai.constants.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What `ai.mcp.refreshTokenIdleDays` resolves to: the idle lifetime in ms (`0` = unlimited) and whether it was invalid. */
export interface McpRefreshTokenIdleLifetime {
  /** How long a refresh token may lie unused before it is refused, in ms; `0` for no limit. */
  idleMs: number;
  /** The configured value could not be read and the default applies. */
  invalid: boolean;
}

/**
 * Resolves `ai.mcp.refreshTokenIdleDays` (12.19.0): how many days an MCP OAuth refresh token may lie unused before the
 * token endpoint refuses it (`invalid_grant`) and the client signs in again.
 *
 * A refresh token is a long-lived credential; before 12.19.0 it never expired, so a token a client stopped using (an
 * uninstalled connector, a lost laptop) kept working for good. The knob follows the "Family C" rule of
 * `.claude/rules/configurable-features.md`: unset → {@link AI_MCP_REFRESH_TOKEN_IDLE_DAYS}; a positive number (or a
 * numeric string, as `NEST_SERVER_CONFIG` may carry) → that many days; `0` or `false` → never expires, the explicit
 * opt-out; anything else (negative, `NaN`, `''`, a word) → the default, never "unlimited" — a typo must not be what
 * switches the expiry of a credential off.
 */
export function resolveMcpRefreshTokenIdleLifetime(value: unknown): McpRefreshTokenIdleLifetime {
  const fallback = { idleMs: AI_MCP_REFRESH_TOKEN_IDLE_DAYS * DAY_MS, invalid: false };
  if (value === undefined || value === null) {
    return fallback;
  }
  if (value === false || value === 0) {
    return { idleMs: 0, invalid: false };
  }
  // `Number('')` is 0: an empty string must be rejected before the coercion, or it would read as the opt-out
  const days =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (days === 0) {
    return { idleMs: 0, invalid: false };
  }
  if (!Number.isFinite(days) || days < 0) {
    return { ...fallback, invalid: true };
  }
  return { idleMs: Math.round(days * DAY_MS), invalid: false };
}
