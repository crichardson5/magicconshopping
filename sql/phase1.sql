-- After 20261108_list_management.sql. No job is activated here.
begin;
alter table public.shopping_list_items
 add column if not exists finish text,
 add column if not exists priority text not null default 'Normal'
   check(priority in ('Must Have','High','Normal','Opportunistic')),
 add column if not exists vendor text,
 add column if not exists imported jsonb,
 add column if not exists cleanup_since timestamptz;
-- Older installations restricted finish to three values. Preserve custom finishes.
alter table public.shopping_list_items drop constraint if exists shopping_items_finish_check;
alter table public.shopping_list_items add constraint shopping_items_finish_check check (finish is null or length(finish) <= 100);
create index if not exists purchased_due on public.shopping_list_items(cleanup_since) where purchased;
create table if not exists public.purchase_history(
 id uuid primary key default gen_random_uuid(), list_id uuid not null,
 list_name text not null, item_id uuid not null, snapshot jsonb not null,
 buyer text, undone_at timestamptz, restored boolean not null default false
);
create unique index if not exists current_purchase on public.purchase_history(item_id) where undone_at is null;
alter table public.purchase_history enable row level security;
revoke all on public.purchase_history from public,anon,authenticated;
grant select on public.purchase_history to authenticated;
drop policy if exists read_history on public.purchase_history;
create policy read_history on public.purchase_history for select to authenticated
 using (exists(select from public.checklist_members where user_id=auth.uid()));

-- Imported claims never become auth foreign keys or determine the cleanup clock.
create or replace function public.wishclaw_purchase_attribution()
returns trigger language plpgsql set search_path='' as $$
begin
 if tg_op='UPDATE' then
   if (new.id,new.list_id) is distinct from (old.id,old.list_id) then raise exception 'Immutable identity'; end if;
   if old.purchased and new.purchased then
     if not (pg_trigger_depth()>1 and new.purchased_by is null) then new.purchased_by:=old.purchased_by; end if;
     new.purchased_at:=old.purchased_at;
     new.cleanup_since:=old.cleanup_since;
     new.imported:=old.imported;
     return new;
   end if;
 elsif new.imported is not null and new.purchased and current_user=pg_get_userbyid((select relowner from pg_class where oid=tg_relid)) then
   new.purchased_by:=null;
   new.cleanup_since:=case when new.purchased_at is not null then clock_timestamp() end;
   return new;
 end if;
 new.imported:=null;
 new.purchased_by:=null;
 new.purchased_at:=null;
 new.cleanup_since:=null;
 if new.purchased then
   if not exists(select from public.checklist_members where user_id=auth.uid()) then raise exception 'Membership required'; end if;
   new.purchased_by:=auth.uid();
   new.purchased_at:=clock_timestamp();
   new.cleanup_since:=new.purchased_at;
 end if;
 return new;
end $$;

insert into public.purchase_history(list_id,list_name,item_id,snapshot,buyer)
 select i.list_id,l.name,i.id,to_jsonb(i),p.display_name from public.shopping_list_items i
 join public.shopping_lists l on l.id=i.list_id left join public.wishclaw_profiles p on p.user_id=i.purchased_by
 where i.purchased on conflict do nothing;
-- Start a conservative new retention window for dated legacy purchases.
-- Run before the new trigger on first installation.
do $$ begin
 if not exists(select from pg_trigger where tgname='record_purchase') then
   alter table public.shopping_list_items disable trigger wishclaw_purchase_attribution;
   update public.shopping_list_items set cleanup_since=clock_timestamp()
     where purchased and purchased_at is not null and cleanup_since is null;
   alter table public.shopping_list_items enable trigger wishclaw_purchase_attribution;
 end if;
end $$;

create or replace function public.record_purchase() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.purchased and (tg_op='INSERT' or not old.purchased) then
   insert into public.purchase_history(list_id,list_name,item_id,snapshot,buyer,restored)
   select new.list_id,l.name,new.id,to_jsonb(new),coalesce(new.imported->>'buyer',p.display_name),new.imported is not null
   from public.shopping_lists l left join public.wishclaw_profiles p on p.user_id=new.purchased_by where l.id=new.list_id;
 elsif tg_op='UPDATE' and old.purchased and not new.purchased then
   update public.purchase_history set undone_at=clock_timestamp() where item_id=new.id and undone_at is null;
 elsif new.purchased and (new.price_paid,new.vendor) is distinct from (old.price_paid,old.vendor) then
   update public.purchase_history set snapshot=snapshot||jsonb_build_object('price_paid',new.price_paid,'vendor',new.vendor)
   where item_id=new.id and undone_at is null;
 end if;
 return new;
end $$;
revoke all on function public.record_purchase() from public,anon,authenticated;
drop trigger if exists record_purchase on public.shopping_list_items;
create trigger record_purchase after insert or update on public.shopping_list_items for each row execute function public.record_purchase();

create or replace function public.cleanup_purchases() returns bigint
language sql security invoker set search_path='' as $$
 with due as (
   select id from public.shopping_list_items
   where purchased and exists (select 1 from public.purchase_history h where h.item_id=shopping_list_items.id and h.undone_at is null) and cleanup_since <= statement_timestamp()-interval '168 hours'
   order by cleanup_since limit 500 for update skip locked
 ), removed as (
   delete from public.shopping_list_items i using due where i.id=due.id
    and i.purchased and i.cleanup_since <= statement_timestamp()-interval '168 hours' returning i.id
 ) select count(*) from removed;
$$;
revoke all on function public.cleanup_purchases() from public,anon,authenticated;

-- Single statement snapshot prevents torn backups and bypasses REST row pagination.
create or replace function public.shopping_snapshot(p_list_id uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
 select jsonb_build_object('items',coalesce((select jsonb_agg(i order by position,id)
 from public.shopping_list_items i where list_id=p_list_id),'[]'),
 'history',coalesce((select jsonb_agg(h order by snapshot->>'purchased_at' desc)
 from public.purchase_history h),'[]')) from public.shopping_lists where id=p_list_id;
$$;
revoke all on function public.shopping_snapshot(uuid) from public,anon;
grant execute on function public.shopping_snapshot(uuid) to authenticated;
-- Central server validation. No truncation and no client-supplied purchase/ownership fields.
CREATE OR REPLACE FUNCTION public.wishclaw_normalize_card(p_card jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_name text; v_deck text; v_note text; v_qty integer; v_identity jsonb;
  v_set text; v_number text; v_id uuid;
BEGIN
  IF p_card IS NULL OR jsonb_typeof(p_card) <> 'object' THEN RAISE EXCEPTION 'Expected a card object'; END IF;
  v_name := btrim(coalesce(p_card->>'name', ''));
  v_deck := coalesce(nullif(btrim(p_card->>'deck'), ''), 'Unassigned');
  v_note := coalesce(p_card->>'note', '');
  IF coalesce(p_card->>'qty', '1') !~ '^[0-9]+$' THEN RAISE EXCEPTION 'Quantity must be an integer'; END IF;
  v_qty := coalesce((p_card->>'qty')::integer, 1);
  IF length(v_name) NOT BETWEEN 1 AND 250 OR length(v_deck)>150 OR length(v_note)>1500 OR v_qty NOT BETWEEN 1 AND 999 THEN
    RAISE EXCEPTION 'Invalid card name, quantity, category or notes';
  END IF;
  v_identity := coalesce(p_card->'colorIdentity', 'null'::jsonb);
  IF jsonb_typeof(v_identity) <> 'null' THEN
    IF jsonb_typeof(v_identity) <> 'array' THEN RAISE EXCEPTION 'Color identity must be an array'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_identity) x(value)
      WHERE jsonb_typeof(x.value) <> 'string' OR x.value #>> '{}' NOT IN ('W','U','B','R','G')) THEN
      RAISE EXCEPTION 'Invalid color identity';
    END IF;
  END IF;
  v_set := lower(nullif(btrim(p_card->>'setCode'), ''));
  v_number := nullif(btrim(p_card->>'collectorNumber'), '');
  IF v_set IS NOT NULL AND v_set !~ '^[a-z0-9]{2,10}$' THEN RAISE EXCEPTION 'Invalid set code'; END IF;
  IF length(v_number)>30 OR (v_number IS NOT NULL AND v_set IS NULL) THEN RAISE EXCEPTION 'Invalid collector number'; END IF;
  v_id := nullif(p_card->>'scryfallId', '')::uuid;
  IF jsonb_typeof(p_card->'finish') not in ('null','string') OR length(p_card->>'finish')>100 OR coalesce(p_card->>'priority','Normal') NOT IN ('Must Have','High','Normal','Opportunistic') THEN RAISE EXCEPTION 'Invalid finish or priority'; END IF;
  RETURN jsonb_build_object('name',v_name,'deck',v_deck,'note',v_note,'qty',v_qty,
    'colorIdentity',v_identity,'setCode',v_set,'collectorNumber',v_number,'scryfallId',v_id,
    'finish',nullif(btrim(p_card->>'finish'),''),'priority',coalesce(p_card->>'priority','Normal'));
END $$;
REVOKE ALL ON FUNCTION public.wishclaw_normalize_card(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.wishclaw_normalize_card(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.add_shopping_list_item(p_list_id uuid, p_card jsonb, p_merge boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE c jsonb; v_id uuid; v_quantity integer; v_position integer;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.checklist_members WHERE user_id=auth.uid()) THEN
    RAISE EXCEPTION 'You are not an approved checklist member';
  END IF;
  -- Serializes additions to the same list, including duplicate merge decisions.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_list_id::text, 0));
  IF NOT EXISTS (SELECT 1 FROM public.shopping_lists WHERE id=p_list_id) THEN RAISE EXCEPTION 'List not found or access denied'; END IF;
  c := public.wishclaw_normalize_card(p_card);
  IF p_merge THEN
    SELECT id, quantity INTO v_id, v_quantity FROM public.shopping_list_items
      WHERE list_id=p_list_id AND item_type='card' AND NOT purchased
      AND lower(item_name)=lower(c->>'name') AND lower(deck)=lower(c->>'deck')
      AND coalesce(notes,'')=c->>'note'
      AND set_code IS NOT DISTINCT FROM (c->>'setCode')
      AND collector_number IS NOT DISTINCT FROM (c->>'collectorNumber')
      AND scryfall_id IS NOT DISTINCT FROM (c->>'scryfallId')::uuid
      AND finish IS NOT DISTINCT FROM (c->>'finish') AND priority=c->>'priority'
      ORDER BY position,id LIMIT 1 FOR UPDATE;
    IF v_id IS NOT NULL THEN
      IF v_quantity+(c->>'qty')::integer > 999 THEN RAISE EXCEPTION 'Merged quantity exceeds 999'; END IF;
      UPDATE public.shopping_list_items SET quantity=v_quantity+(c->>'qty')::integer WHERE id=v_id;
      RETURN v_id;
    END IF;
  END IF;
  IF (SELECT count(*) FROM public.shopping_list_items WHERE list_id=p_list_id)>=500 THEN RAISE EXCEPTION 'A list can contain at most 500 entries'; END IF;
  SELECT coalesce(max(position),0)+1 INTO v_position FROM public.shopping_list_items WHERE list_id=p_list_id;
  INSERT INTO public.shopping_list_items(list_id,position,item_type,deck,item_name,quantity,notes,color_identity,set_code,collector_number,scryfall_id,finish,priority)
    VALUES(p_list_id,v_position,'card',c->>'deck',c->>'name',(c->>'qty')::integer,c->>'note',
      nullif(c->'colorIdentity','null'::jsonb),c->>'setCode',c->>'collectorNumber',(c->>'scryfallId')::uuid,c->>'finish',c->>'priority')
    RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.add_shopping_list_item(uuid,jsonb,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_shopping_list_item(uuid,jsonb,boolean) TO authenticated;

-- One atomic restore per backup per member. Never replace another list.
create table if not exists public.restore_receipts(
 member uuid, backup_id uuid, target uuid references public.shopping_lists on delete cascade,
 primary key(member,backup_id)
);
alter table public.restore_receipts enable row level security;
revoke all on public.restore_receipts from public,anon,authenticated;

create or replace function public.restore_shopping_list(p_name text,p_backup jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare
 target_id uuid; source_id uuid; new_id uuid; entry jsonb; event jsonb; claim jsonb;
 r public.shopping_list_items; src uuid; seen uuid[]:='{}'; consumed uuid[]:='{}';
begin
 if not exists(select from public.checklist_members where user_id=auth.uid()) then raise exception 'Membership required'; end if;
 if p_name is null or (p_backup->'version') is distinct from '1'::jsonb or jsonb_typeof(p_backup->'items') is distinct from 'array'
 or jsonb_typeof(p_backup->'history') is distinct from 'array' or jsonb_array_length(p_backup->'items')>500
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

-- Optional activation template only. Separate owner approval required.
-- With pg_cron already enabled, run as the same privileged migration owner.
-- Named scheduling updates the existing job for that owner on repeat.
-- select cron.schedule('wishclaw-cleanup-v1','17 * * * *','select public.cleanup_purchases()');
-- Pause before rollback (only if the job exists):
-- select cron.unschedule('wishclaw-cleanup-v1');
