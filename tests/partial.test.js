import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alice, bob, database } from './database.js';
import { backup, readBackup } from '../modules/shopping.js';

test('partial receipts, replay, ownership, backup, undo, cleanup', async (t) => {
  const db = await database();
  t.after(() => db.close());
  const query = async (sql, ...args) => (await db.query(sql, args)).rows[0]?.v;
  const list = await query(
    "select create_shopping_list('Con',$1) v",
    JSON.stringify([
      { name: 'Island', qty: 4, finish: 'etched', setCode: 'tst', collectorNumber: '1', priority: 'High' },
    ]),
  );
  const snapshot = (id = list) => query('select shopping_snapshot($1) v', id);
  const [card] = (await snapshot()).items;
  const op = crypto.randomUUID();
  const request = {
    kind: 'buy',
    list,
    item: card.id,
    version: card.updated_at,
    expected: 4,
    quantity: 2,
    paid: 2.15,
    vendor: 'Shop',
    time: '2024-01-01T00:00:00Z',
  };
  const send = (r, id = crypto.randomUUID(), actor = alice) =>
    query('select shop_purchase($1,$2,$3) v', actor, id, JSON.stringify(r));
  await assert.rejects(send(request, op, bob));
  await assert.rejects(send({ ...request, quantity: 5 }));
  const result = await send(request, op);
  assert.deepEqual(await send(request, op), result);
  await assert.rejects(send({ ...request, quantity: 1 }, op));
  assert.equal((await send(request)).status, 'conflict');
  const data = await snapshot();
  assert.equal(data.history.length, 1);
  const receipt = data.items.find((i) => i.purchased);
  const rest = data.items.find((i) => !i.purchased);
  assert.equal(rest.quantity, 2);
  assert.equal(receipt.quantity, 2);
  assert.equal(receipt.priority, 'High');
  assert.equal(receipt.price_paid, 2.15);
  assert.equal(receipt.purchased_by, alice);
  assert.equal(Date.parse(receipt.purchased_at), Date.parse(request.time));
  assert.ok(Date.parse(receipt.cleanup_since) > Date.parse(receipt.purchased_at));
  assert.equal(data.history[0].snapshot.finish, 'etched');
  const file = readBackup(backup({ id: list, name: 'Con' }, data.items, data.history));
  const copy = await query("select restore_shopping_list('Copy',$1) v", JSON.stringify(file));
  const restored = await snapshot(copy);
  assert.equal(restored.history.filter((h) => h.list_id === copy).length, 1);
  assert.equal(restored.items.find((i) => i.purchased).imported.user_id, alice);
  assert.equal(restored.items.find((i) => !i.purchased).quantity, 2);
  const undo = { kind: 'undo', list, item: receipt.id, expected: 2, version: receipt.updated_at };
  assert.equal((await send(undo)).status, 'confirmed');
  assert.equal((await snapshot()).items[0].quantity, 4);
  assert.deepEqual(await send(request, op), result);
  const [again] = (await snapshot()).items;
  const retry = crypto.randomUUID();
  const next = { ...request, version: again.updated_at };
  const confirmed = await send(next, retry);
  await db.exec(`reset role; alter table shopping_list_items disable trigger wishclaw_purchase_attribution;
 update shopping_list_items set cleanup_since=now()-interval '169 hours' where list_id='${list}';
 alter table shopping_list_items enable trigger wishclaw_purchase_attribution;`);
  assert.equal(await query('select cleanup_purchases() v'), 1);
  assert.deepEqual(await send(next, retry), confirmed);
  assert.equal((await snapshot()).items[0].quantity, 2);
  assert.equal((await snapshot()).history.filter((h) => !h.undone_at && !h.restored).length, 1);
});
