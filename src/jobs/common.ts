import type { Db, Job, SyncAccount } from '../db.ts';
import type { SpApiClient } from '../spapi/client.ts';

export interface JobContext {
  db: Db;
  client: SpApiClient;
  account: SyncAccount;
  now: Date;
  initialDays: number;
  log: (line: string) => void;
  /** wait (real timer in production, instant in tests); used while polling Amazon reports */
  sleep: (ms: number) => Promise<void>;
  /** called once the job knows its time window, so sync_runs records it */
  setWindow: (start: Date | null, end: Date | null) => Promise<void>;
}

export interface JobResult { rows: number; note?: string }

export type JobFn = (ctx: JobContext) => Promise<JobResult>;

export const MINUTE = 60_000;
export const DAY = 86_400_000;

/** Amazon requires window ends to be more than two minutes before the request. */
export function windowEnd(now: Date): Date { return new Date(now.getTime() - 3 * MINUTE); }

export function firstStart(now: Date, initialDays: number): Date { return new Date(now.getTime() - initialDays * DAY); }

export type { Job };
