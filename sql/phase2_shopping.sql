-- Apply after Phase 1 as the shopping_list_items owner. No default list or job changes.
begin;
create table if not exists public.purchase_operations (
  operation uuid primary key,
  shopper uuid not null,
  request jsonb not null,
  result jsonb not null
);
alter table public.purchase_operations enable row level security;
revoke all on public.purchase_operations from public, anon, authenticated;
create index if not exists operation_receipts on public.purchase_operations ((result->>'event'));

-- Runs after wishclaw_purchase_attribution. A client-reported time is useful for
-- offline purchases, but must never influence the server retention clock.
create or replace function public.wishclaw_report_time() returns trigger
language plpgsql security invoker set search_path='' as $$
declare reported timestamptz;
begin
 if new.purchased and (tg_op='INSERT' or not old.purchased)
    and current_user=pg_get_userbyid((select relowner from pg_class where oid=tg_relid))
    and new.imported is null then
   reported:=nullif(current_setting('wishclaw.reported',true),'')::timestamptz;
   if reported is not null then new.purchased_at:=least(reported,new.cleanup_since); end if;
 end if;
 return new;
end $$;
revoke all on function public.wishclaw_report_time() from public,anon,authenticated;
drop trigger if exists wishclaw_report_time on public.shopping_list_items;
create trigger wishclaw_report_time before insert or update on public.shopping_list_items
 for each row execute function public.wishclaw_report_time();

create or replace function public.shop_purchase(p_actor uuid,p_operation uuid,p_request jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  prior public.purchase_operations;
  src public.shopping_list_items;
  parent public.shopping_list_items;
  target uuid;
  event_id uuid;
  answer jsonb;
  qty integer;
  paid numeric;
  booth text;
  reported timestamptz;
begin
 if auth.uid() is distinct from p_actor or not exists
   (select from public.checklist_members where user_id=auth.uid()) then
   raise exception 'Membership required' using errcode='42501';
 end if;
 if p_operation is null or p_request is null or length(p_request::text)>4096 then raise exception 'Invalid request'; end if;
 -- Serialize retries independently of the lifetime of a receipt or its list.
 perform pg_advisory_xact_lock(hashtextextended(p_operation::text,2));
 select * into prior from public.purchase_operations where operation=p_operation;
 if found then
   if prior.shopper<>p_actor or prior.request<>p_request then raise exception 'Operation ID already used'; end if;
   return prior.result;
 end if;
 select * into src from public.shopping_list_items
   where list_id=(p_request->>'list')::uuid and id=(p_request->>'item')::uuid for update;
 if not found or src.updated_at is distinct from (p_request->>'version')::timestamptz
    or src.quantity is distinct from (p_request->>'expected')::integer
    or src.purchased is distinct from (p_request->>'kind'='undo') then
   answer:=jsonb_build_object('status','conflict','remaining',case when src.purchased then 0 else src.quantity end);
 elsif p_request->>'kind'='buy' then
   qty:=(p_request->>'quantity')::integer;
   paid:=(p_request->>'paid')::numeric;
   booth:=nullif(btrim(p_request->>'vendor'),'');
   reported:=(p_request->>'time')::timestamptz;
   if qty is null or qty not between 1 and src.quantity or paid<0 or paid>=100000000
      or paid<>round(paid,2) or length(booth)>250 or reported is null or not isfinite(reported) then
     raise exception 'Invalid purchase';
   end if;
   perform set_config('wishclaw.reported',reported::text,true);
   if qty=src.quantity then
     update public.shopping_list_items set purchased=true,price_paid=paid,vendor=booth
       where id=src.id returning id into target;
   else
     update public.shopping_list_items set quantity=quantity-qty where id=src.id;
     insert into public.shopping_list_items(list_id,position,item_type,deck,item_name,quantity,notes,
       color_identity,set_code,collector_number,scryfall_id,finish,priority,estimated_price,price_paid,vendor,purchased)
     values(src.list_id,src.position,src.item_type,src.deck,src.item_name,qty,src.notes,
       src.color_identity,src.set_code,src.collector_number,src.scryfall_id,src.finish,src.priority,src.estimated_price,paid,booth,true)
     returning id into target;
   end if;
   perform set_config('wishclaw.reported','',true);
   select id into strict event_id from public.purchase_history where item_id=target and undone_at is null;
   answer:=jsonb_build_object('status','confirmed','receipt',target,'event',event_id);
 elsif p_request->>'kind'='undo' then
   -- Only rejoin an unchanged matching remainder. Restored/legacy receipts
   -- and receipts whose source was deleted revert to independent wanted rows.
   select i.* into parent from public.purchase_history h
     join public.purchase_operations o on o.result->>'event'=h.id::text
     join public.shopping_list_items i on i.id=(o.request->>'item')::uuid
     where h.item_id=src.id and h.undone_at is null and i.list_id=src.list_id
       and not i.purchased and i.quantity+src.quantity<=999
       and (i.item_type,i.item_name,i.deck,i.notes,i.finish,i.set_code,i.collector_number,i.scryfall_id,i.priority)
       is not distinct from
       (src.item_type,src.item_name,src.deck,src.notes,src.finish,src.set_code,src.collector_number,src.scryfall_id,src.priority)
     for update of i;
   update public.shopping_list_items set purchased=false,price_paid=null,vendor=null where id=src.id;
   if parent.id is not null then
     update public.shopping_list_items set quantity=quantity+src.quantity where id=parent.id;
     delete from public.shopping_list_items where id=src.id;
   end if;
   answer:=jsonb_build_object('status','confirmed');
 else raise exception 'Invalid operation';
 end if;
 insert into public.purchase_operations values(p_operation,p_actor,p_request,answer);
 return answer;
end $$;
revoke all on function public.shop_purchase(uuid,uuid,jsonb) from public,anon;
grant execute on function public.shop_purchase(uuid,uuid,jsonb) to authenticated;

-- Preserve the Phase 1 restore contract. A split adds receipt rows beyond
-- the 500-entry creation limit, so validate by payload size instead.
create or replace function public.restore_shopping_list(p_name text,p_backup jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare
 target_id uuid; source_id uuid; new_id uuid; entry jsonb; event jsonb; claim jsonb;
 r public.shopping_list_items; src uuid; seen uuid[]:='{}'; consumed uuid[]:='{}';
begin
 if not exists(select from public.checklist_members where user_id=auth.uid()) then raise exception 'Membership required'; end if;
 if p_name is null or (p_backup->'version') is distinct from '1'::jsonb or jsonb_typeof(p_backup->'items') is distinct from 'array'
 or jsonb_typeof(p_backup->'history') is distinct from 'array' or octet_length(p_backup::text)>26214400
 or length(btrim(p_name)) not between 1 and 120 then raise exception 'Invalid backup'; end if;
 source_id:=(p_backup->>'backupId')::uuid;
 if source_id is null or exists(
   select 1 from jsonb_array_elements(p_backup->'history') h
   where h->>'undone_at' is null group by (h->>'item_id')::uuid having count(*)>1
 ) then raise exception 'Missing backup ID or duplicate active purchase'; end if;
 perform pg_advisory_xact_lock(hashtextextended(source_id::text,1));
 select target into target_id from public.restore_receipts where member=auth.uid() and backup_id=source_id;
 if found then return target_id; end if;
 insert into public.shopping_lists(name,created_by) values(btrim(p_name),auth.uid()) returning id into target_id;
 insert into public.restore_receipts values(auth.uid(),source_id,target_id);
 for entry in select value from jsonb_array_elements(p_backup->'items') loop
   r:=jsonb_populate_record(null::public.shopping_list_items,entry);
   src:=r.id;
   if src is null or src=any(seen) or length(r.finish)>100 or length(r.vendor)>250
     or jsonb_typeof(entry->'quantity') is distinct from 'number'
     or (entry->>'quantity') !~ '^[1-9][0-9]{0,2}$'
     or not isfinite(r.purchased_at)
     or jsonb_typeof(entry->'purchased') is distinct from 'boolean'
     or jsonb_typeof(entry->'item_name') is distinct from 'string'
     or coalesce(r.price_paid,0)::text='NaN' or coalesce(r.estimated_price,0)::text='NaN'
     then raise exception 'Invalid item'; end if;
   seen:=array_append(seen,src);
   perform public.wishclaw_normalize_card(jsonb_build_object('name',r.item_name,'qty',r.quantity,'note',r.notes,
    'deck',r.deck,'colorIdentity',r.color_identity,'setCode',r.set_code,'collectorNumber',r.collector_number,'finish',r.finish,'priority',r.priority));
   claim:=null;
   if r.purchased then
     select value into event from jsonb_array_elements(p_backup->'history')
      where (value->>'item_id')::uuid=src and value->>'undone_at' is null;
     if found then consumed:=array_append(consumed,(event->>'id')::uuid); end if;
     claim:=jsonb_build_object('buyer',coalesce(event->>'buyer',r.imported->>'buyer'),
      'user_id',coalesce(r.imported->>'user_id',r.purchased_by::text));
   end if;
   insert into public.shopping_list_items(list_id,position,item_type,deck,item_name,quantity,notes,color_identity,
     set_code,collector_number,scryfall_id,finish,priority,estimated_price,price_paid,vendor,purchased,purchased_at,imported)
   values(target_id,cardinality(seen),r.item_type,r.deck,r.item_name,r.quantity,r.notes,r.color_identity,
     r.set_code,r.collector_number,r.scryfall_id,r.finish,coalesce(r.priority,'Normal'),r.estimated_price,r.price_paid,r.vendor,
     r.purchased,case when r.purchased then r.purchased_at end,claim) returning id into new_id;
   if r.purchased and event is not null then
     -- Preserve the historical list/item snapshot even when restoring under a new name.
     update public.purchase_history set list_name=event->>'list_name',snapshot=event->'snapshot'
      where item_id=new_id;
   end if;
 end loop;
 seen:='{}';
 for event in select value from jsonb_array_elements(p_backup->'history') loop
   src:=(event->>'id')::uuid;
   r:=jsonb_populate_record(null::public.shopping_list_items,event->'snapshot');
   if src is null or src=any(seen) or (event->>'item_id')::uuid is null
    or jsonb_typeof(event->'list_name') is distinct from 'string'
    or length(event->>'list_name') not between 1 and 120
    or (event->'snapshot'->'purchased') is distinct from 'true'::jsonb
    or not isfinite(r.purchased_at) or not isfinite((event->>'undone_at')::timestamptz)
    or r.quantity is null or r.quantity not between 1 and 999 or
    nullif(r.item_name,'') is null or r.price_paid<0 or r.estimated_price<0 or
    coalesce(r.price_paid,0)::text='NaN' or coalesce(r.estimated_price,0)::text='NaN'
    or jsonb_typeof(event->'snapshot'->'item_name') is distinct from 'string'
    then raise exception 'Invalid history'; end if;
   seen:=array_append(seen,src);
   if src=any(consumed) then continue; end if;
   insert into public.purchase_history(list_id,list_name,item_id,snapshot,buyer,undone_at,restored)
   values(target_id,event->>'list_name',gen_random_uuid(),event->'snapshot',event->>'buyer',(event->>'undone_at')::timestamptz,true);
 end loop;
 return target_id;
end $$;
revoke all on function public.restore_shopping_list(text,jsonb) from public,anon;
grant execute on function public.restore_shopping_list(text,jsonb) to authenticated;
commit;
