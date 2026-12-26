import {refreshDaily} from './modules/daily-prices.js';
import {artSession, closeArt, showArt, watchArt} from './modules/artwork.js';
import {cache,outbox,installShell} from './modules/offline.js';
import {request as scryfallRequest} from './modules/scryfall.js';
import {updatePrices} from './modules/pricing.js';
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

const ALL='all';
const combined=()=>activeId===ALL;
const sourceName=item=>lists.find(list=>list.id===item.list_id)?.name;
const inView=item=>item && (combined() ? Boolean(sourceName(item)) : item.list_id===activeId);
const sourceLabel=item=>combined() ? `<small class="source">${html(sourceName(item))}</small>` : '';

function viewControls(){
  const shopping=Boolean(approved && saved?.shopping);
  const compact=Boolean(approved && saved?.compact);
  document.body.classList.toggle('shopping',shopping);
  document.body.classList.toggle('compact',compact);
  document.body.classList.toggle('combined',combined());
  $('shopMode').textContent=shopping?'Exit shopping':'Shopping mode';
  $('shopMode').setAttribute('aria-pressed',shopping);
  $('compact').setAttribute('aria-pressed',compact);
  $('expanded').setAttribute('aria-pressed',!compact);
  const name=approved && (profiles.get(user?.id)||user?.email);
  $('greeting').textContent=name?'Hello, '+name+'!':'';
  $('search').placeholder=combined()?'Search all lists…':'Search cards, printings or notes';
}
for(const id of ['shopMode','compact','expanded']){
  $(id).onclick=()=>{
    if(!authorized() || !saved)return;
    if(id==='shopMode')saved.shopping=!saved.shopping;
    else saved.compact=id==='compact';
    viewControls();
    persist();
    if(id==='shopMode')window.scrollTo(0,0);
  };
}

function selectList(id) {
  if (id === activeId && ready) return;
  ++selection;
  activeId = id;
  items = [];
  historyRows = [];
  ready = false;
  $('lastRefresh').textContent = '';
  closeArt();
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
const hasPending=()=>queue.some(e=>combined() || e.request.list===activeId);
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
  const time=combined() && lists.length ? Math.min(...lists.map(l=>saved?.times[l.id]||0)) : saved?.times[activeId];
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
    if(combined() || list.id===activeId)continue;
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
  if(!authorized() || !ready || !inView(item) || waiting(item.id) ||
    !items.some(i=>i.id===item.id && i.list_id===item.list_id && i.updated_at===item.updated_at)){
    message('Item changed. Review the latest quantity first.');render();return;
  }
  const entry={id:crypto.randomUUID(),title:[item.item_name,item.set_code,item.collector_number,item.finish,sourceName(item)].filter(Boolean).join(' · '),
    request:{list:item.list_id,item:item.id,kind,quantity,expected:item.quantity,version:item.updated_at,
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
  if(item.item_type!=='card' && item.quantity===1)return enqueue(item,'buy',1);
  $('buyForm').reset();
  $('buyTitle').textContent=item.item_name;
  $('buyInfo').textContent=[sourceName(item),item.quantity+' outstanding',item.set_code,item.collector_number,item.finish].filter(Boolean).join(' · ');
  const count=$('copies');
  count.max=item.quantity;
  count.readOnly=item.quantity===1;
  $('allCopies').disabled=item.quantity===1;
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
  selectList(preferredId===ALL && lists.length ? ALL : lists.find(l => l.id === preferredId)?.id || personal?.id || lists[0]?.id || null);
  $('activeList').innerHTML = lists.length ? lists.map(l =>
      `<option value="${html(l.id)}">${html(l.name)}</option>`).join('') :
    '<option value="">No shared lists yet</option>';
  if(lists.length)$('activeList').add(new Option('All Lists',ALL));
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
    const all=requestedId===ALL;
    if(all && !network && lists.some(l=>!saved.rows[l.id]))throw Error('Some lists are not cached. Choose one list or reconnect.');
    const {data,error} = all ? (network ? await supabase.rpc('all_shopping_snapshot',{}) :
      {data:{items:lists.flatMap(l=>saved.rows[l.id]),history:saved.history}}) : !network ? {data:requestedId ? {items:saved.rows[requestedId],history:saved.history} : saved.history} : requestedId
      ? await supabase.rpc('shopping_snapshot',{p_list_id:requestedId})
      : await supabase.from('purchase_history').select('*');
    if (!current()) return;
    if (error || !data) throw error || Error('List no longer available.');
    const rows=requestedId ? data.items : [];
    if(!rows)throw Error('This list is not available offline.');
    if (rows.some(i=>!inView(i))) throw Error('Unexpected list data.');
    items=rows;
    historyRows=requestedId ? data.history : data;
    snapshotFailed=false;
    ready=Boolean(requestedId);
    saved.selected=activeId;
    if(network){
      saved.history=historyRows;
      if(all){
        for(const l of lists){
          saved.rows[l.id]=[];
          saved.times[l.id]=Date.now();
        }
        for(const item of structuredClone(items))saved.rows[item.list_id].push(item);
        saved.complete=true;
      }else if(ready){
        saved.rows[activeId]=structuredClone(items);
        saved.times[activeId]=Date.now();
      }
    }
    await persist();
    if(!current())return;
    render();
    syncPanel();
    message(ready ? items.length+(items.length===1?' entry in ':' entries in ')+(all?'All Lists':activeList().name) : 'Create a list to begin.');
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
const thumbnail = card => card.item_type!=='card' ? '' : `<button type="button" class="thumb" data-art="${html(card.id)}" aria-label="Preview ${html(card.item_name)}"><span aria-hidden="true">✦</span></button>`;

function renderLedger(){
  const purchased=items.filter(i=>i.purchased);
  $('purchasedTitle').textContent='Purchased ('+purchased.length+')';
  $('purchases').innerHTML=purchased.map(i=>`<div class="receipt" data-search="${html([sourceName(i),i.deck,i.item_name,i.notes,i.set_code,i.collector_number,i.finish].filter(Boolean).join(' ').toLowerCase())}">${thumbnail(i)}${sourceLabel(i)}<label><input type="checkbox" checked data-undo="${html(i.id)}" ${pendingItems.has(i.id)||waiting(i.id)||!ready?'disabled':''}> ${receipt(i)}</label>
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
  viewControls();
  for(const id of ['addCard','save','export','removeList','load']) $(id).disabled=!approved||!ready||(['save','export'].includes(id)&&(syncing||pendingItems.size>0))||(id==='load'&&syncing);
  for(const id of ['addCard','load','removeList','save','export']) $(id).disabled ||= combined() || hasPending();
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


  $('listHeading').firstChild.textContent = (combined()?'All Lists':activeList()?.name || 'Card checklist') + ' — cards ';
  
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
        const searchText = [sourceName(card),card.deck,card.item_name,card.notes,card.set_code,card.collector_number,card.finish].filter(Boolean).join(' ').toLowerCase();

        const notes = card.notes ? `<small>${html(card.notes)}</small>` : '';

        const edition=[card.set_code?.toUpperCase(),card.collector_number?'#'+card.collector_number:null,
          card.finish].filter(Boolean).join(' · ');
        const printing=edition || card.scryfall_id ? '<small class="printing">'+html(edition||'Specific printing')+'</small>' : '';


        return `
          <tr data-id="${html(card.id)}" data-search="${html(searchText)}" class="${purchased}">
            <td><button type="button" class="buy" data-buy="${html(card.id)}" ${pending}
              aria-label="Buy ${card.quantity===1?'one copy':'copies'} of ${html(card.item_name)}">Buy</button></td>
            <td>${Number(card.quantity)}${waiting(card.id)?'<small>Pending</small>':''}</td>
            <td class="cardInfo"><div class="cardLine">${thumbnail(card)}<div class="cardText"><a class="name" href="${html(url)}" target="_blank" rel="noopener">${html(card.item_name)}</a>${sourceLabel(card)}${printing}${priorityControl(card)}<div class="notes">${notes}</div></div></div></td>
            <td>${html(card.deck || 'Unassigned')}</td>
            <td class="identity">${html(colorLabel(card))}</td>
            <td class="price"><span class="estimate">${card.estimated_price != null ? money(card.estimated_price) : '—'}</span><small><a href="${html(url)}" target="_blank" rel="noopener">View printings</a></small></td>
            <td class="actions"><button type="button" class="danger delete-item" ${pending} ${online()?'':'disabled'} aria-label="Remove ${html(card.item_name)}">Remove</button></td>
          </tr>
        `;
      }).join('') : '';


  $('otherSection').hidden = !extras.length;
  
  $('extraRows').innerHTML = extras.map(e =>
    `<div class="extra" data-id="${html(e.id)}" data-search="${html([sourceName(e),e.deck,e.item_name,e.notes].join(' ').toLowerCase())}">${sourceLabel(e)}<label><input class="extra-check" type="checkbox" ${e.purchased?'checked':''} ${pendingItems.has(e.id)||waiting(e.id)||!ready?'disabled':''}> ${e.quantity} × ${html(e.item_name)}</label>${priorityControl(e)}</div>`
    ).join('');
  
  watchArt(items);
  updatePriceTime();
  filterCards();
  totals();
}

function updatePriceTime(){
  const latest=items.reduce((time,i)=>Math.max(time,Date.parse(i.price_checked_at)||0),0);
  $('priceTime').textContent=latest?'Latest price check · '+new Date(latest).toLocaleString():'Prices not checked yet';
}

function filterCards() {
  const query = $('search').value.trim().toLowerCase();
  const extras=[...$('extraRows').children];
  for(const row of extras)row.hidden=!row.dataset.search.includes(query);
  $('otherSection').hidden=!extras.some(row=>!row.hidden);
  const bought=$('purchases').querySelectorAll('[data-search]');
  let found=0;
  for(const row of bought){
    row.hidden=!row.dataset.search.includes(query);
    if(!row.hidden)found++;
  }
  $('purchasedTitle').textContent='Purchased ('+found+')';
  let visible = 0;
  for (const row of $('cardRows').querySelectorAll('tr[data-search]')) {
    const match = row.dataset.search.includes(query);
    row.classList.toggle('hidden', !match);
    if (match) visible++;
  }
  $('cardCount').textContent='('+visible+(visible===1?' card':' cards')+')';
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
  const item = items.find(i=>i.id===id && inView(i));
  if (!authorized() || !online() || !ready || !item || pendingItems.has(id)) return;
  const token=selection;
  const before={...item};
  Object.assign(item, changes);
  if(changes.purchased) item.purchased_by=user.id;
  const epoch = generation;
  const listId = item.list_id;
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

// Daily pricing is independent of the current list and the shopping outbox.
let dailyRun, dailyRetry;
function stopDaily(){
  clearTimeout(dailyRetry);
  dailyRun = null;
  $('priceActivity').textContent = '';
}
function startDaily(retry = true){
  if(dailyRun || syncing || !authorized() || !online() || document.hidden)return;
  clearTimeout(dailyRetry);
  const epoch=generation;
  const run=dailyRun={};
  const current=()=>epoch===generation && dailyRun===run && online() && authorized();
  const show=text=>{if(current())$('priceActivity').textContent=text;};
  const rpc=async args=>{
    if(epoch!==generation || !authorized() || !online())throw Error('Session ended');
    const query=supabase.rpc('daily_prices',args);
    const {data,error}=await (query.abortSignal ? query.abortSignal(AbortSignal.timeout(20000)) : query);
    if(error)throw error;
    return data;
  };
  refreshDaily({
    rpc, active:current,
    request:(url,valid)=>scryfallRequest(url.slice('https://api.scryfall.com/'.length),{},valid),
    progress:(done,total)=>show('Refreshing prices across lists · '+done+' of '+total),
    onQuote(card,price,checked){
      const apply=rows=>{
        const row=rows?.find(i=>i.id===card.id && i.list_id===card.list_id);
        if(!row || row.updated_at!==card.updated_at || row.price_checked_at!==card.price_checked_at)return;
        row.estimated_price=price;
        row.price_checked_at=checked;
        return true;
      };
      if(apply(items)){
        const cell=$('cardRows').querySelector('[data-id="'+card.id+'"] .estimate');
        if(cell)cell.textContent=money(price);
        updatePriceTime();
        totals();
      }
      apply(saved.rows[card.list_id]);
      run.changed=true;
    }
  }).then(report=>{
    if(!current() || !report)return;
    if(report.busy){
      show(retry?'Price check deferred · retrying shortly.':'');
      if(retry)dailyRetry=setTimeout(()=>startDaily(false),92000);
    }else if(report.failed || report.unavailable){
      show('Prices · '+report.updated+' updated, '+report.unavailable+' unavailable, '+report.failed+' failed. Previous estimates kept.');
    }else show(report.updated?'Prices updated across lists · '+report.updated:'');
  }).catch(error=>show(error.status===429?'Scryfall rate limit reached. Retry later.':'Price refresh interrupted. Reopen to retry.'))
  .finally(()=>{
    if(dailyRun!==run)return;
    if(run.changed && current()){
      persist();
      if($('sortOrder').value.startsWith('price-'))render();
    }
    dailyRun=null;
  });
}

async function refresh(checkPrices=false){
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
    if(checkPrices && epoch===generation)startDaily();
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
  let priceReload;
  for(const table of ['wishclaw_profiles','shopping_list_items','shopping_lists']){
    stream.on('postgres_changes',{event:'*',schema:'public',table},event=>{
      if(channel!==stream || !navigator.onLine)return;
      if(table!=='shopping_list_items'){refresh();return;}
      // Price-only changes retain the purchase version. Coalesce their full
      // snapshots while letting purchases, edits and deletions through at once.
      const row=event?.new;
      if(event?.eventType==='UPDATE' && row?.price_checked_at && row.updated_at){
        const prior=saved?.rows[row.list_id]?.find(i=>i.id===row.id);
        if(prior && prior.updated_at===row.updated_at){
          if(!priceReload)priceReload=setTimeout(()=>{
            priceReload=null;
            if(channel===stream && online() && authorized())loadItems();
          },5000);
          return;
        }
      }
      clearTimeout(priceReload);
      priceReload=null;
      loadItems();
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
  await refresh(true);
  if(verified && !connected)realtime();
};
window.addEventListener('offline',()=>{
  stopDaily();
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
  stopDaily();
  const epoch=++generation;
  const cleanup=user ? cache(user.id,null).catch(()=>{}) : null;
  artSession(next?.id);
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
  await refresh(true);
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
  const preview=target.closest('[data-art]');
  if(preview && ready){
    const item=items.find(i=>i.id===preview.dataset.art);
    if(item)showArt(item,[sourceName(item),item.deck,item.quantity+(item.purchased?' purchased':' wanted'),item.finish,item.priority,
      item.price_paid!=null?money(item.price_paid)+' paid each':item.estimated_price==null?'No estimate':money(item.estimated_price)+' est. each',item.notes].filter(Boolean).join(' · '));
  }
  if(target.dataset.buy)buy(items.find(i=>i.id===target.dataset.buy));
});
$('app').addEventListener('change',({target})=>{
  if(target.matches('.extra-check')){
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
  if (combined() || saved?.shopping || !row || !ready || !authorized() || !online() || pendingItems.has(row.dataset.id)) return;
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
  if(!combined()&&ready&&!syncing&&!pendingItems.size&&!hasPending())download(activeList().name+'-backup.json',JSON.stringify(backup(activeList(),items,historyRows),null,2),'application/json');
};
$('export').onclick = () => {
  if(combined()||!ready||syncing||pendingItems.size||hasPending())return;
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

async function loadPrices() {
  if(syncing || !ready || !online() || combined() || hasPending())return;
  const token=selection, list=activeId, epoch=generation;
  const active=()=>token===selection && epoch===generation && activeId===list && online();
  stopDaily();
  syncing=true;
  render();
  let result;
  try{
    const report=await updatePrices(items.filter(i=>i.item_type==='card'),{
      active,
      progress:(done,total)=>message(`Checking Scryfall prices · ${done} of ${total}`),
      async request(url){
        if(!active())throw Error('List changed');
        return scryfallRequest(url.slice('https://api.scryfall.com/'.length));
      },
      async save(card,{price,colorIdentity}){
        const changes={estimated_price:price,price_checked_at:new Date().toISOString()};
        if(Array.isArray(colorIdentity))changes.color_identity=colorOrder.filter(c=>colorIdentity.includes(c));
        const request=supabase.from('shopping_list_items').update(changes)
          .eq('id',card.id).eq('updated_at',card.updated_at).eq('list_id',list);
        if(card.price_checked_at)request.eq('price_checked_at',card.price_checked_at);
        else request.is('price_checked_at',null);
        const {error}=await request.select().single();
        return !error;
      }
    });
    if(report)result=`Prices · ${report.updated} updated, ${report.unavailable} unavailable, ${report.failed} failed.`;
  }catch(error){result='Pricing stopped. '+error.message;}
  finally{
    syncing=false;
    if(active())await loadItems();
    if(active() && ready && result)message(result);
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
    if(combined()||!ready||activeId!==listId)throw Error('List changed.');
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
