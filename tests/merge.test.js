import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { alice, bob, database } from './database.js';

test('Sophie merge moves outstanding copies only, preserves receipts and rejects unsafe matches', async (t) => {
  const db = await database();
  t.after(() => db.close());
  const sql = readFileSync('sql/merge_sophie_lists.sql', 'utf8');
  const query = async (sql, ...args) => (await db.query(sql, args)).rows[0]?.v;
  const create = (name, cards) => query('select create_shopping_list($1,$2) v', name, JSON.stringify(cards));
  const snapshot = (id) => query('select shopping_snapshot($1) v', id);
  const card = {
    name: 'Island',
    qty: 4,
    finish: 'etched',
    setCode: 'tst',
    collectorNumber: '1',
    priority: 'High',
    notes: 'signed',
  };
  const src = await create('Sophie’s MagicCon List', [card, { name: 'Forest' }]);
  const dst = await create("Sophie's List", [card, { name: 'Plains' }]);
  const other = await create('Other', [card]);
  const original = (await snapshot(src)).items.find((i) => i.item_name === 'Island');
  const op = crypto.randomUUID();
  const request = {
    kind: 'buy',
    list: src,
    item: original.id,
    version: original.updated_at,
    expected: 4,
    quantity: 2,
    paid: 1.23,
    vendor: 'Shop',
    time: new Date(),
  };
  const buy = (id) => query('select shop_purchase($1,$2,$3) v', alice, id, JSON.stringify(request));
  const result = await buy(op);
  assert.equal(result.status, 'confirmed');
  await db.exec(`update shopping_list_items set purchased=true,price_paid=2 where item_name in ('Plains','Forest');
 update shopping_list_items set estimated_price=5 where not purchased;
 reset role;
 update shopping_lists set is_default=true where id='${src}';
 insert into restore_receipts values('${alice}','${op}','${src}');`);
  const before = await snapshot(dst);
  const [remainder] = (await snapshot(src)).items.filter((i) => !i.purchased);
  const untouched = await snapshot(other);
  assert.equal(remainder.quantity, 2);
  assert.equal(before.history.length, 3);
  const reject = async (setup, re) => {
    await db.exec('begin;' + setup);
    await assert.rejects(db.exec(sql), re);
    await db.exec('rollback');
    assert.deepEqual(await snapshot(dst), before);
  };
  await reject(`update shopping_lists set created_by='${bob}' where id='${src}'`, /common owner/);
  await reject(
    `update shopping_lists set name='Sophie''s MAGICCON List' where id='${other}'`,
    /more than one row/,
  );
  await reject(`delete from purchase_history where list_id='${src}'`, /durable history/);
  await reject(
    `insert into shopping_list_items(list_id,item_name)
       select '${dst}', 'Sample' from generate_series(1,498)`,
    /500-entry restore limit/,
  );
  await db.exec(sql);
  await db.exec(sql);
  assert.equal(await query('select count(*)::int v from shopping_lists where id=$1', src), 0);
  assert.ok(await query('select is_default v from shopping_lists where id=$1', dst));
  assert.equal(await query('select target v from restore_receipts where backup_id=$1', op), dst);
  await db.exec('set role authenticated');
  const after = await snapshot(dst);
  assert.deepEqual(after.history, before.history);
  assert.deepEqual(await snapshot(other), untouched);
  assert.deepEqual(
    after.items.filter((i) => i.id !== remainder.id),
    before.items,
  );
  const moved = after.items.find((i) => i.id === remainder.id);
  assert.deepEqual(moved, {
    ...remainder,
    list_id: dst,
    position: moved.position,
    updated_at: moved.updated_at,
  });
  assert.ok(moved.position > Math.max(...before.items.map((i) => i.position)));
  assert.deepEqual(await buy(op), result);
  assert.equal((await buy(crypto.randomUUID())).status, 'conflict');
});
