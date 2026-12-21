// ADMIN TOOL (project owner / lead only): give one account's sync login a
// new password, safely, and show the DATABASE_URL to paste into that
// account's Railway service.
//
//   DATABASE_URL='<the project's MAIN postgres connection string>' \
//     npx tsx src/set-sync-password.ts --account 3
//
// Why this tool instead of typing ALTER ROLE ... PASSWORD '...' in the
// Supabase SQL editor: SQL statements can end up in database logs and
// query history. Here the password is made on YOUR computer and only a
// salted SCRAM-SHA-256 "verifier" (what Postgres stores anyway, and what
// psql's \password command sends) ever reaches the database. The password
// itself is printed once, on your screen only. It is never written to a
// file, a log, or the database.
//
// The login must already exist: run `select public.provision_sync_role(<id>);`
// once (README, "Setting up the three servers").

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import pg from 'pg';
import { redactor } from './redact.ts';
import { SYNC_LOGIN_RE } from './db.ts';

/** Postgres-compatible SCRAM-SHA-256 verifier: SCRAM-SHA-256$<iter>:<salt>$<StoredKey>:<ServerKey>. */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error('password must be printable ASCII (no SASLprep needed)');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** 32 random bytes, URL-safe (no characters that need %-encoding in a connection string). */
export function newPassword(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The connection string for the sync server: same host/port/database as
 * the admin one; user `<login>` or, on Supabase's pooler, `<login>.<project ref>`.
 */
export function syncUrlFrom(adminUrl: string, login: string, password: string): string {
  const u = new URL(adminUrl);
  const user = decodeURIComponent(u.username);
  const dot = user.indexOf('.');
  u.username = dot > 0 ? `${login}${user.slice(dot)}` : login;
  u.password = password;
  return u.toString();
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  const i = process.argv.indexOf('--account');
  const id = i >= 0 ? process.argv[i + 1] : undefined;
  if (!url || !id || !/^[1-9][0-9]*$/.test(id)) {
    console.error('Usage: DATABASE_URL=<main postgres connection string> npx tsx src/set-sync-password.ts --account <id>');
    process.exit(2);
  }
  redactor.add(decodeURIComponent(new URL(url).password));
  const client = new pg.Client({ connectionString: url, application_name: 'fba-tracker-admin' });
  await client.connect();
  try {
    const me = await client.query<{ login: string }>('select session_user::text as login');
    if (SYNC_LOGIN_RE.test(me.rows[0]!.login)) throw new Error('Use the MAIN (postgres) connection string here, not a sync login.');
    const r = await client.query<{ role_name: string; revoked_at: Date | null }>(
      'select role_name, revoked_at from public.sync_roles where account_id = $1', [Number(id)]);
    const row = r.rows[0];
    if (!row) throw new Error(`Account ${id} has no sync login yet. First run: select public.provision_sync_role(${id});`);
    if (row.revoked_at) throw new Error(`The sync login of account ${id} is switched off. Run select public.provision_sync_role(${id}); first.`);
    if (!SYNC_LOGIN_RE.test(row.role_name)) throw new Error('Unexpected login name in sync_roles.');
    const password = newPassword();
    redactor.add(password);
    // Utility statements take no bind parameters; the verifier is base64 + "$:" only, and is quoted anyway.
    await client.query(`alter role ${pg.escapeIdentifier(row.role_name)} with password ${pg.escapeLiteral(scramVerifier(password))}`);
    const out = syncUrlFrom(url, row.role_name, password);
    process.stdout.write([
      '',
      `New password set for ${row.role_name} (account ${id}). Only a SCRAM verifier was sent to the database.`,
      '',
      'Paste this as DATABASE_URL in THAT account\'s Railway service (Variables), then close this window.',
      'Do not put it in chat, e-mail or any file. Running this tool again makes a new one and the old one stops working.',
      '',
      `  ${out}`,
      `  SYNC_ACCOUNT_ID=${id}`,
      '',
    ].join('\n'));
  } finally {
    await client.end();
  }
}

if (process.argv[1] && /set-sync-password\.ts$/.test(process.argv[1])) {
  main().catch((e) => { console.error(redactor.scrub(e)); process.exit(1); });
}
