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

// Only the CLI handles credentials. A session pooler on 5432 supports the
// advisory lock, unlike a transaction pooler. Never log URL parsing errors.
export function connectionOptions(value) {
  try {
    const url = new URL(value);
    const pooler =
      /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) &&
      /^price_worker\.[a-z0-9]+$/.test(url.username);
    const direct = /^db\.[a-z0-9]+\.supabase\.co$/.test(url.hostname) && url.username === 'price_worker';
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !(pooler || direct) ||
      !url.password ||
      (url.port && url.port !== '5432') ||
      url.pathname !== '/postgres' ||
      url.hash ||
      url.search !== '?sslmode=verify-full'
    )
      return null;
    return {
      host: url.hostname,
      port: 5432,
      database: 'postgres',
      user: url.username,
      password: decodeURIComponent(url.password),
      ssl: { rejectUnauthorized: true },
      connectionTimeoutMillis: 15000,
      query_timeout: 30000,
      application_name: 'wishclaw-prices',
    };
  } catch {
    return null;
  }
}

// Metadata only. Fail closed before calling either security definer function.
export async function verifyAccess(client) {
  const { rows } = await client.query(`
    select current_user = 'price_worker'
      and not (r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb or r.rolreplication)
      and not exists (select from pg_catalog.pg_auth_members where member=r.oid)
      and has_schema_privilege('wishclaw_prices','usage')
      and has_function_privilege('wishclaw_prices.candidates()','execute')
      and has_function_privilege('wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric)','execute')
      and not exists (
        select from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
        where n.nspname in ('public','auth') and c.relkind in ('r','p','v','m','f')
          and (has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
            or has_table_privilege(c.oid,'DELETE,TRUNCATE,TRIGGER'))
      ) as permitted
    from pg_catalog.pg_roles r where r.rolname=current_user
  `);
  if (rows[0]?.permitted !== true) throw Error('Unsafe pricing role');
}

export async function execute(client, mode, lookup = request) {
  if (!['check', 'refresh'].includes(mode)) throw Error('Unknown mode');
  await verifyAccess(client);
  return mode === 'check' ? { checked: true } : runNightly(client, lookup);
}

async function main() {
  const config = connectionOptions(process.env.WISHCLAW_PRICE_DATABASE_URL);
  if (!config) {
    console.error('Missing or invalid restricted pricing URL. Check the environment secret and TLS mode.');
    process.exitCode = 1;
    return;
  }
  const client = new Client(config);
  client.on('error', () => {
    console.error('Pricing connection lost.');
    process.exitCode = 1;
  });
  try {
    await client.connect();
    const report = await execute(client, process.argv[2]);
    console.log(JSON.stringify(report));
    if (report.failed || report.busy) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(
      error.status === 429
        ? 'Rate limited. Retry later.'
        : 'Price worker failed. Check mode, connectivity and grants.',
    );
    process.exitCode = 1;
  });
}
