import { sampleArt } from './demo-art.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { alice, bob, database } from './database.js';
const db = await database();
const cards = ['Sol Ring', 'Lightning Bolt', 'Path to Exile', 'Counterspell'].map((name, i) => ({
  name,
  deck: i % 2 ? 'Storm' : 'Commander',
  priority: ['Must Have', 'High', 'Normal', 'Opportunistic'][i],
  finish: ['nonfoil', 'foil', 'etched', 'confetti'][i],
  setCode: 'tst',
  collectorNumber: String(i + 1),
  qty: i + 1,
}));
await db.exec(`insert into wishclaw_profiles values('${alice}','Ash');
set demo.uid='${bob}';insert into wishclaw_profiles values('${bob}','River');
set demo.uid='${alice}';`);
await db.query("select create_shopping_list('MagicCon weekend',$1)", [JSON.stringify(cards)]);
await db.exec(`update shopping_list_items set estimated_price=12;
update shopping_list_items set purchased=true,price_paid=3,vendor='Table 12' where item_name='Counterspell';
select create_shopping_list('Trade binder','[{"name":"Island","qty":4}]');`);
// The private review demo also rehearses the merge with synthetic data.
if (process.argv.includes('--review')) {
  await db.query(`select create_shopping_list('Sophie''s List', $1)`, [JSON.stringify([cards[0]])]);
  await db.query(`select create_shopping_list('Sophie''s MagicCon List', $1)`, [
    JSON.stringify(cards.slice(1, 3)),
  ]);
  await db.exec(`update shopping_list_items set estimated_price=6,
    purchased=(item_name='Path to Exile'),price_paid=case when item_name='Path to Exile' then 4 end
    where list_id in (select id from shopping_lists where name like 'Sophie%'); reset role;`);
  await db.exec(await readFile('sql/merge_sophie_lists.sql', 'utf8'));
  await db.exec('set role authenticated');
}
const port = process.argv.slice(2).find((arg) => /^\d+$/.test(arg));
function art(number, back = false) {
  const src = '/sample/art/' + number + (back ? '-back' : '') + '.svg';
  return { small: src, normal: src };
}
const prints = [...cards, { name: 'Island' }].map((c, i) => ({
  name: c.name,
  ...(i === 4
    ? {
        card_faces: [
          { name: 'Island', image_uris: art(5) },
          { name: 'Moonlit Passage', image_uris: art(5, true) },
        ],
      }
    : { image_uris: art(i + 1) }),
  id: crypto.randomUUID(),
  set: 'tst',
  collector_number: String(i + 1),
  games: ['paper'],
  finishes: ['foil', 'etched', 'nonfoil'],
  promo_types: ['confetti'],
  prices: { usd: '1.25', usd_foil: '4.20', usd_etched: '8.00' },
  color_identity: [[], ['R'], ['W'], ['U']][i],
}));
async function run(tx, { user, rpc, args, table, action, filters, values, single }) {
  if (![alice, bob].includes(user)) throw Error('Unknown shopper');
  await tx.query("select set_config('demo.uid',$1,true)", [user]);
  if (rpc) {
    const params = new Map([
      ['shopping_snapshot', ['p_list_id']],
      ['all_shopping_snapshot', []],
      ['daily_prices', ['p_action', 'p_token', 'p_quote']],
      ['shop_purchase', ['p_actor', 'p_operation', 'p_request']],
      ['create_shopping_list', ['p_name', 'p_cards']],
      ['add_shopping_list_item', ['p_list_id', 'p_card', 'p_merge']],
      ['restore_shopping_list', ['p_name', 'p_backup']],
    ]).get(rpc);
    if (!params) throw Error('Unsupported request');
    return (
      await tx.query(
        'select ' + rpc + '(' + params.map((_, i) => '$' + (i + 1)) + ') result',
        params.map((k) => (typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])),
      )
    ).rows[0].result;
  }
  if (
    ![
      'shopping_lists',
      'shopping_list_items',
      'checklist_members',
      'wishclaw_profiles',
      'purchase_history',
    ].includes(table)
  )
    throw Error('Invalid table');
  const params = [];
  function bind(k, v) {
    if (
      ![
        'id',
        'list_id',
        'created_by',
        'price_paid',
        'vendor',
        'user_id',
        'updated_at',
        'priority',
        'estimated_price',
        'price_checked_at',
        'color_identity',
        'purchased',
      ].includes(k)
    )
      throw Error('Invalid field');
    return k + '=$' + params.push(Array.isArray(v) ? JSON.stringify(v) : v);
  }
  const where = Object.entries(filters)
    .map(([k, v]) => (k === 'price_checked_at' && v === null ? 'price_checked_at is null' : bind(k, v)))
    .join(' and ');
  let sql = 'select * from ' + table;
  if (action === 'update')
    sql =
      'update ' +
      table +
      ' set ' +
      Object.entries(values)
        .map(([k, v]) => bind(k, v))
        .join(',');
  if (action === 'delete') sql = 'delete from ' + table;
  if (where) sql += ' where ' + where;
  if (action === 'profile') {
    sql =
      'insert into wishclaw_profiles values($1,$2) on conflict(user_id) do update set display_name=excluded.display_name';
    params.push(user, values.display_name);
  }
  if (action) sql += ' returning *';
  else if (table === 'shopping_lists') sql += ' order by created_at';
  const { rows } = await tx.query(sql, params);
  if (single && rows.length !== 1) throw Error('Item changed. Please retry.');
  return single ? rows[0] : rows;
}
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'",
  );
  res.setHeader('Cache-Control', 'no-store');
  const json = (obj) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(obj));
  };
  try {
    if (path.startsWith('/demo/') && req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 26000000) throw Error('Too large');
      }
      return json({ data: await db.transaction((t) => run(t, JSON.parse(body))) });
    }
    if (path.startsWith('/sample/')) {
      const illustration = path.match(/^\/sample\/art\/([1-5])(-back)?\.svg$/);
      if (illustration) {
        res.setHeader('Content-Type', 'image/svg+xml');
        return res.end(sampleArt(Number(illustration[1]), Boolean(illustration[2])));
      }
      if (path.endsWith('autocomplete')) return json({ data: prints.map((p) => p.name) });
      if (/search|collection/.test(path)) return json({ data: prints });
      const card = prints.find(
        (p) =>
          path === '/sample/cards/tst/' + p.collector_number ||
          path.endsWith('/' + p.id) ||
          p.name === url.searchParams.get('exact'),
      );
      if (!card) res.statusCode = 404;
      return json(card || {});
    }
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (
      !/^(sw\.js|index\.html|styles\.css|app\.js|modules\/[\w-]+\.js|app\/[\w.-]+|card-lists\.json|json\/[\w-]+\.json)$/.test(
        file,
      )
    )
      throw Error('Not found');
    const content = await readFile(file);
    res.setHeader(
      'Content-Type',
      { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', json: 'application/json' }[
        file.split('.').pop()
      ] || 'image/png',
    );
    res.end(content);
  } catch (e) {
    res.statusCode = 400;
    json({ error: { message: e.message } });
  }
}).listen(Number(port || 3000), port ? '127.0.0.1' : '0.0.0.0', () => console.log('Demo ready'));
