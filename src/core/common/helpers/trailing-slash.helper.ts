/**
 * `value` without its trailing slashes.
 *
 * A loop, not `value.replace(/\/+$/, '')`: that regex backtracks once per slash of a run that does not end the string,
 * quadratic in its length, and a request path comes from an unauthenticated client (16,000 slashes blocked the event
 * loop for about 0.1 s on a current CPU, 30,000 for about 0.4 s; 11.47.1). Import-free, so any module can use it.
 */
export function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return value.slice(0, end);
}
