const UPTIME_UNITS: Record<string, number> = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };

/** RouterOS uptime ("1w2d03:04:05" or "1w2d3h4m5s") -> seconds. Unparseable input -> 0. */
export function parseUptimeSeconds(uptime?: string): number {
  if (!uptime) return 0;
  let total = 0;
  let rest = uptime.trim();
  const clock = rest.match(/(\d+):(\d+):(\d+)$/);
  if (clock) {
    total += +clock[1] * 3600 + +clock[2] * 60 + +clock[3];
    rest = rest.slice(0, clock.index);
  }
  for (const [, n, unit] of rest.matchAll(/(\d+)([wdhms])/g)) total += +n * UPTIME_UNITS[unit];
  return total;
}
