// Manage Amazon accounts from the command line (the "one step" to connect).
//
//   npx tsx src/accounts.ts list
//   npx tsx src/accounts.ts connect --partner Alex --label "Alex's Amazon" --seller-id A1XXXXXXXXXXXX
//        (then type the client id, client secret and refresh token when asked;
//         nothing you type is shown on screen, logged or saved in a file)
//   npx tsx src/accounts.ts rename --account 3 --label "Alex's Amazon UK"
//   npx tsx src/accounts.ts disconnect --account 3
//
// Needs DATABASE_URL. Keys go straight into Supabase Vault through
// public.connect_account(); this program never prints them.

import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { Db } from './db.ts';
import { redactor } from './redact.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Ask a question without echoing what is typed. */
async function askHidden(question: string): Promise<string> {
  let muted = false;
  const out = new Writable({ write(chunk, _enc, cb) { if (!muted) process.stdout.write(chunk); cb(); } });
  const rl = createInterface({ input: process.stdin, output: out, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer.trim()); });
    muted = true;
  });
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error('DATABASE_URL is not set. See .env.example.'); process.exit(2); }
  const cmd = process.argv[2];
  const db = await Db.connect(url);
  try {
    if (cmd === 'list') {
      const r = await db.query(`select id, label, partner_name, status, last_synced_at, last_error from public.v_accounts order by id`);
      console.table(r.rows);
    } else if (cmd === 'connect') {
      const partner = arg('--partner');
      const label = arg('--label');
      const sellerId = arg('--seller-id');
      if (!partner || !label || !sellerId) throw new Error('connect needs --partner <name or id> --label "<name>" --seller-id <Amazon seller id>');
      const p = await db.query<{ id: string }>(
        `select id from public.partners where id::text = $1 or lower(name) = lower($1)`, [partner]);
      if (p.rows.length !== 1) throw new Error(`No single partner matches "${partner}".`);
      const clientId = await askHidden('LWA client ID: ');
      const clientSecret = await askHidden('LWA client secret: ');
      const refreshToken = await askHidden('Refresh token: ');
      redactor.add(clientId, clientSecret, refreshToken);
      const r = await db.query<{ id: string }>('select public.connect_account($1, $2, $3, $4, $5, $6) as id',
        [p.rows[0]!.id, label, sellerId, clientId, clientSecret, refreshToken]);
      console.log(`Connected "${label}" as account ${r.rows[0]!.id}. Run the sync to load its data.`);
    } else if (cmd === 'rename') {
      const id = arg('--account'); const label = arg('--label');
      if (!id || !label) throw new Error('rename needs --account <id> --label "<new name>"');
      await db.query('select public.rename_account($1, $2)', [id, label]);
      console.log(`Account ${id} is now called "${label}".`);
    } else if (cmd === 'disconnect') {
      const id = arg('--account');
      if (!id) throw new Error('disconnect needs --account <id>');
      await db.query('select public.disconnect_account($1)', [id]);
      console.log(`Account ${id} disconnected: its Amazon keys were deleted; its history is kept.`);
    } else {
      console.log('Commands: list | connect | rename | disconnect  (see the top of src/accounts.ts or README.md)');
    }
  } finally {
    await db.close();
  }
}

main().catch((e) => { console.error(redactor.scrub(e)); process.exit(1); });
