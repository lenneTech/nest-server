/**
 * `value` without its trailing slashes.
 *
 * A loop, not `value.replace(/\/+$/, '')`: that regex backtracks once per slash of a run that does not end the string,
 * quadratic in its length, and a request path comes from an unauthenticated client (16,000 slashes blocked the event
 * loop for 0.1 to 0.7 s depending on the Node.js version, 12.16.1). Import-free, so any module can use it.
 */
export function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return value.slice(0, end);
}
