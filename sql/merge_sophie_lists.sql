-- Separate, one-time owner operation. Back up both lists and drain all queues first.
begin;
set local lock_timeout='5s';
-- Serialize the name check and move against new lists, edits, purchases and cleanup.
lock table public.shopping_lists, public.shopping_list_items in share row exclusive mode;
do $merge$
declare
 src public.shopping_lists;
 dst public.shopping_lists;
 entry public.shopping_list_items;
 next_position integer;
begin
 select * into strict dst from public.shopping_lists
   where lower(btrim(replace(name,'’',''''))) = 'sophie''s list';
 begin
   select * into strict src from public.shopping_lists
     where lower(btrim(replace(name,'’',''''))) = 'sophie''s magiccon list';
 exception when no_data_found then
   raise notice 'No source list. Nothing moved.';
   return;
 end;
 if src.created_by is null or src.created_by is distinct from dst.created_by then
   raise exception 'Cannot verify a common owner';
 end if;
 if exists(select from public.shopping_list_items i where i.list_id=src.id and i.purchased
   and not exists(select from public.purchase_history h where h.item_id=i.id and h.list_id=src.id and h.undone_at is null))
 then raise exception 'A purchased item lacks durable history'; end if;

 if (select count(*) from public.shopping_list_items
     where list_id=dst.id or (list_id=src.id and not purchased))>500
 then raise exception 'Merge would exceed the 500-entry restore limit'; end if;

 select coalesce(max(position),0) into next_position from public.shopping_list_items where list_id=dst.id;
 -- list_id cannot be updated in place. Retain UUIDs and all printing, priority,
 -- quantity and pricing fields. Never combine independently requested quantities.
 for entry in select * from public.shopping_list_items where list_id=src.id and not purchased order by position,id loop
   delete from public.shopping_list_items where id=entry.id and list_id=src.id and not purchased;
   if not found then raise exception 'Source item changed'; end if;
   next_position:=next_position+1;
   entry.position:=next_position;
   entry.list_id:=dst.id;
   entry.updated_at:=clock_timestamp();
   insert into public.shopping_list_items select entry.*;
 end loop;
 if exists(select from public.shopping_list_items where list_id=src.id and not purchased)
 then raise exception 'Incomplete transfer'; end if;
 -- The FK cascade discards only the remaining purchased rows. History and
 -- idempotent purchase operations are independent and retain the original list.
 update public.restore_receipts set target=dst.id where target=src.id;
 delete from public.shopping_lists where id=src.id;
 if src.is_default then update public.shopping_lists set is_default=true where id=dst.id; end if;
end $merge$;
commit;
