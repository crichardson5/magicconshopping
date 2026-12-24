import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { connectionOptions, execute } from '../ops/update-prices.js';

test('worker accepts only a restricted Supabase session with verified TLS', () => {
  const pool =
    'postgresql://price_worker.sample:demo%40only@aws-0-us-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full';
  const direct = 'postgres://price_worker:demo@db.sample.supabase.co:5432/postgres?sslmode=verify-full';
  const config = connectionOptions(pool);
  assert.equal(config.user, 'price_worker.sample');
  assert.equal(config.password, 'demo@only');
  assert.equal(config.port, 5432);
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
  assert.equal(connectionOptions(direct).user, 'price_worker');
  for (const invalid of [
    '',
    undefined,
    pool.replace(':5432', ':6543'),
    pool.replace('verify-full', 'disable'),
    pool.replace('price_worker', 'postgres'),
    pool.replace('demo%40only', ''),
    pool.replace('pooler.supabase.com', 'example.org'),
    pool.replace('.sample:', ':'),
    pool + '&user=postgres',
    direct.replace('?sslmode=verify-full', ''),
  ])
    assert.equal(connectionOptions(invalid), null);
});

test('credential errors fail the CLI without printing input', () => {
  for (const value of ['', 'invalid-fixture-password@']) {
    const result = spawnSync(process.execPath, ['ops/update-prices.js', 'check'], {
      encoding: 'utf8',
      env: { WISHCLAW_PRICE_DATABASE_URL: value },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing or invalid restricted pricing URL/);
    assert.doesNotMatch(result.stderr + result.stdout, /invalid-fixture-password/);
  }
});

test('check mode stops at catalog privileges, no implicit fallback to a refresh', async () => {
  let queries = 0;
  const db = {
    async query(sql) {
      queries++;
      assert.match(sql, /from pg_catalog.pg_roles/);
      assert.doesNotMatch(sql, /from wishclaw_prices|select wishclaw_prices|from public\./i);
      return { rows: [{ permitted: true }] };
    },
  };
  for (const mode of [undefined, '', 'run']) await assert.rejects(execute(db, mode), /Unknown mode/);
  assert.equal(queries, 0);
  assert.deepEqual(await execute(db, 'check', () => assert.fail()), { checked: true });
  assert.equal(queries, 1);
});

test('rate limits release the advisory lock and fail the run', async () => {
  const calls = [];
  const db = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes('pg_roles')) return { rows: [{ permitted: true }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      if (sql.includes('candidates')) return { rows: [{ item_name: 'Island' }] };
      assert.match(sql, /pg_advisory_unlock/);
    },
  };
  await assert.rejects(
    execute(db, 'refresh', async () => {
      throw Object.assign(Error('limited'), { status: 429 });
    }),
    { status: 429 },
  );
  assert.match(calls.at(-1), /pg_advisory_unlock/);
  assert.equal(calls.length, 4);
});
