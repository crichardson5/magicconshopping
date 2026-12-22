import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCards, mergeDuplicates, parseDecklist } from '../modules/card-data.js';
import { backup, readBackup, remaining } from '../modules/shopping.js';
import { alice, bob, database, migration } from './database.js';

test('printing, unknown finish and priority survive normalization and merging', () => {
  const a = { name: 'Island', setCode: 'abc', collectorNumber: '12', finish: 'foil' };
  const cards = mergeDuplicates([
    a,
    a,
    { ...a, finish: 'etched' },
    { ...a, finish: 'nonfoil' },
    { ...a, finish: 'confetti' },
    { ...a, finish: 'Future Pearl' },
    { ...a, priority: 'High' },
    { ...a, scryfallId: alice },
  ]);
  assert.equal(cards.length, 7);
  assert.equal(cards[0].qty, 2);
  assert.equal(cards[4].finish, 'Future Pearl');
  assert.equal(normalizeCards({ cards: [a] })[0].priority, 'Normal');
  assert.deepEqual(
    parseDecklist('1 Island (ABC) 12 *F*\nIsland *E*\nIsland *NF*').rows.map((x) => x.card.finish),
    ['foil', 'etched', 'nonfoil'],
  );
  assert.throws(() => normalizeCards([{ ...a, priority: 'BAD' }]));
  assert.throws(() => readBackup({ version: 2 }));
  assert.equal(remaining({ cleanup_since: new Date(0) }, 604800000), 'Awaiting cleanup');
});

test('RPCs, identity, attribution, retries and durable history', async (t) => {
  const db = await database();
  t.after(() => db.close());
  const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
  const list = (await one("select create_shopping_list('Con','[]') id")).id;
  const add = async (fields) =>
    one('select add_shopping_list_item($1,$2,true) id', [
      list,
      JSON.stringify({ name: 'Island', finish: 'foil', ...fields }),
    ]);
  const { id } = await add({});
  assert.equal((await add({})).id, id);
  for (const fields of [
    { priority: 'High' },
    { finish: 'nonfoil' },
    { finish: 'etched' },
    { finish: 'Pearl' },
    { scryfallId: bob },
  ])
    assert.notEqual((await add(fields)).id, id);
  const snap = async (l) => (await one('select shopping_snapshot($1) s', [l])).s;
  const update = (changes) =>
    one('update shopping_list_items set ' + changes + ' where id=$1 returning *', [id]);
  const bought = await update(
    "purchased=true,price_paid=1.50,vendor='North',estimated_price=5,purchased_by='" + bob + "'",
  );
  assert.equal(bought.purchased_by, alice);
  await update('purchased=false');
  await update('purchased=true');
  await update("priority='Must Have',cleanup_since='2000-01-01'");
  const { items, history } = await snap(list);
  assert.equal(items[0].quantity, 2);
  assert.equal(history.length, 2);
  assert.equal(history.filter((h) => !h.undone_at).length, 1);
  assert.equal(history[0].snapshot.vendor, 'North');
  assert.equal(readBackup({ name: 'legacy', items }).items[0].price_paid, 1.5);
  const data = readBackup(backup({ id: list, name: 'Con' }, items, history));
  assert.throws(() => readBackup({ ...data, items: [{ ...items[0], quantity: -1 }] }));
  assert.throws(() => readBackup({ ...data, history: [history[0], history[0]] }));
  await db.exec(`set demo.uid='${bob}'`);
  const restore = async (payload) =>
    (await one("select restore_shopping_list('Copy',$1) id", [JSON.stringify(payload)])).id;
  const copy = await restore(data);
  assert.equal(await restore(data), copy);
  const restored = await snap(copy);
  assert.equal(restored.items[0].imported.user_id, alice);
  assert.equal(restored.items[0].purchased_by, null);
  assert.equal(restored.items[0].priority, 'Must Have');
  assert.equal(restored.items[0].price_paid, 1.5);
  assert.equal(restored.history.filter((h) => h.list_id === copy && h.restored).length, 2);
  assert.equal((await one('select created_by from shopping_lists where id=$1', [copy])).created_by, bob);
  assert.equal((await db.query('delete from shopping_lists where id=$1', [list])).affectedRows, 0);
  await assert.rejects(one('delete from purchase_history'));
  await assert.rejects(one('select cleanup_purchases()'));
  await db.exec("set demo.uid='cccccccc-cccc-cccc-cccc-cccccccccccc'");
  assert.equal((await one('select count(*) n from purchase_history')).n, 0);
  await assert.rejects(restore(data));
  await assert.rejects(add({}));
  await db.exec('reset role');
  await db.exec(migration);
  assert.equal((await one('select cleanup_purchases() n')).n, 0);
  await db.exec(`alter table shopping_list_items disable trigger wishclaw_purchase_attribution;
 update shopping_list_items set cleanup_since=now()-interval '168 hours' where id='${id}';
 update shopping_list_items set cleanup_since=null,purchased_at=null where list_id='${copy}';
 alter table shopping_list_items enable trigger wishclaw_purchase_attribution;`);
  assert.equal((await one('select cleanup_purchases() n')).n, 1);
  assert.equal((await one('select cleanup_purchases() n')).n, 0);
  assert.equal((await snap(copy)).items.length, 6);
  await db.exec('delete from shopping_lists');
  assert.equal((await one('select count(*) n from purchase_history')).n, 4);
});
