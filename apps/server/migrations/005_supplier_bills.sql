-- Wholesaler bills: the photo, what it says, and the stock it brought in.
create table supplier_bills (
  id            uuid primary key,
  shop_id       uuid not null references shops(id),
  status        text not null default 'draft' check (status in ('draft','saved')),
  supplier_name text check (char_length(supplier_name) <= 60),
  bill_no       text check (char_length(bill_no) <= 30),
  bill_date     date,
  total_paise   bigint not null default 0 check (total_paise >= 0),
  paid_paise    bigint not null default 0 check (paid_paise >= 0 and paid_paise <= total_paise),
  lines         jsonb not null default '[]',
  read          jsonb,               -- what the AI proposed, kept to compare with what was saved
  purchase_id   uuid references purchases(id),
  image_sha256  bytea not null,
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  saved_at      timestamptz,
  check (status = 'draft' or (supplier_name is not null and bill_date is not null and total_paise > 0 and saved_at is not null))
);
create unique index supplier_bills_image_uq on supplier_bills (shop_id, image_sha256);
create index supplier_bills_date on supplier_bills (shop_id, bill_date desc);

create table supplier_bill_images (
  bill_id uuid primary key references supplier_bills(id) on delete cascade,
  shop_id uuid not null references shops(id),
  jpeg    bytea not null check (octet_length(jpeg) <= 1500000)
);

-- A saved bill is a record: it cannot be deleted, and only the amount paid can change.
create function trg_supplier_bill_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status = 'saved' then raise exception 'saved supplier bills cannot be deleted'; end if;
    return old;
  end if;
  if old.status = 'saved' and (to_jsonb(new) - 'paid_paise') is distinct from (to_jsonb(old) - 'paid_paise') then
    raise exception 'saved supplier bills cannot be changed';
  end if;
  return new;
end $$;
create trigger supplier_bill_guard before update or delete on supplier_bills for each row execute function trg_supplier_bill_guard();

do $$
declare t text;
begin
  foreach t in array array['supplier_bills','supplier_bill_images'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy shop_isolation on %I using (shop_id = app_shop_id()) with check (shop_id = app_shop_id())', t);
  end loop;
end $$;
grant select, insert, update, delete on supplier_bills to vs_app;
grant select, insert on supplier_bill_images to vs_app;
