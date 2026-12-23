import { priorities, normalizeCards, normalizeListName } from './card-data.js';
export { priorities };
export const priorityOptions = (selected) =>
  priorities.map((p) => `<option ${p === selected ? 'selected' : ''}>${p}</option>`).join('');

export function backup(list, items, history) {
  return {
    version: 1,
    backupId: crypto.randomUUID(),
    name: list.name,
    items,
    history: history.filter((h) => h.list_id === list.id),
  };
}

export function readBackup(raw) {
  if (raw.version !== undefined && raw.version !== 1) throw Error('Unsupported backup version.');
  const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const data =
    raw.version === undefined ? { ...raw, version: 1, backupId: crypto.randomUUID(), history: [] } : raw;
  if (
    !uuid.test(data.backupId) ||
    !Array.isArray(data.items) ||
    data.items.length > 500 ||
    !Array.isArray(data.history)
  )
    throw Error('Invalid backup.');
  normalizeListName(data.name);
  const seen = new Set(),
    active = new Set();
  function unique(id) {
    if (!uuid.test(id) || seen.has(id)) throw Error('Missing or duplicate ID.');
    seen.add(id);
  }
  function check(i) {
    if (
      typeof i?.item_name !== 'string' ||
      !Number.isInteger(i.quantity) ||
      typeof i.purchased !== 'boolean' ||
      !['card', 'other'].includes(i.item_type) ||
      (i.purchased_at != null && !Number.isFinite(Date.parse(i.purchased_at))) ||
      [i.estimated_price, i.price_paid].some((v) => v != null && !/^\d{1,8}(\.\d{1,2})?$/.test(String(v)))
    )
      throw Error('Invalid item or price.');
    normalizeCards([{ ...i, name: i.item_name, qty: i.quantity, note: i.notes }]);
  }
  for (const i of data.items) {
    unique(i.id);
    check(i);
  }
  for (const h of data.history) {
    unique(h.id);
    check(h.snapshot);
    if (
      !uuid.test(h.item_id) ||
      typeof h.list_name !== 'string' ||
      !h.snapshot.purchased ||
      (h.undone_at != null && !Number.isFinite(Date.parse(h.undone_at)))
    )
      throw Error('Invalid purchase history.');
    if (!h.undone_at) {
      if (active.has(h.item_id)) throw Error('Duplicate purchase.');
      active.add(h.item_id);
    }
  }
  return data;
}
export function remaining(item, now = Date.now()) {
  if (!item.cleanup_since) return 'No cleanup scheduled';
  const minutes = Math.ceil((Date.parse(item.cleanup_since) + 7 * 86400000 - now) / 60000);
  if (minutes <= 0) return 'Awaiting cleanup';
  return minutes >= 1440
    ? Math.floor(minutes / 1440) + 'd ' + Math.floor((minutes % 1440) / 60) + 'h left'
    : Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm left';
}
