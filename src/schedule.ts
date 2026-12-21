// How often the sync runs. Orders are read often (for the Live page);
// stock, money lines and payouts change slowly and are read less often.
// Both are settings. Owner's decision 2026-12-21: orders every 10 minutes
// (SYNC_EVERY_MINUTES, default 10; the older name SYNC_ORDERS_EVERY_MINUTES
// still works). Used by `--loop` (keep running) and, through
// otherJobsDue in run.ts, by a scheduled run (start, sync, exit).
//
// Jitter (spec 05, three servers): each server waits a random 0..
// SYNC_JITTER_SECONDS (default 90) before a run, so the three servers do
// not hit the database and Amazon at the very same second every time.
// Each account has its own Amazon rate limits, so this is not needed
// for the limits; it spreads load and avoids three identical timing
// patterns.
//
// Amazon's limits (API_NOTES.md): Orders searchOrders is about one request
// every 3 minutes sustained per account (burst 20), and the newest data it
// can return is 2 minutes old (lastUpdatedBefore must be at least 2 minutes
// in the past; the sync uses 3). So orders can never be truly "live":
// every 10 minutes is the chosen cadence (5 was the spec 04 default).
// Values below the minimums here are raised to them.

import type { Job } from './db.ts';

export interface ScheduleSettings { ordersEveryMinutes: number; otherEveryMinutes: number }

export const DEFAULT_SCHEDULE: ScheduleSettings = { ordersEveryMinutes: 10, otherEveryMinutes: 60 };
export const DEFAULT_JITTER_SECONDS = 90;
export const MAX_JITTER_SECONDS = 300;
export const MIN_ORDERS_MINUTES = 3;
export const MIN_OTHER_MINUTES = 15;

/** Reads SYNC_EVERY_MINUTES (or the older SYNC_ORDERS_EVERY_MINUTES) / SYNC_OTHER_EVERY_MINUTES; missing or nonsense -> default; too small -> the minimum. */
export function scheduleFromEnv(env: Record<string, string | undefined>): { settings: ScheduleSettings; notes: string[] } {
  const notes: string[] = [];
  const read = (name: string, def: number, min: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return def;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) { notes.push(`${name}="${raw}" is not a number of minutes; using ${def}.`); return def; }
    if (n < min) { notes.push(`${name}=${n} is below Amazon-safe minimum ${min}; using ${min}.`); return min; }
    return Math.round(n);
  };
  return {
    settings: {
      ordersEveryMinutes: (env.SYNC_EVERY_MINUTES ?? '').trim() !== ''
        ? read('SYNC_EVERY_MINUTES', DEFAULT_SCHEDULE.ordersEveryMinutes, MIN_ORDERS_MINUTES)
        : read('SYNC_ORDERS_EVERY_MINUTES', DEFAULT_SCHEDULE.ordersEveryMinutes, MIN_ORDERS_MINUTES),
      otherEveryMinutes: read('SYNC_OTHER_EVERY_MINUTES', DEFAULT_SCHEDULE.otherEveryMinutes, MIN_OTHER_MINUTES),
    },
    notes,
  };
}

export const ORDER_JOBS: Job[] = ['orders'];
export const ALL_JOBS: Job[] = ['orders', 'inventory', 'finances', 'payouts'];

/**
 * Which jobs are due now. The first round runs everything. Orders are due
 * when ordersEveryMinutes have passed since orders last started; the
 * other jobs when otherEveryMinutes have passed since they last started
 * (they always run together with orders).
 */
export function jobsDue(now: Date, last: { orders: Date | null; other: Date | null }, s: ScheduleSettings): Job[] {
  const passed = (d: Date | null, minutes: number) => d === null || now.getTime() - d.getTime() >= minutes * 60_000 - 1_000;
  if (passed(last.other, s.otherEveryMinutes)) return ALL_JOBS;
  if (passed(last.orders, s.ordersEveryMinutes)) return ORDER_JOBS;
  return [];
}

/** Milliseconds until the next job is due (at least 1 second). */
export function msUntilNext(now: Date, last: { orders: Date | null; other: Date | null }, s: ScheduleSettings): number {
  const due = (d: Date | null, minutes: number) => (d === null ? now.getTime() : d.getTime() + minutes * 60_000);
  const next = Math.min(due(last.orders, s.ordersEveryMinutes), due(last.other, s.otherEveryMinutes));
  return Math.max(1_000, next - now.getTime());
}

/**
 * SYNC_JITTER_SECONDS: 0 switches jitter off; missing or nonsense -> 90;
 * capped at 300 and at a quarter of the orders interval, so a run is never
 * pushed anywhere near the next one.
 */
export function jitterFromEnv(env: Record<string, string | undefined>, s: ScheduleSettings): { jitterSeconds: number; notes: string[] } {
  const notes: string[] = [];
  const cap = Math.min(MAX_JITTER_SECONDS, Math.floor((s.ordersEveryMinutes * 60) / 4));
  const raw = env.SYNC_JITTER_SECONDS;
  let n = DEFAULT_JITTER_SECONDS;
  if (raw !== undefined && raw.trim() !== '') {
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0) notes.push(`SYNC_JITTER_SECONDS="${raw}" is not a number of seconds; using ${DEFAULT_JITTER_SECONDS}.`);
    else n = Math.round(v);
  }
  if (n > cap) { notes.push(`SYNC_JITTER_SECONDS=${n} is more than ${cap} (a quarter of the interval, at most ${MAX_JITTER_SECONDS}); using ${cap}.`); n = cap; }
  return { jitterSeconds: n, notes };
}

/** A random wait of 0 .. jitterSeconds (whole milliseconds). `rand` is injectable for tests. */
export function jitterMs(jitterSeconds: number, rand: () => number = Math.random): number {
  if (jitterSeconds <= 0) return 0;
  const r = Math.min(Math.max(rand(), 0), 0.999999);
  return Math.floor(r * jitterSeconds * 1000);
}
