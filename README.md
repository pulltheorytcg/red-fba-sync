# RED FBA sync server

A small scheduled job that reads one Amazon seller account (orders, stock, fees, payouts, who has the Buy Box) and writes it to a database. It is read-only towards Amazon: it never changes listings, prices or stock.

One server serves exactly one account. It needs two settings, pasted into the host's Variables screen and never committed anywhere:

- `DATABASE_URL`: that account's own database login
- `SYNC_ACCOUNT_ID`: that account's number

It refuses to start without them, or if given an admin key. Run once and exit: `npm start` (suited to a cron schedule such as `*/10 * * * *`). See `.env.example` for the optional settings.

No keys, passwords or account details are stored in this repository.
