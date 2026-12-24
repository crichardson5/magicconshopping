import { request } from './scryfall.js';
import { matchesCard } from './pricing.js';

const $ = (id) => document.getElementById(id);
const keyOf = (i) => JSON.stringify([i.item_name, i.scryfall_id, i.set_code, i.collector_number]);
const metadataKey = (key) => new URL('./_art/' + encodeURIComponent(key), location.href).href;
let session,
  observer,
  previewId = 0;
const urls = new Map();

function release(root) {
  for (const [image, url] of urls) {
    if (root.contains(image) || !image.isConnected) {
      URL.revokeObjectURL(url);
      urls.delete(image);
    }
  }
}

export function artSession(id) {
  observer?.disconnect();
  closeArt();
  release($('cardRows'));
  if (session) {
    session.cancelled = true;
    if (window.caches) caches.delete(session.name).catch(() => {});
  }
  if (!id) {
    session = null;
    return;
  }
  const name = 'wishclaw-art-v1-' + id;
  session = {
    name,
    cache: window.caches ? caches.open(name).catch(() => null) : null,
    pending: new Map(),
    batch: [],
  };
}

function resolvePrinting(scope, item) {
  const key = keyOf(item);
  if (!scope.pending.has(key)) {
    const task = (async () => {
      const cache = await scope.cache;
      const hit = await cache?.match(metadataKey(key)).catch(() => null);
      if (hit) return hit.json();
      if (!navigator.onLine || scope.cancelled) throw Error('Offline');
      return new Promise((resolve, reject) => {
        scope.batch.push({ resolve, reject, item, key });
        if (scope.batch.length === 1) setTimeout(() => collect(scope), 50);
      });
    })();
    scope.pending.set(key, task);
    task.catch(() => scope.pending.delete(key));
  }
  return scope.pending.get(key);
}

// Resolve visible rows together, never substitute another printing for an exact request.
async function collect(scope) {
  const jobs = scope.batch.splice(0, 75);
  try {
    if (scope.cancelled) throw Error('Signed out');
    const identifiers = jobs.map(({ item: i }) =>
      i.scryfall_id
        ? { id: i.scryfall_id }
        : i.collector_number && i.set_code
          ? { set: i.set_code, collector_number: i.collector_number }
          : { name: i.item_name, ...(i.set_code ? { set: i.set_code } : {}) },
    );
    const { data } = await request('cards/collection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers }),
    });
    const cache = await scope.cache;
    for (const job of jobs) {
      const print = data.find((p) => matchesCard(p, job.item));
      const faces = (print?.image_uris ? [print] : print?.card_faces || [])
        .filter((f) => f.image_uris)
        .map((f) => ({ small: f.image_uris.small, normal: f.image_uris.normal, name: f.name }));
      if (!faces.length || scope.cancelled) {
        job.reject(Error('No artwork'));
        continue;
      }
      const info = { faces, set: print.set, number: print.collector_number };
      cache?.put(metadataKey(job.key), Response.json(info)).catch(() => {});
      job.resolve(info);
    }
  } catch (e) {
    for (const job of jobs) job.reject(e);
  }
  if (scope.batch.length) collect(scope);
}

async function imageFor(scope, face, large) {
  const cache = await scope.cache;
  for (const src of new Set(large ? [face.normal, face.small] : [face.small, face.normal])) {
    if (!src || scope.cancelled) continue;
    const url = new URL(src, location.origin);
    if (
      url.origin !== 'https://cards.scryfall.io' &&
      !(url.origin === location.origin && url.pathname.startsWith('/sample/art/'))
    )
      continue;
    try {
      const hit = await cache?.match(url).catch(() => null);
      if (hit) return hit.blob();
      if (!navigator.onLine) continue;
      const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(10000) });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) continue;
      if (!scope.cancelled) cache?.put(url, response.clone()).catch(() => {});
      return await response.blob();
    } catch {
      /* A cached thumbnail may still be available. */
    }
  }
  throw Error('Art unavailable');
}
async function paint(container, scope, face, large, current) {
  const blob = await imageFor(scope, face, large);
  if (!current()) return;
  const image = new Image();
  const url = URL.createObjectURL(blob);
  image.alt = large ? face.name : '';
  image.src = url;
  try {
    await image.decode();
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  if (!current()) {
    URL.revokeObjectURL(url);
    return;
  }
  release(container);
  urls.set(image, url);
  container.replaceChildren(image);
}

export function watchArt(items) {
  observer?.disconnect();
  release($('cardRows'));
  const scope = session;
  if (!scope) return;
  const byId = new Map(items.map((i) => [i.id, i]));
  observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected) continue;
        observer.unobserve(target);
        const item = byId.get(target.dataset.art);
        if (!item) continue;
        resolvePrinting(scope, item)
          .then((info) =>
            paint(target, scope, info.faces[0], false, () => target.isConnected && session === scope),
          )
          .catch(() => {
            target.title = 'Artwork unavailable. Open details';
          });
      }
    },
    { rootMargin: '180px' },
  );
  document.querySelectorAll('[data-art]').forEach((el) => observer.observe(el));
}

export function closeArt() {
  ++previewId;
  $('previewDialog').close();
  release($('previewImage'));
  for (const id of ['previewTitle', 'previewDetails', 'previewImage', 'previewPrinting'])
    $(id).replaceChildren();
  $('flip').onclick = null;
}

export async function showArt(item, details) {
  const scope = session;
  const token = ++previewId;
  const current = () => session === scope && token === previewId && $('previewDialog').open;
  $('previewTitle').textContent = item.item_name;
  $('previewDetails').textContent = details;
  $('previewImage').textContent = 'Loading artwork…';
  $('flip').hidden = true;
  $('previewDialog').showModal();
  try {
    const info = await resolvePrinting(scope, item);
    if (!current()) return;
    const exact = item.scryfall_id || item.collector_number;
    $('previewPrinting').textContent =
      (exact ? 'Requested printing' : 'Example printing') +
      ' · ' +
      info.set.toUpperCase() +
      ' #' +
      info.number;
    let side = 0;
    const display = async () => {
      const index = side;
      try {
        await paint($('previewImage'), scope, info.faces[index], true, () => current() && index === side);
      } catch {
        if (current() && side === index) $('previewImage').textContent = 'Artwork unavailable';
      }
    };
    $('flip').hidden = info.faces.length < 2;
    $('flip').onclick = () => {
      side = (side + 1) % info.faces.length;
      display();
    };
    await display();
  } catch {
    if (current()) $('previewImage').textContent = 'Artwork unavailable';
  }
}
$('closePreview').onclick = closeArt;
$('previewDialog').oncancel = closeArt;
