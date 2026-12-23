alter table public.shopping_lists add column if not exists is_default boolean not null default false;
create unique index if not exists shopping_lists_one_default_per_owner
  on public.shopping_lists (created_by) where is_default;

