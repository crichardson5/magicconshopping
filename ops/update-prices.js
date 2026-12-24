// Server-only entry point. Use a dedicated restricted Postgres connection.
import { Client } from 'pg';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { updatePrices } from '../modules/pricing.js';

export async function runNightly(client, request) {
  // Session lock requires a direct or session-mode connection.
  const lock = await client.query('select pg_try_advisory_lock(38922342) as acquired');
  if (!lock.rows[0].acquired) return { busy: true };
  try {
    const { rows } = await client.query('select * from wishclaw_prices.candidates()');
    return await updatePrices(rows, {
      request,
      async save(card, { price }) {
        const result = await client.query('select wishclaw_prices.quote($1,$2,$3,$4,$5) as saved', [
          card.id,
          card.list_id,
          card.updated_at,
          card.price_checked_at,
          price,
        ]);
        return result.rows[0].saved;
      },
    });
  } finally {
    await client.query('select pg_advisory_unlock(38922342)');
  }
}

async function request(url) {
  await wait(700);
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Wishclaw/3.0 (https://wishclaw.vercel.app)' },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Object.assign(Error('Price lookup failed'), { status: response.status });
  return response.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connectionString = process.env.WISHCLAW_PRICE_DATABASE_URL;
  if (!connectionString) throw Error('Missing restricted price database connection.');
  const client = new Client({ connectionString, connectionTimeoutMillis: 15000 });
  try {
    await client.connect();
    const report = await runNightly(client, request);
    console.log(JSON.stringify(report));
    if (report.failed) process.exitCode = 1;
  } catch (error) {
    console.error(
      error.status === 429
        ? 'Rate limited. Retry later.'
        : 'Price worker failed. Check connectivity and grants.',
    );
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
