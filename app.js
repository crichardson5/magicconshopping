import {cache,outbox,installShell} from './modules/offline.js';
import {matchesFinish} from './modules/scryfall.js';
import { setupListTools } from './modules/list-tools.js';
import { listRepository } from './modules/list-repository.js';
import {backup, priorities, priorityOptions, remaining} from './modules/shopping.js';
import {backend} from './modules/backend.js';
const supabase = await backend();
const $ = id => document.getElementById(id);
const money = n => '$' + Number(n).toFixed(2);
const colorOrder = ['W', 'U', 'B', 'R', 'G'];
const colorNames = {
  W: 'White',
  U: 'Blue',
  B: 'Black',
  R: 'Red',
  G: 'Green'
};
let user = null,
  lists = [],
  activeId = null,
  items = [],
  channel = null,
  hostedLists = [];
let generation = 0,
  syncing = false;
let ready = false, selection = 0, historyRows = [], connected = false;
$('priorityFilter').innerHTML += priorityOptions();
$('cardPriority').innerHTML = priorityOptions('Normal');
$('priorityFilter').onchange = render;

function selectList(id) {
  if (id === activeId && ready) return;
  ++selection;
  activeId = id;
  items = [];
  historyRows = [];
  ready = false;
  $('lastRefresh').textContent = '';
  $('addCardDialog').close();
  $('buyDialog').close();
  $('receiptDialog').close();
  render();
}
let recoveryMode = false;

// Authentication display helpers
function showAuthView(view) {
  for (const name of ['login', 'requestReset', 'recovery']) $(name + 'View').hidden = name !== view;
  $('authError').textContent = '';
  $('authNotice').textContent = '';
  $('authPanel').hidden = false;
  $('signedInPanel').hidden = true;
  $('app').hidden = true;
}

function authError(error) {
  $('authError').textContent = error?.message || String(error);
}

function recoveryRedirectUrl() {
  // The same hosted page receives the recovery session. Must be allowlisted in Supabase.
  return window.location.origin + window.location.pathname;
}

function message(m) {
  $('status').textContent = m;
}

function syncMessage(m) {
  $('syncState').textContent = m;
}

function html(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  } [c]));
}

const repository = listRepository(supabase);
let approved = false;
let profiles = new Map();
const pendingItems = new Set();
let itemRequest = 0;
let listRequest = 0;

// Shared lists and item loading
let saved, queue=[], draining=false, syncFailure='', cacheWarning='', expires=Infinity, expiryTimer;
let snapshotFailed=false;
let shellReady=false, verified=false;
const online=()=>navigator.onLine && verified;
const authorized=()=>approved && user && Date.now()<expires;
const waiting=id=>queue.some(e=>e.request.item===id && !e.conflict);
const hasPending=()=>queue.some(e=>e.request.list===activeId);
const shell=installShell().then(()=>{shellReady=true;},()=>{cacheWarning='Offline shell unavailable.';});

function readQueue(){
  try { queue=outbox(user.id).read(); }
  catch { syncFailure='Cannot read pending purchases. Check browser storage.'; }
}

function syncPanel(){
  const conflicts=queue.filter(e=>e.conflict).length;
  const pending=queue.length-conflicts;
  const label=snapshotFailed ? 'Refresh failed' : conflicts ? 'Conflict' : draining ? 'Syncing…' : syncFailure ? 'Sync error' :
    pending ? 'Pending Sync' : !navigator.onLine ? 'Offline' : connected && verified ? 'Live' : 'Disconnected';
  syncMessage(label+(!navigator.onLine && label!=='Offline'?' · Offline':''));
  $('syncState').dataset.state=label;
  $('refresh').textContent=queue.length||syncFailure||!online()?'Retry sync':'Refresh';
  const time=saved?.times[activeId];
  $('lastRefresh').textContent=time?'Last sync '+new Date(time).toLocaleString():'No synced copy';
  $('offlineNote').textContent=[syncFailure,cacheWarning,!online() ?
    'Other shoppers may buy the same copies while disconnected. Purchases stay on this device until confirmed.' :
    shellReady && saved?.complete && !cacheWarning ? 'Available offline on this device' : ''].filter(Boolean).join(' ');
  $('outbox').innerHTML=queue.map(({id,request:r,title,conflict})=>
    `<div class="queued"><strong>${conflict?'Conflict':'Pending Sync'} · ${r.kind==='undo'?'Undo ':''}${r.quantity} × ${html(title)}</strong>
    <small>${html(new Date(r.time).toLocaleString())} · ${r.paid!=null?money(r.paid)+' each · ':''}${html(r.vendor)} ${!conflict&&r.kind==='buy'?' · '+(r.expected-r.quantity)+' left if confirmed':''}</small>
    ${conflict?`<p>Not recorded. ${conflict.remaining==null?'Item unavailable.':Number(conflict.remaining)+' outstanding at sync.'} Check the list and receipts before recording again.</p>
    <button class="secondary" data-dismiss="${id}">Dismiss after review</button>`:''}</div>`).join('');
}

async function persist(){
  const epoch=generation;
  try { await cache(user.id,saved); }
  catch { if(epoch===generation)cacheWarning='Offline copy failed. Check available device space.'; }
}
async function preload(){
  const epoch=generation, request=listRequest;
  const current=()=>epoch===generation && request===listRequest && online() && authorized();
  for(const list of lists){
    if(!current())return;
    if(list.id===activeId)continue;
    const before=saved.times[list.id];
    const {data,error}=await supabase.rpc('shopping_snapshot',{p_list_id:list.id});
    if(!current())return;
    if(error||!data){cacheWarning='Some lists could not be cached. Refresh to retry.';break;}
    if(list.id!==activeId && before===saved.times[list.id]){
      saved.rows[list.id]=data.items;
      saved.times[list.id]=Date.now();
    }
  }
  if(!current())return;
  saved.complete=lists.every(l=>saved.rows[l.id]);
  await persist();
  await shell;
  if(current()){
    if(!shellReady)cacheWarning='Offline shell unavailable.';
    syncPanel();
  }
}

function enqueue(item,kind,quantity,paid=null,vendor=''){
  if(!authorized() || !ready || item.list_id!==activeId || waiting(item.id) ||
    !items.some(i=>i.id===item.id && i.updated_at===item.updated_at)){
    message('Item changed. Review the latest quantity first.');render();return;
  }
  const entry={id:crypto.randomUUID(),title:[item.item_name,item.set_code,item.collector_number,item.finish,activeList().name].filter(Boolean).join(' · '),
    request:{list:activeId,item:item.id,kind,quantity,expected:item.quantity,version:item.updated_at,
      paid,vendor,time:new Date().toISOString()}};
  try { outbox(user.id).save(entry); }
  catch {syncFailure='Not saved. Free device storage before trying again.';syncPanel();render();return;}
  readQueue();
  syncPanel();
  render();
  drain();
}

async function drain(){
  if(!authorized() || !online() || draining || !queue.some(e=>!e.conflict))return;
  const epoch=generation, actor=user.id, box=outbox(actor);
  draining=true;
  syncFailure='';
  syncPanel();
  try {
    while(epoch===generation && authorized() && online()){
      const entry=queue.find(e=>!e.conflict);
      if(!entry)break;
      const call=supabase.rpc('shop_purchase',{
        p_operation:entry.id,p_actor:actor,p_request:entry.request
      });
      const {data,error}=await (call.abortSignal ? call.abortSignal(AbortSignal.timeout(20000)) : call);
      if(epoch!==generation || !authorized())return;
      if(error || !['confirmed','conflict'].includes(data?.status))throw Error('No confirmation');
      if(data.status==='conflict')box.save({...entry,conflict:data});
      else box.remove(entry.id);
      readQueue();
      await loadItems();
    }
  } catch {
    if(epoch===generation)syncFailure='Purchase not confirmed. Saved on this device. Retry sync.';
  } finally {
    if(epoch===generation){
      draining=false;
      syncPanel();
      render();
    }
  }
}
window.addEventListener('storage',event=>{
  if(!authorized() || !event.key?.startsWith(outbox(user.id).prefix))return;
  readQueue();render();syncPanel();
  if(!event.newValue && online())loadItems();
});
$('outbox').onclick=({target})=>{
  const id=target.dataset.dismiss;
  if(!authorized()||!queue.some(e=>e.id===id && e.conflict))return;
  if(!confirm('Remove this rejected request from the device? No purchase will be recorded.'))return;
  outbox(user.id).remove(id);
  readQueue();syncPanel();render();
};

function buy(item){
  if(!item||item.purchased||waiting(item.id))return;
  if(item.quantity===1)return enqueue(item,'buy',1);
  $('buyForm').reset();
  $('buyTitle').textContent=item.item_name;
  $('buyInfo').textContent=[item.quantity+' outstanding',item.set_code,item.collector_number,item.finish].filter(Boolean).join(' · ');
  const count=$('copies');
  count.max=item.quantity;
  count.value=1;
  const summary=()=>{
    const n=Number(count.value);
    $('fewer').disabled=n<=1;
    $('more').disabled=n>=item.quantity;
    $('buySummary').textContent=count.checkValidity()?
      (item.quantity-n)+' left'+($('buyPaid').value?' · '+money(n*Number($('buyPaid').value))+' total':''):'Check the quantity';
    $('buyConfirm').textContent=online()?'Record purchase':'Save offline';
  };
  $('buyForm').oninput=summary;
  $('fewer').onclick=()=>{count.stepDown();summary();};
  $('more').onclick=()=>{count.stepUp();summary();};
  $('allCopies').onclick=()=>{count.value=item.quantity;summary();};
  $('buyCancel').onclick=()=>$('buyDialog').close();
  $('buyForm').onsubmit=event=>{
    event.preventDefault();
    $('buyDialog').close();
    enqueue(item,'buy',Number(count.value),$('buyPaid').value?Number($('buyPaid').value):null,$('buyVendor').value.trim());
  };
  summary();
  $('buyDialog').showModal();
}


function activeList() {
  return lists.find(x => x.id === activeId);
}

function setAuthVisible(signedIn) {
  $('authPanel').hidden = signedIn;
  $('signedInPanel').hidden = !signedIn;
  $('app').hidden = !signedIn;
}

async function loadLists(preferredId = activeId) {
  const request = ++listRequest;
  const epoch = generation;
  const {
    data,
    error
  } = !online() ? {data:saved.lists} : await supabase.from('shopping_lists').select('id,name,created_by,created_at,is_default').order(
    'created_at', {
      ascending: true
    });
  if (request !== listRequest || epoch !== generation) return;
  if (error) throw error;
  lists = data || [];
  // Keep deliberate switches across refreshes. Start each session on the owner's default.
  const personal = lists.find(l => l.is_default && l.created_by === user?.id);
  if(!preferredId && saved.defaultId===(personal?.id||null))preferredId=saved.selected;
  saved.defaultId=personal?.id||null;
  saved.lists=lists;
  for(const id of Object.keys(saved.rows))if(!lists.some(l=>l.id===id)){
    delete saved.rows[id];delete saved.times[id];
  }
  selectList(lists.find(l => l.id === preferredId)?.id || personal?.id || lists[0]?.id || null);
  $('activeList').innerHTML = lists.length ? lists.map(l =>
      `<option value="${html(l.id)}">${html(l.name)}</option>`).join('') :
    '<option value="">No shared lists yet</option>';
  $('activeList').value = activeId || '';
  $('removeList').hidden = !activeList() || activeList()?.created_by !== user?.id;
  await loadItems();
}

async function loadItems() {
  const requestedId = activeId;
  const requestId = ++itemRequest;
  const sessionGeneration = generation;
  syncMessage('Refreshing…');
  message('Refreshing checklist…');
  const current = () => requestedId === activeId && requestId === itemRequest && sessionGeneration === generation;
  try {
    const network=online();
    const {data,error} = !network ? {data:requestedId ? {items:saved.rows[requestedId],history:saved.history} : saved.history} : requestedId
      ? await supabase.rpc('shopping_snapshot',{p_list_id:requestedId})
      : await supabase.from('purchase_history').select('*');
    if (!current()) return;
    if (error || !data) throw error || Error('List no longer available.');
    const rows=requestedId ? data.items : [];
    if(!rows)throw Error('This list is not available offline.');
    if (rows.some(i=>i.list_id!==requestedId)) throw Error('Unexpected list data.');
    items=rows;
    historyRows=requestedId ? data.history : data;
    snapshotFailed=false;
    ready=Boolean(requestedId);
    saved.selected=activeId;
    if(network){
      saved.history=historyRows;
      if(ready){
        saved.rows[activeId]=structuredClone(items);
        saved.times[activeId]=Date.now();
      }
    }
    await persist();
    if(!current())return;
    render();
    syncPanel();
    message(ready ? items.length+(items.length===1?' entry in ':' entries in ')+activeList().name : 'Create a list to begin.');
  } catch(error) {
    if(!current()) return;
    ready=false;
    items=[];historyRows=[];
    snapshotFailed=true;
    syncPanel();
    message('Refresh failed. Retry with Refresh. '+error.message);
    render();
  }
}

function priorityControl(item) {
  return `<select class="priority rank${priorities.indexOf(item.priority)}" aria-label="Priority for ${html(item.item_name)}" data-priority="${html(item.id)}" ${pendingItems.has(item.id)||waiting(item.id)||!online()||!ready?'disabled':''}>${priorityOptions(item.priority)}</select>`;
}

function receipt(item){
  return html([item.quantity+' × '+item.item_name,item.set_code,item.collector_number,item.finish,item.vendor,
    item.price_paid!=null ? money(item.price_paid)+' paid each' : item.estimated_price!=null ? money(item.estimated_price)+' est. each' : 'Price unknown'].filter(Boolean).join(' · '));
}
function renderLedger(){
  const purchased=items.filter(i=>i.purchased);
  $('purchasedTitle').textContent='Purchased ('+purchased.length+')';
  $('purchases').innerHTML=purchased.map(i=>`<div class="receipt"><label><input type="checkbox" checked data-undo="${html(i.id)}" ${pendingItems.has(i.id)||waiting(i.id)||!ready?'disabled':''}> ${receipt(i)}</label>
    ${acquisition(i)}<small data-clock="${html(i.id)}">${remaining(i)}</small><button type="button" class="secondary" data-receipt="${html(i.id)}" ${pendingItems.has(i.id)||waiting(i.id)||!online()||!ready?'disabled':''}>Edit receipt</button></div>`).join('') || '<p>No purchases on this list.</p>';
  let spent=0;
  $('historyRows').innerHTML=historyRows.map(h=>{
    const i=h.snapshot;
    if (!h.undone_at && !h.restored) spent+=Number(i.price_paid||0)*i.quantity;
    const buyer=h.buyer || i.imported?.user_id || i.purchased_by || 'Unknown buyer';
    return `<div class="receipt"><strong>${html(h.list_name)} ${h.undone_at?'· Undone':''} ${h.restored?'· Imported (unverified)':''}</strong>
    <div>${receipt(i)}</div><small>${html(buyer)} · ${i.purchased_at?html(new Date(i.purchased_at).toLocaleString()):'Date unknown'}</small></div>`;
  }).join('') || 'No history yet.';
  $('spent').textContent=money(spent)+' paid across lists · excludes imports, estimates and reversals';
}
setInterval(()=>document.querySelectorAll('[data-clock]').forEach(el=>{
  const item=items.find(i=>i.id===el.dataset.clock);
  if(item) el.textContent=remaining(item);
}),60000);

// Card rendering, sorting, and totals
function colorLabel(row) {
  const cs = row.color_identity;
  return cs === null ? 'Unknown' : !cs.length ? 'Colorless' : cs.map(c => colorNames[c] || c).join(
    ' / ');
}

function colorKey(row) {
  const a = row.color_identity;
  return a === null ? '9-unknown' : !a.length ? '0-colorless' : a.length === 1 ? '1-' + colorOrder
    .indexOf(a[0]) : '2-' + a.join('');
}

function render() {
  for(const id of ['addCard','save','export','removeList','load']) $(id).disabled=!approved||!ready||(['save','export'].includes(id)&&(syncing||pendingItems.size>0))||(id==='load'&&syncing);
  for(const id of ['addCard','load','removeList','save','export']) $(id).disabled ||= hasPending();
  for(const id of ['addCard','load','removeList']) $(id).disabled ||= !online();
  $('createList').disabled=!online();
  $('loadHostedList').disabled=!online()||!$('hostedListSelect').value;
  $('saveProfile').disabled=!online();
  renderLedger();
  const mode = $('sortOrder').value;
  const filter=$('priorityFilter').value;
  const outstanding=items.filter(i=>!i.purchased && (!filter||i.priority===filter));
  const cards=outstanding.filter(i=>i.item_type==='card'), extras=outstanding.filter(i=>i.item_type!=='card');
  const rank=(a,b)=>priorities.indexOf(a.priority)-priorities.indexOf(b.priority);
  if(mode==='priority') extras.sort(rank);
  cards.sort((a, b) => { //sorts cards
    const nameDifference = a.item_name.localeCompare(b.item_name);

    const deckDifference = (a.deck || '').localeCompare(b.deck || '');

    const colorDifference = colorKey(a).localeCompare(colorKey(b));

    switch (mode) {
      case 'priority': return rank(a,b)||nameDifference;
      case 'alpha':
        return nameDifference;
      case 'color':
        // Color identity → Card name
        return colorDifference || nameDifference;

      case 'deck-color':
        // Color identity → Deck → Card name
        return colorDifference || deckDifference || nameDifference;

      case 'deck':
        // Deck → Card name
        return deckDifference || nameDifference;

      case 'price-asc':
      case 'price-desc': {
        const priceA = a.estimated_price == null
          ? null
          : Number(a.estimated_price);

        const priceB = b.estimated_price == null
          ? null
          : Number(b.estimated_price);

        // Unpriced cards always appear last.
        if (priceA === null && priceB !== null) return 1;
        if (priceB === null && priceA !== null) return -1;

        if (priceA !== null && priceB !== null) {
          const difference = mode === 'price-asc'
            ? priceA - priceB
            : priceB - priceA;

          if (difference !== 0) return difference;
        }

        // Alphabetical tie-breaker.
        return nameDifference;
      }

      default:
        return nameDifference;
    }
  });


  $('listHeading').firstChild.textContent = (activeList()?.name || 'Card checklist') + ' — cards ';
  
  $('cardCount').textContent = `(${cards.length} ${cards.length===1?'card':'cards'})`;
  
  const tbody = $('cardRows');
    
  tbody.innerHTML = cards.length
    ? cards.map(card => {

        const url = card.scryfall_id && !card.collector_number
          ? 'https://scryfall.com/card/'+encodeURIComponent(card.scryfall_id)
          : card.set_code && card.collector_number
          ? `https://scryfall.com/card/${encodeURIComponent(card.set_code.toLowerCase())}/${encodeURIComponent(card.collector_number)}`
          : 'https://scryfall.com/search?q=' + encodeURIComponent(`!"${card.item_name}"`);
        
        const purchased = card.purchased ? 'checked' : '';
        const pending = pendingItems.has(card.id) || waiting(card.id) || !ready ? 'disabled' : '';
        const searchText = `${card.deck} ${card.item_name} ${card.notes || ''}`.toLowerCase();

        const notes = card.notes ? `<small>${html(card.notes)}</small>` : '';

        const printing = card.scryfall_id && !card.collector_number
          ? `<small>Printing: ${html(card.scryfall_id)} · ${html(card.finish)}</small>`
          : card.set_code
          ? `<small>Requested printing: ${html(card.set_code.toUpperCase())} ${html(card.collector_number || '')}${card.finish ? ` · ${html(card.finish)}` : ''}</small>`
          : card.finish
            ? `<small>Preferred finish: ${html(card.finish)}</small>`
            : '';


        return `
          <tr data-id="${html(card.id)}" data-search="${html(searchText)}" class="${purchased}">
            <td>${card.quantity===1
              ? `<input class="check" type="checkbox" ${pending} aria-label="Bought ${html(card.item_name)}">`
              : `<button type="button" class="buy" data-buy="${html(card.id)}" ${pending} aria-label="Buy copies of ${html(card.item_name)}">Buy</button>`}</td>
            <td>${Number(card.quantity)}${waiting(card.id)?'<small>Pending</small>':''}</td>
            <td><a class="name" href="${html(url)}" target="_blank" rel="noopener">${html(card.item_name)}</a>${priorityControl(card)}${notes}${printing}${acquisition(card)}</td>
            <td>${html(card.deck || 'Unassigned')}</td>
            <td class="identity">${html(colorLabel(card))}</td>
            <td class="price"><span class="estimate">${card.estimated_price != null ? money(card.estimated_price) : '—'}</span><small><a href="${html(url)}" target="_blank" rel="noopener">View printings</a></small></td>
            <td><button type="button" class="danger delete-item" ${pending} ${online()?'':'disabled'} aria-label="Remove ${html(card.item_name)}">Remove</button></td>
          </tr>
        `;
      }).join('') : '';


  $('otherSection').hidden = !extras.length;
  
  $('extraRows').innerHTML = extras.map(e =>
    `<div class="extra" data-id="${html(e.id)}"><label><input class="extra-check" type="checkbox" ${e.purchased?'checked':''} ${pendingItems.has(e.id)||waiting(e.id)||!ready?'disabled':''}> ${e.quantity} × ${html(e.item_name)}</label>${priorityControl(e)}</div>`
    ).join('');
  
  filterCards();
  totals();
}

function filterCards() {
  const query = $('search').value.trim().toLowerCase();
  let visible = 0;
  for (const row of $('cardRows').querySelectorAll('tr[data-search]')) {
    const match = row.dataset.search.includes(query);
    row.classList.toggle('hidden', !match);
    if (match) visible++;
  }
  $('cardTable').hidden = !visible;
  $('emptyCards').hidden = !ready || visible > 0;
  if (!ready || visible) return;
  const hasCards = items.some(i => i.item_type === 'card' && !i.purchased);
  $('emptyCards').textContent = hasCards ? 'No cards match your filters.'
    : items.some(i => i.item_type === 'card') ? 'All cards purchased.'
    : online() ? 'No cards yet. Use Add Card to get started.' : 'No cards yet. Reconnect to add cards.';
}

function totals() {
  const cards = items.filter(x => x.item_type === 'card');
  const copies = rows=>rows.reduce((sum,item)=>sum+item.quantity,0);
  const checked = copies(items.filter(x=>x.purchased));
  const priced = cards.filter(x => x.estimated_price != null);
  const remaining = priced.filter(x => !x.purchased).reduce((n, x) => n + Number(x
    .estimated_price) * x.quantity, 0);
  $('progress').textContent = checked + ' / ' + copies(items);
  $('priced').textContent = priced.length + ' / ' + cards.length;
  $('remaining').textContent = priced.length ? money(remaining) + ' (priced cards only)' :
    'Not priced yet';
}

// Item updates and live synchronization
function acquisition(item) {
  if (!item.purchased) return '';
  if (item.imported) return '<small>Imported · unverified · '+html(item.imported.buyer||item.imported.user_id||'Unknown buyer')+' · '+html(item.purchased_at ? new Date(item.purchased_at).toLocaleString() : 'Date unknown')+'</small>';
  const name = item.purchased_by ? (profiles.get(item.purchased_by) || 'Checklist member') : null;
  const label = name ? 'Acquired — marked by ' + name : item.purchased_at
    ? 'Acquired — purchaser no longer available' : 'Acquired — legacy acquisition (purchaser unknown)';
  return '<small class="acquisition">' + html(label) +
    (item.purchased_at ? ' · <time datetime="' + html(item.purchased_at) + '">' + html(new Date(item.purchased_at).toLocaleString()) + '</time>' : '') + '</small>';
}

async function loadProfiles() {
  const epoch = generation;

  const { data, error } = await supabase
    .from('wishclaw_profiles')
    .select('user_id,display_name');

  if (error) {
    throw error;
  }

  if (epoch !== generation) {
    return;
  }

  profiles = new Map(
    (data || []).map(profile => [
      profile.user_id,
      profile.display_name
    ])
  );

  const currentDisplayName = profiles.get(user?.id) || '';

  $('displayName').value = currentDisplayName;

  // Only show setup for users without a display name.
  $('displayNameSetup').hidden =
    currentDisplayName.trim().length > 0;

  render();
}

async function patchItem(id, changes) {
  const item = items.find(i=>i.id===id && i.list_id===activeId);
  if (!authorized() || !online() || !ready || !item || pendingItems.has(id)) return;
  const token=selection;
  const before={...item};
  Object.assign(item, changes);
  if(changes.purchased) item.purchased_by=user.id;
  const epoch = generation;
  const listId = activeId;
  pendingItems.add(id);
  render();
  syncMessage('Saving…');
  try {
    const { error } = await supabase.from('shopping_list_items').update(changes)
      .eq('id', id).eq('list_id', listId).eq('updated_at',before.updated_at).select().single();
    if (error) throw error;
    if (epoch !== generation) return;
    if (selection===token) await loadItems();
  } catch (error) {
    if(epoch===generation && token===selection) {
      Object.assign(item,before);
      await loadItems();
      if(token===selection) message('Save failed: '+error.message);
    }
  } finally {
    pendingItems.delete(id);
    if (epoch === generation) render();
  }
}

async function refresh(){
  if(!user || Date.now()>=expires)return;
  const epoch=generation;
  if(!saved || !navigator.onLine){syncPanel();render();return;}
  syncMessage('Syncing…');
  try{
    const {data,error}=await supabase.from('checklist_members').select('user_id').eq('user_id',user.id).maybeSingle();
    if(epoch!==generation || !navigator.onLine)return;
    if(error)throw error;
    if(!data){
      await handleSession(null);
      authError(Error('Approved membership required.'));
      return;
    }
    verified=approved=true;
    syncFailure='';
    cacheWarning='';
    setAuthVisible(true);
    await Promise.all([loadLists(),loadProfiles()]);
    if(epoch!==generation)return;
    saved.profiles=[...profiles];
    if(ready)preload().catch(()=>{if(epoch===generation)cacheWarning='Unable to cache every list.';});
    await drain();
  }catch(e){
    if(epoch!==generation)return;
    verified=false;
    syncFailure='Unable to sync. Check connection and retry.';
    syncPanel();render();
    message(syncFailure);
    if(!approved){
      $('authPanel').hidden=false;
      $('authError').textContent=syncFailure+' Reload to retry.';
    }
  }
}
function realtime() {
  connected=false;
  if(channel) supabase.removeChannel(channel);
  const stream=channel=supabase.channel('shopping-change-'+user.id+'-'+Date.now());
  for(const table of ['wishclaw_profiles','shopping_list_items','shopping_lists']){
    stream.on('postgres_changes',{event:'*',schema:'public',table},()=>{
      if(channel!==stream || !navigator.onLine)return;
      if(table==='shopping_list_items') loadItems(); else refresh();
    });
  }
  stream.subscribe(status=>{
    if(channel!==stream || !navigator.onLine)return;
    connected=status==='SUBSCRIBED';
    if(connected) refresh();
    else syncPanel();
  });
}
$('refresh').onclick=async()=>{
  await refresh();
  if(verified && !connected)realtime();
};
window.addEventListener('offline',()=>{
  verified=connected=false;
  ++itemRequest;++listRequest;
  if(approved){syncPanel();render();}
});
window.addEventListener('online',()=> $('refresh').click());
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden && user){
    if(Date.now()>=expires)handleSession(null);
    else $('refresh').click();
  }
});

// Account sessions and authentication events
async function handleSession(session) {
  if(recoveryMode)return;
  clearTimeout(expiryTimer);
  expires=session?.expires_at ? session.expires_at*1000 : Infinity;
  const next=Date.now()<expires ? session?.user : null;
  if(next && Number.isFinite(expires)){
    expiryTimer=setTimeout(()=>handleSession(session),Math.min(2147483647,expires-Date.now()));
  }
  if(user?.id===next?.id && next)return;
  const epoch=++generation;
  const cleanup=user ? cache(user.id,null).catch(()=>{}) : null;
  user=next;
  approved=verified=connected=ready=draining=snapshotFailed=false;
  syncFailure='';
  queue=[];
  saved=null;
  lists=[];
  profiles.clear();
  pendingItems.clear();
  selectList(null);
  listTools.close();
  $('activeList').replaceChildren();
  $('outbox').replaceChildren();
  $('search').value='';
  $('offlineNote').textContent='';
  $('lastRefresh').textContent='';
  for(const id of ['buyForm','receiptForm','creationForm','addCardForm'])$(id).reset();
  for(const id of ['buyTitle','buyInfo','receiptName','creationPreview','singleCardPreview'])$(id).replaceChildren();
  $('displayName').value='';
  $('displayNameSetup').hidden=true;
  $('status').textContent='';
  $('accountName').textContent='';
  if(channel)supabase.removeChannel(channel);
  channel=null;
  setAuthVisible(Boolean(user));
  if(!user){
    if(session)authError(Error('Session expired. Reconnect and sign in.'));
    return cleanup;
  }
  $('accountName').textContent=user.email||'Signed in';
  $('authPanel').hidden=true;
  $('app').hidden=true;
  const cached=await cache(user.id).catch(()=>null);
  if(epoch!==generation)return;
  saved=cached || {rows:{},times:{},lists:[],profiles:[],history:[]};
  readQueue();
  if(!navigator.onLine){
    if(!cached){
      $('authPanel').hidden=false;
      authError(Error('Reconnect to verify membership and download your lists.'));
      return;
    }
    approved=true;
    profiles=new Map(saved.profiles);
    $('app').hidden=false;
    await loadLists(saved.selected);
    syncPanel();
    return;
  }
  await refresh();
  if(epoch===generation && approved)realtime();
}
$('authForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('authError').textContent = '';
  $('authNotice').textContent = '';
  $('signIn').disabled = true;
  try {
    const {
      error
    } = await supabase.auth.signInWithPassword({
      email: $('email').value.trim(),
      password: $('password').value
    });
    if (error) throw error;
  } catch (error) {
    authError(error);
  } finally {
    $('signIn').disabled = false;
  }
});
$('showReset').onclick = () => {
  showAuthView('requestReset');
  $('resetEmail').value = $('email').value.trim();
};
$('backToLogin').onclick = () => showAuthView('login');
$('requestResetForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('authError').textContent = '';
  $('authNotice').textContent = '';
  $('sendReset').disabled = true;
  try {
    const {
      error
    } = await supabase.auth.resetPasswordForEmail($('resetEmail').value.trim(), {
      redirectTo: recoveryRedirectUrl()
    });
    if (error) throw error;
    $('authNotice').textContent =
      'If that email belongs to an account, a password link has been sent. Open the link on this website to set your password. Check spam if needed.';
  } catch (error) {
    authError(error);
  } finally {
    $('sendReset').disabled = false;
  }
});
$('newPasswordForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('authError').textContent = '';
  $('authNotice').textContent = '';
  const password = $('newPassword').value;
  if (password !== $('confirmPassword').value) {
    authError('Passwords do not match.');
    return;
  }
  if (password.length < 8) {
    authError('Use at least eight characters.');
    return;
  }
  $('updatePassword').disabled = true;
  try {
    const {
      error
    } = await supabase.auth.updateUser({
      password
    });
    if (error) throw error;
    // Explicitly sign out; next login uses the newly chosen password.
    recoveryMode = false;
    const signOutResult = await supabase.auth.signOut();
    $('newPassword').value = '';
    $('confirmPassword').value = '';
    showAuthView('login');
    $('authNotice').textContent = signOutResult.error ?
      'Password saved. You can now sign in using your new password. (' + signOutResult.error
      .message + ')' :
      'Password saved! Sign in with your email and new password.';
  } catch (error) {
    authError(error);
  } finally {
    $('updatePassword').disabled = false;
  }
});
$('signOut').onclick = async () => {
  if(queue.length && !confirm('Unconfirmed requests will remain on this device until you sign in again. Sign out?'))return;
  await handleSession(null);
  const {error} = await supabase.auth.signOut({scope:'local'});
  if (error) message(error.message);
};
supabase.auth.onAuthStateChange((event, session) => {
  if (event === 'PASSWORD_RECOVERY') {
    handleSession(null);
    recoveryMode = true;
    generation++;
    user = null;
    approved = false;
    listTools.close();
    if (channel) {
      supabase.removeChannel(channel);
      channel = null;
    }
    showAuthView('recovery');
    return;
  }
  if (['INITIAL_SESSION', 'SIGNED_IN', 'SIGNED_OUT','TOKEN_REFRESHED'].includes(event)) {
    setTimeout(() => {
      if (!recoveryMode) handleSession(session);
    }, 0);
  }
});
setAuthVisible(false);
// If a recovery link returns with an error, display its reason rather than a blank login.
const urlParams = new URLSearchParams(window.location.hash.replace(/^#/, '') || window.location
  .search.replace(/^\?/, ''));
if (urlParams.has('error_description')) {
  showAuthView('login');
  authError(decodeURIComponent(urlParams.get('error_description')));
}

// Checklist controls
$('activeList').addEventListener('change', async e => {
  ++listRequest;
  selectList(e.target.value || null);
  $('removeList').hidden = !activeList() || activeList()?.created_by !== user.id;
  await loadItems().catch(error => message('Could not load list: ' + error.message));
});
$('app').addEventListener('click',({target})=>{
  if(target.dataset.buy)buy(items.find(i=>i.id===target.dataset.buy));
});
$('app').addEventListener('change',({target})=>{
  if(target.matches('.check,.extra-check')){
    target.checked=false;
    buy(items.find(i=>i.id===target.closest('[data-id]').dataset.id));
  }
  if(target.dataset.priority)patchItem(target.dataset.priority,{priority:target.value});
  if(target.dataset.undo){
    const item=items.find(i=>i.id===target.dataset.undo);
    if(item)enqueue(item,'undo',item.quantity);
  }
});
$('purchases').onclick=({target})=>{
  const item=items.find(i=>i.id===target.dataset.receipt && i.purchased);
  if(!item || !ready)return;
  $('receiptName').textContent=item.item_name;
  $('paid').value=item.price_paid??'';
  $('vendor').value=item.vendor??'';
  $('receiptForm').onsubmit=event=>{
    event.preventDefault();
    $('receiptDialog').close();
    if(!items.some(i=>i.id===item.id && i.updated_at===item.updated_at && i.purchased)){
      message('This purchase changed. Reopen the receipt.');
      return;
    }
    patchItem(item.id,{price_paid:$('paid').value===''?null:Number($('paid').value),vendor:$('vendor').value.trim()||null});
  };
  $('receiptDialog').showModal();
};
$('closeReceipt').onclick=()=>$('receiptDialog').close();
$('sortOrder').onchange = render;
$('search').oninput = filterCards;

$('cardRows').addEventListener('click', async event => {
  const button = event.target.closest('.delete-item');
  const row = button?.closest('tr[data-id]');
  if (!row || !ready || !authorized() || !online() || pendingItems.has(row.dataset.id)) return;
  const item = items.find(value => value.id === row.dataset.id);
  if (!item || !confirm('Remove “' + item.item_name + '” from this shared list? This affects everyone.')) return;
  const epoch = generation;
  const token=selection;
  pendingItems.add(item.id);
  render();
  try {
    if(!ready || item.list_id!==activeId)return;
    await repository.remove(activeId, item.id, item.updated_at);
    if(token!==selection)return;
    await loadItems();
    if (epoch !== generation || selection!==token || !ready) return;
    message('Card removed.');
  } catch (error) { if (epoch === generation && selection===token) message('Remove failed: ' + error.message); }
  finally { pendingItems.delete(item.id); if (epoch === generation) render(); }
});

$('profileForm').onsubmit = async event => {
  event.preventDefault();
  if (!approved) return;
  const epoch = generation;
  $('saveProfile').disabled = true;
  try {
    const profile = await repository.saveProfile(user.id, $('displayName').value);
    if (epoch !== generation) return;
    profiles.set(profile.user_id, profile.display_name);
    $('displayNameSetup').hidden = true;
    $('profileStatus').textContent = 'Display name saved.';
    render();
  } catch (error) { $('profileStatus').textContent = 'Could not save display name: ' + error.message; }
  finally { $('saveProfile').disabled = false; }
};

// Import uploaded JSON and manage shared lists
async function importList(raw, suggestedName) {
  if (!approved) throw Error('Sign in with an approved account first.');
  listTools.openCreation(raw, raw?.name || raw?.title || suggestedName);
}
$('removeList').onclick = async () => {
  const list = activeList();
  const token=selection;
  if (!online() || !ready || !list || list.created_by !== user?.id) return;
  if (!confirm(
      `Permanently delete “${list.name}” and its active items? Purchase history will remain. This affects everyone.`))
return;
  const {error} = await supabase.from('shopping_lists').delete().eq('id', list.id).eq('created_by',user.id).select().single();
  if(token!==selection)return;
  if (error) message('Delete failed: ' + error.message);
  else { selectList(null); await loadLists(null).catch(e=>message(e.message)); }
};

// Hosted JSON list catalog
async function loadHostedLists() {
  try {
    const response = await fetch(new URL('card-lists.json', document.baseURI), {
      cache: 'no-cache'
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    const manifest = await response.json();
    const entries = Array.isArray(manifest) ? manifest : manifest.lists;
    if (!Array.isArray(entries)) throw Error('Invalid lists catalog.');
    const base = new URL('.', document.baseURI);
    hostedLists = entries.filter(x => {
      if (!x || typeof x.name !== 'string' || typeof x.file !== 'string') return false;
      if (x.file.startsWith('/') || x.file.split('/').includes('..')) return false;
      const url = new URL(x.file, base);
      return url.origin === base.origin && url.pathname.startsWith(base.pathname);
    });
    $('hostedListSelect').innerHTML = '<option value="">Choose a hosted JSON list…</option>' +
      hostedLists.map((x, i) => `<option value="${i}">${html(x.name)}</option>`).join('');
  } catch (e) {
    $('hostedListSelect').innerHTML = '<option value="">No hosted JSON lists found</option>';
  }
}
$('hostedListSelect').onchange = e => $('loadHostedList').disabled = !e.target.value;
$('loadHostedList').onclick = async () => {
  const epoch=generation;
  const index = Number($('hostedListSelect').value),
    entry = hostedLists[index];
  if (!entry) return;
  try {
    const response = await fetch(new URL(entry.file, new URL('.', document.baseURI)), {
      cache: 'no-cache'
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    const data=await response.json();
    if(epoch===generation)await importList(data, entry.name);
  } catch (e) {
    message('Could not import hosted list: ' + e.message);
  }
};

// JSON and CSV exports
function download(name, contents, type) {
  const a = document.createElement('a'),
    blob = new Blob([contents], {
      type
    });
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove()
  }, 1000);
}
$('save').onclick = () => {
  if(ready&&!syncing&&!pendingItems.size&&!hasPending())download(activeList().name+'-backup.json',JSON.stringify(backup(activeList(),items,historyRows),null,2),'application/json');
};
$('export').onclick = () => {
  if(!ready||syncing||pendingItems.size||hasPending())return;
  const esc = x => '"' + String(x ?? '').replace(/"/g, '""') + '"';
  const data = [
    ['List', 'Deck', 'Qty', 'Item', 'Notes', 'Bought', 'Scryfall estimate each', 'Paid each','Finish','Set','Number','Scryfall ID','Priority','Buyer','Purchased at','Vendor']
  ];
  items.forEach(x => data.push([activeList()?.name, x.deck, x.quantity, x.item_name, x.notes, x
    .purchased, x.estimated_price, x.price_paid,x.finish,x.set_code,x.collector_number,x.scryfall_id,x.priority,x.imported?.buyer||x.imported?.user_id||profiles.get(x.purchased_by)||x.purchased_by,x.purchased_at,x.vendor
  ]));
  download((activeList()?.name || 'MagicCon') + '.csv', data.map(r => r.map(esc).join(',')).join(
    '\r\n'), 'text/csv');
};

// Scryfall pricing

const SCRYFALL_BATCH_SIZE = 8;
const SCRYFALL_REQUEST_DELAY = 700;

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function batchItems(array, size) {
  const batches = [];

  for (let i = 0; i < array.length; i += size) {
    batches.push(array.slice(i, i + size));
  }

  return batches;
}


async function loadPrices() {
  if(syncing||!ready)return;
  const token=selection;
  syncing = true;
  render();

  const listId = activeId;
  const epoch = generation;

  const cards = items.filter(card =>
    card.item_type === 'card'
  );

  let updated = 0;
  let unavailable = 0;
  let requests = 0;
  let rateLimited = false;

  const stillActive = () =>
    token===selection && activeId === listId && generation === epoch;

  // Apply the existing request delay to all Scryfall calls.
  async function scryfallRequest(url) {
    if (requests > 0) await wait(SCRYFALL_REQUEST_DELAY);
    requests++;

    const response = await fetch(url, {signal:AbortSignal.timeout(20000),
      headers: { Accept: 'application/json' }
    });

    if (response.status === 429) {
      rateLimited = true;
      throw Error('Scryfall rate limit reached.');
    }

    if (!response.ok) {
      throw Error(`Scryfall returned HTTP ${response.status}`);
    }

    return response.json();
  }

  function getPreference(card) {
    const notes = (card.notes || '').toLowerCase();

    const finish = card.finish?.toLowerCase() ||
      (notes.includes('confetti') ? 'confetti' :
       notes.includes('nonfoil') ? 'nonfoil' :
       notes.includes('etched') ? 'etched' :
       notes.includes('foil') ? 'foil' : '');

    const secretLair = /\bsecret lair\b|\bsld\b/i.test(notes);

    return { finish, secretLair };
  }

  function getPrice(printing, finish) {
    const field = {
      nonfoil: 'usd',
      foil: 'usd_foil',
      confetti: 'usd_foil',
      etched: 'usd_etched'
    };

    const fields = finish
      ? [field[finish]]
      : ['usd', 'usd_foil', 'usd_etched'];

    const prices = fields
      .map(key => printing.prices?.[key])
      .filter(value => value != null)
      .map(Number)
      .filter(value => Number.isFinite(value) && value > 0);

    return prices.length ? Math.min(...prices) : null;
  }

  function matchesName(printing, name) {
    return [
      printing.name,
      ...(printing.card_faces || []).map(face => face.name)
    ].some(value => value.toLowerCase() === name.toLowerCase());
  }

  function getResult(printing, finish) {
    return {
      price: getPrice(printing, finish),
      colorIdentity: Array.isArray(printing.color_identity)
        ? colorOrder.filter(color => printing.color_identity.includes(color))
        : null
    };
  }

  async function saveResult(card, result) {
    if (!stillActive()) return;

    const changes = {};

    if (result.price != null) {
      changes.estimated_price = result.price;
    }

    if (result.colorIdentity != null) {
      changes.color_identity = result.colorIdentity;
    }

    if (result.price == null) {
      unavailable++;
      return;
    }

    const { error } = await supabase
      .from('shopping_list_items')
      .update(changes)
      .eq('id', card.id)
      .eq('updated_at',card.updated_at)
      .eq('list_id', listId)
      .select()
      .single();

    if (error) {
      unavailable++;
      console.warn('Could not save price:', card.item_name, error);
      return;
    }

    if (!stillActive()) return;

    const local=items.find(item=>item.id===card.id && item.updated_at===card.updated_at);
    if(local)Object.assign(local,changes);

    updated++;
  }

  // Exact printings are handled individually.
  const exactCards = cards.filter(card =>
    card.scryfall_id || (card.set_code && card.collector_number)
  );

  // Everything else uses the existing batched search.
  // Set-only requests are restricted to their requested set.
  const flexibleCards = cards.filter(card =>
    !card.scryfall_id && !(card.set_code && card.collector_number)
  );

  const groups = new Map();

  for (const card of flexibleCards) {
    const { finish, secretLair } = getPreference(card);
    const setCode = (card.set_code || '').toLowerCase();
    const groupKey = JSON.stringify([finish, secretLair, setCode]);

    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        finish,
        secretLair,
        setCode,
        cards: []
      });
    }

    groups.get(groupKey).cards.push(card);
  }

  const batches = [];

  for (const group of groups.values()) {
    const names = [...new Set(group.cards.map(card => card.item_name))];

    for (const batch of batchItems(names, SCRYFALL_BATCH_SIZE)) {
      batches.push({ ...group, names: batch });
    }
  }

  try {
    // ----------------------------------------
    // 1. Price exact printings
    // ----------------------------------------

    for (let i = 0; i < exactCards.length; i++) {
      if (!stillActive()) break;

      const card = exactCards[i];
      const { finish } = getPreference(card);

      message(`Checking exact printing ${i + 1}/${exactCards.length}: ${card.item_name}…`);

      try {
        const set = encodeURIComponent(card.set_code);
        const number = encodeURIComponent(card.collector_number);

        const printing = await scryfallRequest(
          `https://api.scryfall.com/cards/${card.scryfall_id || set+'/'+number}`
        );

        if (!stillActive()) break;

        if (!matchesName(printing, card.item_name)) {
          unavailable++;
          console.warn('Printing name mismatch:', card.item_name);
          continue;
        }

        if ((card.scryfall_id && printing.id !== card.scryfall_id) || (card.set_code && printing.set!==card.set_code) || (card.collector_number && printing.collector_number!==card.collector_number)) {
          unavailable++;
          console.warn('Printing ID mismatch:', card.item_name);
          continue;
        }

        if (printing.digital || !printing.games?.includes('paper')) {
          unavailable++;
          continue;
        }

        if (!matchesFinish(printing, finish)) {
          unavailable++;
          console.warn('Requested finish unavailable:', card.item_name, finish);
          continue;
        }

        await saveResult(card, getResult(printing, finish));
      } catch (error) {
        if (rateLimited) break;
        unavailable++;
        console.warn('Exact printing lookup failed:', card.item_name, error);
      }
    }

    // ----------------------------------------
    // 2. Price flexible printings in batches
    // ----------------------------------------

    if (!rateLimited) {
      for (let i = 0; i < batches.length; i++) {
        if (!stillActive()) break;

        const batch = batches[i];

        const escapeName = name =>
          name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

        const query =
          '(' +
          batch.names.map(name => `!"${escapeName(name)}"`).join(' OR ') +
          ') game:paper' +
          (batch.setCode ? ` set:${batch.setCode}` :
           batch.secretLair ? ' set:sld' : '') +
          (batch.finish === 'foil' ? ' finish:foil' : '') +
          (batch.finish === 'etched' ? ' finish:etched' : '') +
          (batch.finish === 'confetti' ? ' is:confetti' : '');

        let url = 'https://api.scryfall.com/cards/search?' +
          new URLSearchParams({
            q: query,
            unique: 'prints',
            order: 'usd',
            dir: 'asc'
          });

        const results = new Map();

        message(`Checking Scryfall batch ${i + 1}/${batches.length}…`);

        while (url && stillActive()) {
          let data;

          try {
            data = await scryfallRequest(url);
          } catch (error) {
            if (rateLimited) break;

            // A search with no results returns HTTP 404.
            if (/HTTP 404/.test(error.message)) {
              unavailable += batch.cards.filter(card =>
                batch.names.includes(card.item_name)
              ).length;
              url = null;
              break;
            }

            throw error;
          }

          for (const printing of data.data || []) {
            if (!printing.games?.includes('paper') || printing.digital) continue;

            if(batch.setCode && batch.setCode!==printing.set)continue;
            const name = batch.names.find(candidate =>
              matchesName(printing, candidate)
            );

            if (!name) continue;
            if (!matchesFinish(printing, batch.finish)) continue;

            const result = getResult(printing, batch.finish);

            const current = results.get(name) || {
              price: null,
              colorIdentity: null
            };

            if (
              result.price != null &&
              (current.price == null || result.price < current.price)
            ) {
              current.price = result.price;
            }

            if (result.colorIdentity != null) {
              current.colorIdentity = result.colorIdentity;
            }

            results.set(name, current);
          }

          url = data.has_more ? data.next_page : null;
        }

        if (rateLimited || !stillActive()) break;

        for (const card of batch.cards) {
          if (!batch.names.includes(card.item_name)) continue;

          const result = results.get(card.item_name);

          if (!result) {
            unavailable++;
            continue;
          }

          await saveResult(card, result);
        }

        render();
      }
    }

    // ----------------------------------------
    // 3. Final status
    // ----------------------------------------

    if (stillActive()) {
      if (rateLimited) {
        message(
          'Scryfall rate limit reached. Saved completed results; ' +
          'please try again later.'
        );
      } else {
        message(
          `Pricing finished: ${updated} updated, ${unavailable} unavailable.`
        );
      }
    }
  } catch (error) {
    if (stillActive()) {
      message('Scryfall pricing stopped: ' + error.message);
      console.error('Wishclaw pricing error:', error);
    }
  } finally {
    syncing = false;
    if(stillActive()){
      const summary=$('status').textContent;
      await loadItems();
      if(stillActive() && ready)message(summary);
    }
    render();
  }
}


const listTools = setupListTools({
  canWrite: () => authorized() && online(),
  activeId: () => activeId,
  async create(name, cards, restore) {
    if (!authorized() || !online()) throw Error('Reconnect before changing lists.');
    const epoch = generation;
    const token=selection;
    const id = restore ? await repository.restore(name,restore) : await repository.create(name, cards);
    if(token!==selection)return;
    if (epoch !== generation) return;

    try {
      await loadLists(id);
      if(activeId===id && ready)message(restore?'Restored list opened.':'Created “' + name + '”. Everyone can see it now.');
    } catch (error) { message('List created, but refresh failed. Reload the page: ' + error.message); }
  },
  async add(listId, card, merge) {
    if (!authorized() || !online()) throw Error('Reconnect before changing lists.');
    const epoch = generation;
    if(!ready||activeId!==listId)throw Error('List changed.');
    const token=selection;
    await repository.add(listId, card, merge);
    if (epoch !== generation) return;
    try {
      if(token!==selection)return;
      await loadItems();
      if(token===selection&&ready)message('Card added to the shared list.');
    } catch (error) { message('Card added, but refresh failed. Reload the page: ' + error.message); }
  }
});

// Startup
$('load').onclick = loadPrices;
loadHostedLists();
