// Run only with a fresh local cluster. No TCP hosts or external URLs accepted.
import { readFileSync } from 'node:fs';
import { execute, runNightly } from '../ops/update-prices.js';
import { Client } from 'pg';
import assert from 'node:assert/strict';
import { initialize, alice, bob } from './database.js';
const host = process.argv[2];
if (!host?.startsWith('/tmp/')) throw Error('Provide an isolated /tmp/ Unix socket directory.');
const connect = async (user = 'postgres') => {
  const client = new Client({ host, port: 5432, user, database: 'postgres', ssl: false });
  await client.connect();
  return client;
};
const a = await connect(),
  b = await connect();
try {
  await initialize({ exec: (sql) => a.query(sql) });
  await a.query(`select create_shopping_list('Test','[{"name":"Island"}]');
 update shopping_list_items set purchased=true;
 reset role;
 alter table shopping_list_items disable trigger wishclaw_purchase_attribution;
 update shopping_list_items set cleanup_since=now()-interval '169 hours';
 alter table shopping_list_items enable trigger wishclaw_purchase_attribution;
 `);
  await a.query(`begin; update shopping_list_items set purchased=false;`);
  const cleanup = async () => Number((await b.query('select cleanup_purchases() n')).rows[0].n);
  assert.equal(await cleanup(), 0);
  await a.query('commit');
  assert.equal(await cleanup(), 0);
  await a.query(`update shopping_list_items set purchased=true;
 alter table shopping_list_items disable trigger wishclaw_purchase_attribution;
 update shopping_list_items set cleanup_since=now()-interval '167 hours 59 minutes';
 alter table shopping_list_items enable trigger wishclaw_purchase_attribution;`);
  assert.equal(await cleanup(), 0);
  await a.query(`alter table shopping_list_items disable trigger wishclaw_purchase_attribution;
 update shopping_list_items set cleanup_since=now()-interval '168 hours';
 alter table shopping_list_items enable trigger wishclaw_purchase_attribution;`);
  await b.query('begin');
  assert.equal(await cleanup(), 1);
  assert.equal((await a.query('select cleanup_purchases() n')).rows[0].n, '0');
  await b.query('commit');
  assert.equal(await cleanup(), 0);
  assert.equal((await a.query('select * from purchase_history')).rowCount, 2);
  await b.query(`set demo.uid='${bob}'; set role authenticated`);
  await a.query('set role authenticated');
  const list = (await a.query(`select create_shopping_list('Race','[{"name":"Island","qty":4}]') id`)).rows[0]
    .id;
  const row = (await a.query('select shopping_snapshot($1) s', [list])).rows[0].s.items[0];
  const request = {
    list,
    item: row.id,
    kind: 'buy',
    quantity: 3,
    time: new Date(),
    version: row.updated_at,
    expected: 4,
  };
  const first = crypto.randomUUID(),
    second = crypto.randomUUID();
  const buy = async (client, actor, id) =>
    (await client.query('select shop_purchase($1,$2,$3) v', [actor, id, request])).rows[0].v;
  await a.query('begin');
  const win = await buy(a, alice, first);
  const challenger = buy(b, bob, second);
  await a.query('commit');
  assert.equal((await challenger).status, 'conflict');
  assert.deepEqual(await buy(a, alice, first), win);
  assert.equal((await buy(b, bob, second)).status, 'conflict');
  const after = (await a.query('select shopping_snapshot($1) s', [list])).rows[0].s;
  assert.equal(after.items.find((i) => !i.purchased).quantity, 1);
  assert.equal(after.history.filter((h) => h.list_id === list).length, 1);
  console.log('Two shoppers racing and idempotent replay passed.');
  console.log('Concurrent undo, boundary, competing cleanup, retry and history passed.');
  await a.query('reset role');
  await b.query('reset role');
  await a.query(readFileSync('sql/phase31_price_worker.sql', 'utf8'));
  await assert.rejects(execute(a, 'check'), /Unsafe pricing role/);
  assert.equal(
    (await a.query("select rolcanlogin from pg_roles where rolname='price_worker'")).rows[0].rolcanlogin,
    false,
  );
  // Enable socket-only login on this disposable test cluster.
  await a.query('alter role price_worker login');
  const worker = await connect('price_worker');
  try {
    assert.deepEqual(await execute(worker, 'check'), { checked: true });
    await assert.rejects(worker.query('select * from purchase_history'), /permission denied/);
    await assert.rejects(worker.query('update shopping_list_items set price_paid=0'), /permission denied/);
    await a.query('grant select (price_paid) on shopping_list_items to price_worker');
    await assert.rejects(execute(worker, 'refresh'), /Unsafe pricing role/);
    await a.query('revoke select (price_paid) on shopping_list_items from price_worker');
    const active = after.items.find((i) => !i.purchased);
    const original = after.items.find((i) => i.purchased);
    const report = await execute(worker, 'refresh', async () => {
      // While the network lookup is pending another worker and a shopper race it.
      assert.deepEqual(await runNightly(b, () => assert.fail()), { busy: true });
      await b.query("update shopping_list_items set priority='High' where id=$1", [active.id]);
      return { data: [{ name: 'Island', games: ['paper'], finishes: ['nonfoil'], prices: { usd: '2.50' } }] };
    });
    assert.deepEqual(report, { updated: 1, failed: 1, unavailable: 0 });
    const check = (await b.query('select * from shopping_list_items')).rows;
    assert.equal(check.find((i) => i.id === active.id).estimated_price, null);
    assert.equal(check.find((i) => i.id === original.id).estimated_price, '2.50');
    assert.deepEqual(
      await runNightly(b, async () => {
        throw Error('offline');
      }),
      { updated: 0, failed: 1, unavailable: 0 },
    );
  } finally {
    await worker.end();
  }
  console.log('Restricted worker login, grant checks, paid amount and history denial passed.');
  console.log('Competing price worker, concurrent shopper edit, lock release and retry passed.');
} finally {
  await a.end();
  await b.end();
}
