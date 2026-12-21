// Start-up settings for the sync (spec 05: one server per Amazon account).
// Pure: reads only the environment and command line it is given, so the
// refusal rules are unit tested (test/config.test.ts).
//
// Normal mode, one account:
//   DATABASE_URL     that account's OWN database login (sync_account_<id>,
//                    migration 0011), through Supabase's session pooler
//   SYNC_ACCOUNT_ID  that account's id (exactly one number). The database
//                    decides which account a login belongs to; this is a
//                    cross-check, so a typo makes the server refuse to start
//                    rather than touch anything.
// Old all-accounts mode (service_role sees every account): ONLY with
//   SYNC_DEV_ALL_ACCOUNTS=1, for local tests, the fixture demo and admin use.

import { StartupStop, SYNC_LOGIN_RE } from './db.ts';

export type WorkerConfig =
  | { mode: 'one-account'; databaseUrl: string; accountId: number; notes: string[] }
  | { mode: 'all-accounts'; databaseUrl: string; onlyAccountId?: number; notes: string[] };

/** Environment variables that mean "this server holds an admin secret": never on a per-account server. */
export const ADMIN_SECRET_VARS = ['SUPABASE_SERVICE_ROLE_KEY', 'SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_DB_PASSWORD'];

function argOf(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** The user name in a connection string, without Supabase's ".<project ref>" pooler suffix. */
export function loginOf(databaseUrl: string): string | null {
  try {
    const u = decodeURIComponent(new URL(databaseUrl).username);
    if (!u) return null;
    const dot = u.indexOf('.');
    return dot > 0 ? u.slice(0, dot) : u;
  } catch {
    return null;
  }
}

const isOneId = (v: string): boolean => /^[1-9][0-9]{0,17}$/.test(v.trim());

export function readConfig(env: Record<string, string | undefined>, argv: string[]): WorkerConfig {
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new StartupStop('DATABASE_URL is not set. See .env.example.', 2);
  const notes: string[] = [];
  const accountArg = argOf(argv, '--account');
  const dev = env.SYNC_DEV_ALL_ACCOUNTS?.trim();
  const rawId = env.SYNC_ACCOUNT_ID;

  if (dev !== undefined && dev !== '' && dev !== '0') {
    if (dev !== '1') throw new StartupStop('SYNC_DEV_ALL_ACCOUNTS must be 1 (or not set).', 2);
    if (rawId !== undefined && rawId.trim() !== '') {
      throw new StartupStop('SYNC_DEV_ALL_ACCOUNTS=1 and SYNC_ACCOUNT_ID are both set; choose one. Refusing to start.', 2);
    }
    if (accountArg !== undefined && !isOneId(accountArg)) throw new StartupStop('--account takes exactly one account id.', 2);
    notes.push('SYNC_DEV_ALL_ACCOUNTS=1: old all-accounts mode (service_role). For local tests and demos only; never on a hosted server.');
    return { mode: 'all-accounts', databaseUrl: url, onlyAccountId: accountArg ? Number(accountArg) : undefined, notes };
  }

  if (rawId === undefined || rawId.trim() === '') {
    throw new StartupStop('SYNC_ACCOUNT_ID is not set. Each sync server serves exactly one Amazon account: set SYNC_ACCOUNT_ID to that account\'s number. Refusing to start.', 2);
  }
  if (!isOneId(rawId)) {
    throw new StartupStop(`SYNC_ACCOUNT_ID must be exactly one account number (got "${rawId.trim().slice(0, 40)}"). One server serves one account. Refusing to start.`, 2);
  }
  const accountId = Number(rawId.trim());
  if (accountArg !== undefined && accountArg.trim() !== String(accountId)) {
    throw new StartupStop(`--account ${accountArg} does not match SYNC_ACCOUNT_ID=${accountId}. One server serves one account. Refusing to start.`, 2);
  }
  const admin = ADMIN_SECRET_VARS.filter((k) => (env[k] ?? '').trim() !== '');
  if (admin.length) {
    throw new StartupStop(`${admin.join(', ')} is set on this server. A per-account sync server must hold only its own database login; remove it. Refusing to start.`, 2);
  }
  const login = loginOf(url);
  if (login === null) throw new StartupStop('DATABASE_URL has no user name. Refusing to start.', 2);
  const m = SYNC_LOGIN_RE.exec(login);
  if (!m) {
    throw new StartupStop(
      `DATABASE_URL logs in as "${login}", not as a per-account sync login (sync_account_<id>). ` +
      'A sync server must never hold the main/admin login. Refusing to start. (Local tests only: SYNC_DEV_ALL_ACCOUNTS=1.)', 2);
  }
  if (Number(m[1]) !== accountId) {
    throw new StartupStop(`DATABASE_URL is the login for account ${m[1]} but SYNC_ACCOUNT_ID is ${accountId}. Refusing to start.`, 2);
  }
  return { mode: 'one-account', databaseUrl: url, accountId, notes };
}
