// Runs the sync for every connected Amazon account (and accounts in
// 'error', which keep their keys and are retried). For each account:
// read its keys with get_account_credentials, run orders, inventory,
// finances and payouts from their saved cursors, log each job in
// sync_runs, then set last_synced_at (all jobs ok) or status 'error' +
// last_error. One account failing never stops the others.
//
// Store rating (spec 05): with includeReports (the command line always
// sets it) two REPORT jobs also run, account_health and feedback, each at
// most once per REPORT_EVERY_HOURS per account. A report job that fails is
// logged in sync_runs (with a plain-English message) but does NOT put the
// account into 'error' and does not stop the other jobs: orders, stock
// and money matter more than the rating.
//
// Buy Box: with includeReports, once an hour, after the reports. It keeps its
// own record (amz_buy_box_checks) and, like the reports, never puts the
// account into 'error'.
//
// Usage (spec 05: one server per Amazon account):
//   DATABASE_URL=<that account's own login> SYNC_ACCOUNT_ID=<id> npx tsx src/run.ts          # once, then exit (scheduled / cron)
//   DATABASE_URL=<that account's own login> SYNC_ACCOUNT_ID=<id> npx tsx src/run.ts --loop   # keep running
//   SYNC_EVERY_MINUTES (default 10), SYNC_OTHER_EVERY_MINUTES (default 60),
//   SYNC_JITTER_SECONDS (default 90): see src/schedule.ts. A once-run reads
//   orders every time and stock/money/payouts when they are due (the
//   database remembers); --all-jobs forces everything.
// Local tests / demo only (old all-accounts mode, service_role):
//   SYNC_DEV_ALL_ACCOUNTS=1 DATABASE_URL=... npx tsx src/run.ts --fixtures fixtures [--now 2027-03-31T12:00:00Z] [--account <id>]
// The rules for refusing to start are in src/config.ts.

import { pathToFileURL } from 'node:url';
import { Db, StartupStop, type Job, type SyncAccount } from './db.ts';
import { readConfig, type WorkerConfig } from './config.ts';
import { AuthError, FetchTransport, SpApiClient } from './spapi/client.ts';
import type { HttpTransport } from './spapi/types.ts';
import { FixtureTransport } from './fixtures.ts';
import { makeLogger, redactor } from './redact.ts';
import type { JobFn } from './jobs/common.ts';
import { syncOrders } from './jobs/orders.ts';
import { syncInventory } from './jobs/inventory.ts';
import { syncFinances } from './jobs/finances.ts';
import { syncPayouts } from './jobs/payouts.ts';
import { REPORT_EVERY_HOURS, syncAccountHealth, syncFeedback } from './jobs/reports.ts';
import { BUY_BOX_EVERY_MINUTES, syncBuyBox } from './jobs/buyBox.ts';
import { ALL_JOBS, jitterFromEnv, jitterMs, jobsDue, msUntilNext, ORDER_JOBS, scheduleFromEnv, type ScheduleSettings } from './schedule.ts';

export const JOBS: Array<[Job, JobFn]> = [
  ['orders', syncOrders],
  ['inventory', syncInventory],
  ['finances', syncFinances],
  ['payouts', syncPayouts],
];

/** Daily report jobs (store rating). Failures here never mark the account as 'error'. */
export const REPORT_JOBS: Array<[Job, JobFn]> = [
  ['account_health', syncAccountHealth],
  ['feedback', syncFeedback],
];

export interface SyncOptions {
  db: Db;
  transport: HttpTransport;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  initialDays?: number;
  onlyAccountId?: number;
  /** run only these jobs (default: all four) */
  jobs?: Job[];
  /** also run the daily report jobs (account_health, feedback) when due; default false */
  includeReports?: boolean;
}

export interface AccountOutcome { accountId: number; label: string; ok: boolean; error?: string; jobs: Record<string, { ok: boolean; rows: number }> }

export async function syncAll(opts: SyncOptions): Promise<AccountOutcome[]> {
  const log = makeLogger(opts.log);
  const nowFn = opts.now ?? (() => new Date());
  const accounts = await opts.db.syncableAccounts(opts.onlyAccountId);
  log(`Syncing ${accounts.length} account(s)`);
  const outcomes: AccountOutcome[] = [];
  for (const account of accounts) {
    outcomes.push(await syncAccount(opts, account, nowFn(), log));
  }
  return outcomes;
}

async function syncAccount(opts: SyncOptions, account: SyncAccount, now: Date, log: (l: string) => void): Promise<AccountOutcome> {
  const { db } = opts;
  const outcome: AccountOutcome = { accountId: account.id, label: account.label, ok: true, jobs: {} };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  log(`Account ${account.id} "${account.label}"`);

  let client: SpApiClient | undefined;
  let fatal: string | undefined;     // a failure that makes the remaining jobs pointless (keys refused)
  try {
    const creds = await db.credentials(account.id);
    client = new SpApiClient({
      transport: opts.transport, credentials: creds, region: account.region,
      sleep: opts.sleep, nowMs: () => now.getTime(), log,
    });
  } catch (e) {
    fatal = `Could not load this account's stored keys: ${redactor.scrub(e)}`;
  }

  for (const [job, fn] of JOBS.filter(([j]) => !opts.jobs || opts.jobs.includes(j))) {
    const runId = await db.startRun(account.id, job, null, null);
    if (fatal || !client) {
      const msg = `Skipped: ${fatal}`;
      await db.finishRun(runId, 'error', 0, msg);
      outcome.jobs[job] = { ok: false, rows: 0 };
      continue;
    }
    try {
      const result = await fn({
        db, client, account, now, initialDays: opts.initialDays ?? 90, log, sleep,
        setWindow: (s, e) => db.updateRunWindow(runId, s, e),
      });
      await db.finishRun(runId, 'ok', result.rows, null);
      outcome.jobs[job] = { ok: true, rows: result.rows };
      log(`  ${job}: ok, ${result.rows} rows changed${result.note ? ` (${result.note})` : ''}`);
    } catch (e) {
      const msg = redactor.scrub(e);
      await db.finishRun(runId, 'error', 0, msg);
      outcome.jobs[job] = { ok: false, rows: 0 };
      outcome.ok = false;
      outcome.error = outcome.error ?? msg;
      log(`  ${job}: ERROR ${msg}`);
      if (e instanceof AuthError) fatal = msg;
    }
  }

  if (opts.includeReports && !fatal && client) {
    for (const [job, fn] of REPORT_JOBS) {
      const last = await db.lastReportRunAt(account.id, job);
      if (last && now.getTime() - last.getTime() < REPORT_EVERY_HOURS * 3_600_000) {
        log(`  ${job}: not due (last asked ${last.toISOString()}; once every ${REPORT_EVERY_HOURS} h)`);
        continue;
      }
      const runId = await db.startRun(account.id, job, null, now);
      try {
        const result = await fn({
          db, client, account, now, initialDays: opts.initialDays ?? 90, log, sleep,
          setWindow: (s, e) => db.updateRunWindow(runId, s, e),
        });
        await db.finishRun(runId, 'ok', result.rows, null);
        outcome.jobs[job] = { ok: true, rows: result.rows };
        log(`  ${job}: ok, ${result.rows} rows changed${result.note ? ` (${result.note})` : ''}`);
      } catch (e) {
        const msg = redactor.scrub(e);
        await db.finishRun(runId, 'error', 0, msg);
        outcome.jobs[job] = { ok: false, rows: 0 };
        log(`  ${job}: ERROR ${msg} (the account stays connected; the rating will be retried tomorrow)`);
      }
    }
    if (await db.buyBoxDue(account.id, BUY_BOX_EVERY_MINUTES, now)) {
      await db.startBuyBoxCheck(account.id, now);
      try {
        const result = await syncBuyBox({ db, client, account, now, initialDays: opts.initialDays ?? 90, log, sleep, setWindow: async () => {} });
        await db.finishBuyBoxCheck(account.id, now, null);
        outcome.jobs.buy_box = { ok: true, rows: result.rows };
        log(`  buy_box: ok, ${result.note}`);
      } catch (e) {
        const msg = redactor.scrub(e);
        await db.finishBuyBoxCheck(account.id, now, msg);
        outcome.jobs.buy_box = { ok: false, rows: 0 };
        log(`  buy_box: ERROR ${msg} (the account stays connected; tried again in an hour)`);
      }
    }
  }

  if (fatal) { outcome.ok = false; outcome.error = outcome.error ?? fatal; }
  if (outcome.ok) {
    await db.markAccountOk(account.id, now);
  } else {
    await db.markAccountError(account.id, outcome.error ?? 'Unknown error');
  }
  log(`  => ${outcome.ok ? 'connected, synced' : `status error: ${outcome.error}`}`);
  return outcome;
}

// ---------------- command line ----------------
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export async function openDb(cfg: WorkerConfig): Promise<Db> {
  return cfg.mode === 'one-account' ? Db.connectAccount(cfg.databaseUrl, cfg.accountId) : Db.connect(cfg.databaseUrl);
}

/**
 * A scheduled run (start, sync, exit) keeps no memory between runs, so the
 * database says what is due: orders every run; stock, money and payouts
 * when inventory has not started for this account in otherEveryMinutes.
 */
export async function jobsForScheduledRun(db: Db, accountId: number, s: ScheduleSettings): Promise<Job[]> {
  return (await db.jobDue(accountId, 'inventory', s.otherEveryMinutes)) ? ALL_JOBS : ORDER_JOBS;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  let cfg: WorkerConfig;
  try {
    cfg = readConfig(process.env, process.argv);
  } catch (e) {
    if (e instanceof StartupStop) { (e.exitCode ? console.error : console.log)(e.message); process.exit(e.exitCode); }
    throw e;
  }
  for (const n of cfg.notes) console.log(n);
  const fixtures = arg('--fixtures');
  const nowArg = arg('--now');
  if (nowArg && !fixtures) {
    console.error('--now can only be used with --fixtures.');
    process.exit(2);
  }
  const initialDays = Number(process.env.SYNC_INITIAL_DAYS ?? '90');
  const transport = fixtures ? new FixtureTransport(fixtures) : new FetchTransport();
  const base = {
    transport,
    now: nowArg ? () => new Date(nowArg) : undefined,
    sleep: fixtures ? async () => {} : undefined,
    initialDays: Number.isFinite(initialDays) && initialDays > 0 ? initialDays : 90,
    onlyAccountId: cfg.mode === 'one-account' ? cfg.accountId : cfg.onlyAccountId,
  };
  const { settings, notes } = scheduleFromEnv(process.env);
  const jitter = jitterFromEnv(process.env, settings);
  for (const n of [...notes, ...jitter.notes]) console.log(n);
  const jitterSeconds = fixtures ? 0 : jitter.jitterSeconds;
  const who = cfg.mode === 'one-account' ? `account ${cfg.accountId} only` : 'ALL accounts (dev mode)';

  // Opening the database can end the run on purpose (wrong login, not linked yet): say why, exit with its code.
  const open = async (): Promise<Db | null> => {
    try {
      return await openDb(cfg);
    } catch (e) {
      if (e instanceof StartupStop) {
        (e.exitCode ? console.error : console.log)(e.message);
        process.exitCode = e.exitCode;
        return null;
      }
      throw e;
    }
  };

  if (process.argv.includes('--loop')) {
    if (nowArg) { console.error('--loop cannot be used with --now.'); process.exit(2); }
    console.log(`Running until stopped (${who}): orders every ${settings.ordersEveryMinutes} min, stock/money/payouts every ${settings.otherEveryMinutes} min, plus a random 0-${jitterSeconds} s wait each time.`);
    let stopping = false;
    let wake: (() => void) | null = null;
    const stop = () => { stopping = true; wake?.(); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    const pause = (ms: number) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => { clearTimeout(timer); resolve(); };   // Ctrl+C / SIGTERM: stop at once, not after the wait
      if (stopping) wake();
    });
    await pause(jitterMs(jitterSeconds));
    const last = { orders: null as Date | null, other: null as Date | null };
    while (!stopping) {
      const now = new Date();
      const jobs = jobsDue(now, last, settings);
      if (jobs.length) {
        last.orders = now;
        if (jobs.length > 1) last.other = now;
        let db: Db | null = null;
        try {
          db = await open();
          if (!db) return;   // refused or nothing to do: the reason is printed; stop
          // reports ride along with the slower round; each runs at most once a day per account
          const outcomes = await syncAll({ db, ...base, jobs, includeReports: jobs.length > 1 });
          const failed = outcomes.filter((o) => !o.ok).length;
          console.log(`${now.toISOString()} ${jobs.join(', ')}: ${outcomes.length - failed} account(s) ok, ${failed} with errors.`);
        } catch (e) {
          console.error(`${now.toISOString()} round failed: ${redactor.scrub(e)}`);   // the next round tries again
        } finally {
          await db?.close().catch(() => {});
        }
      }
      await pause(msUntilNext(new Date(), last, settings) + jitterMs(jitterSeconds));
    }
    console.log('Stopped.');
    return;
  }

  // Run once and exit (what a scheduled / cron service does).
  if (jitterSeconds > 0) await realSleep(jitterMs(jitterSeconds));
  const db = await open();
  if (!db) return;
  try {
    const jobs = cfg.mode === 'one-account' && !process.argv.includes('--all-jobs')
      ? await jobsForScheduledRun(db, cfg.accountId, settings) : undefined;
    const outcomes = await syncAll({ db, ...base, jobs, includeReports: true });
    if (cfg.mode === 'one-account' && outcomes.length === 0) {
      console.log(`Account ${cfg.accountId} is not connected (no Amazon keys stored). Nothing to do.`);
      process.exitCode = 0;
      return;
    }
    const failed = outcomes.filter((o) => !o.ok).length;
    console.log(`Done (${who}${jobs ? `; ${jobs.join(', ')}` : ''}): ${outcomes.length - failed} account(s) ok, ${failed} with errors.`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    await db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(`Sync failed: ${redactor.scrub(e)}`);
    process.exit(1);
  });
}
