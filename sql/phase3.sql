-- Review only. Apply as the items owner after Phase 2. No jobs or accounts created.
begin;
alter table public.shopping_list_items add column if not exists price_checked_at timestamptz;

-- Phase 2 purchase intents compare updated_at. Price metadata alone must
-- not invalidate a purchase or mask a simultaneous change to the item.
create or replace function public.magiccon_touch_updated_at()
returns trigger language plpgsql set search_path='' as $$
begin
 if tg_table_schema='public' and tg_table_name='shopping_list_items' then
   if new.estimated_price is distinct from old.estimated_price
      or new.price_checked_at is distinct from old.price_checked_at then
     new.price_checked_at:=clock_timestamp();
   end if;
   if (to_jsonb(new)-array['updated_at','estimated_price','price_checked_at','color_identity'])
      = (to_jsonb(old)-array['updated_at','estimated_price','price_checked_at','color_identity']) then
     new.updated_at:=old.updated_at;
     return new;
   end if;
 end if;
 new.updated_at:=clock_timestamp();
 return new;
end $$;

-- All lists use one coherent, RLS-filtered read. Avoid N copies of the shared ledger.
create or replace function public.all_shopping_snapshot() returns jsonb
language sql stable security invoker set search_path='' as $$
 select jsonb_build_object(
   'items',coalesce((select jsonb_agg(i order by i.list_id,i.position,i.id)
     from public.shopping_list_items i where exists
       (select from public.shopping_lists l where l.id=i.list_id)),'[]'),
   'history',coalesce((select jsonb_agg(h order by snapshot->>'purchased_at' desc)
     from public.purchase_history h),'[]'))
$$;
revoke all on function public.all_shopping_snapshot() from public,anon;
grant execute on function public.all_shopping_snapshot() to authenticated;

-- Narrow server-only interface for the scheduled worker. No receipt data,
-- buyer names, raw notes, secrets or individual shopper identities returned.
create schema if not exists wishclaw_prices;
revoke all on schema wishclaw_prices from public,anon,authenticated;
create or replace function wishclaw_prices.candidates()
returns table(id uuid,list_id uuid,item_name text,set_code text,collector_number text,
 scryfall_id uuid,finish text,secret_lair boolean,updated_at text,price_checked_at text)
language sql stable security definer set search_path='' as $$
 select i.id,i.list_id,i.item_name,i.set_code,i.collector_number,i.scryfall_id,
   coalesce(nullif(lower(i.finish),''),case
     when i.notes ilike '%confetti%' then 'confetti'
     when i.notes ilike '%nonfoil%' then 'nonfoil'
     when i.notes ilike '%etched%' then 'etched'
     when i.notes ilike '%foil%' then 'foil' else '' end),
   coalesce(i.notes ~* '\m(secret lair|sld)\M',false),i.updated_at::text,i.price_checked_at::text
 from public.shopping_list_items i where i.item_type='card'
 and (i.price_checked_at is null or i.price_checked_at <
   (date_trunc('day',now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles'))
 order by i.price_checked_at nulls first,i.id
$$;
create or replace function wishclaw_prices.quote(
 p_id uuid,p_list uuid,p_version timestamptz,p_checked timestamptz,p_price numeric)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 if p_price is null or p_price<=0 or p_price>=100000000 or p_price<>round(p_price,2) then
   raise exception 'Invalid price';
 end if;
 update public.shopping_list_items set estimated_price=p_price,price_checked_at=clock_timestamp()
 where id=p_id and list_id=p_list and item_type='card' and updated_at=p_version
   and price_checked_at is not distinct from p_checked;
 return found;
end $$;
revoke all on function wishclaw_prices.candidates(),
 wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric) from public,anon,authenticated;
commit;
