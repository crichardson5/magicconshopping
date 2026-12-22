// Run only with a fresh local cluster. No TCP hosts or external URLs accepted.
import { Client } from 'pg';
import assert from 'node:assert/strict';
import { initialize } from './database.js';
const host = process.argv[2];
if (!host?.startsWith('/tmp/')) throw Error('Provide an isolated /tmp/ Unix socket directory.');
const connect = async () => {
  const client = new Client({ host, port: 5432, user: 'postgres', database: 'postgres', ssl: false });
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
  console.log('Concurrent undo, boundary, competing cleanup, retry and history passed.');
} finally {
  await a.end();
  await b.end();
}
