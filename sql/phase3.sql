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
commit;
