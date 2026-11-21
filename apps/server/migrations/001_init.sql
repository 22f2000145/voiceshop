-- VoiceShop schema v1 (web edition). Runs as the schema owner role (vs_owner).
-- The API connects as vs_app: not the owner, no BYPASSRLS, RLS forced on every shop table.

create extension if not exists pgcrypto;

create type member_role as enum ('owner','manager','staff');
create type unit_kind   as enum ('pcs','kg','l');
create type gst_scheme  as enum ('none','regular','composition');
create type doc_type    as enum ('cash_memo','tax_invoice','bill_of_supply','credit_note');
create type bill_status as enum ('completed','void');
create type pay_mode    as enum ('cash','upi','card','credit');
create type pay_status  as enum ('pending','confirmed','failed','refunded');
create type move_reason as enum ('opening','sale','sale_return','void_reversal','purchase',
                                 'purchase_return','damage','expiry','theft','self_use','count_adjust');
create type ledger_kind as enum ('debit','credit');

-- Helpers: current tenant / user from transaction-local settings ----------------
create function app_shop_id() returns uuid language sql stable as
$$ select nullif(current_setting('app.shop_id', true), '')::uuid $$;
create function app_user_id() returns uuid language sql stable as
$$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

-- People and auth (not shop-scoped) ---------------------------------------------
create table users (
  id               uuid primary key,
  phone_hash       bytea not null unique,
  phone_enc        bytea not null,
  name             text check (char_length(name) <= 60),
  pin_hash         text,
  pin_failed       smallint not null default 0,
  pin_locked_until timestamptz,
  created_at       timestamptz not null default now(),
  deleted_at       timestamptz
);

create table otp_codes (
  id          uuid primary key,
  phone_hash  bytea not null,
  code_hash   bytea not null,
  ip          inet,
  attempts    smallint not null default 0,
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  created_at  timestamptz not null default now()
);
create index otp_codes_phone on otp_codes (phone_hash, created_at desc);
create index otp_codes_ip on otp_codes (ip, created_at desc);

create table devices (
  id            uuid primary key,
  user_id       uuid not null references users(id),
  label         text check (char_length(label) <= 40),
  user_agent    text check (char_length(user_agent) <= 200),
  approved_at   timestamptz,
  approve_after timestamptz,          -- 24 h cool-off when another device exists
  revoked_at    timestamptz,
  last_seen_at  timestamptz,
  created_at    timestamptz not null default now()
);
create index devices_user on devices (user_id);

create table refresh_tokens (
  id          uuid primary key,
  family_id   uuid not null,
  device_id   uuid not null references devices(id),
  token_hash  bytea not null unique,
  expires_at  timestamptz not null,
  used_at     timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index refresh_tokens_family on refresh_tokens (family_id);

create table used_tokens (            -- single-use approval tokens (jti)
  jti        uuid primary key,
  expires_at timestamptz not null
);

-- Shops ---------------------------------------------------------------------------
create table shops (
  id            uuid primary key,
  name          text not null check (char_length(name) between 1 and 60),
  address       text check (char_length(address) <= 200),
  phone_display text check (char_length(phone_display) <= 20),
  state_code    char(2),
  gst_scheme    gst_scheme not null default 'none',
  gstin         text check (gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  upi_vpa       text check (upi_vpa ~ '^[A-Za-z0-9._-]{2,}@[A-Za-z0-9.-]{2,}$'),
  bill_footer   text check (char_length(bill_footer) <= 120),
  settings      jsonb not null default '{}',
  created_by    uuid not null references users(id),
  created_at    timestamptz not null default now(),
  deleted_at    timestamptz
);

create table shop_members (
  shop_id     uuid not null references shops(id),
  user_id     uuid not null references users(id),
  role        member_role not null,
  display_name text check (char_length(display_name) <= 60),
  permissions jsonb not null default '{}',
  status      text not null default 'active' check (status in ('active','suspended','removed')),
  added_by    uuid references users(id),
  created_at  timestamptz not null default now(),
  primary key (shop_id, user_id)
);
create unique index one_owner_per_shop on shop_members (shop_id) where role = 'owner';
create index shop_members_user on shop_members (user_id);

create table number_series (
  shop_id     uuid not null references shops(id),
  device_id   uuid not null references devices(id),
  series_code char(2) not null,
  fy          char(5) not null,
  doc         doc_type not null,
  next_number integer not null default 1 check (next_number > 0),
  primary key (shop_id, device_id, fy, doc)
);
create table device_series (
  shop_id     uuid not null references shops(id),
  device_id   uuid not null references devices(id),
  series_code char(2) not null check (series_code ~ '^[A-Z][0-9A-Z]$'),
  primary key (shop_id, device_id),
  unique (shop_id, series_code)
);

-- Catalogue -----------------------------------------------------------------------
create table items (
  id              uuid primary key,
  shop_id         uuid not null references shops(id),
  name            text not null check (char_length(name) between 1 and 60),
  category        text check (char_length(category) <= 40),
  unit            unit_kind not null,
  allow_loose_pcs boolean not null default false,
  price_paise     bigint not null check (price_paise between 0 and 100000000),
  mrp_paise       bigint check (mrp_paise between 0 and 100000000),
  avg_cost_paise  bigint check (avg_cost_paise between 0 and 100000000),
  barcode         text check (char_length(barcode) <= 32),
  low_level_milli bigint not null default 0 check (low_level_milli >= 0),
  is_example      boolean not null default false,
  needs_details   boolean not null default false,
  needs_count     boolean not null default false,
  version         bigint not null default 1,
  updated_at      timestamptz not null default now(),
  updated_by      uuid,
  created_at      timestamptz not null default now(),
  deleted_at      timestamptz
);
create unique index items_shop_name_uq on items (shop_id, lower(name)) where deleted_at is null;
create unique index items_shop_barcode_uq on items (shop_id, barcode) where barcode is not null and deleted_at is null;

create table item_aliases (
  id         uuid primary key,
  shop_id    uuid not null references shops(id),
  item_id    uuid not null references items(id),
  alias_norm text not null check (char_length(alias_norm) between 1 and 40),
  source     text not null check (source in ('user','catalogue','learned')),
  created_at timestamptz not null default now(),
  unique (shop_id, item_id, alias_norm)
);
create index item_aliases_lookup on item_aliases (shop_id, alias_norm);

create table item_units (
  id           uuid primary key,
  shop_id      uuid not null references shops(id),
  item_id      uuid not null references items(id),
  name         text not null,
  factor_milli bigint not null check (factor_milli > 0),
  unique (item_id, name)
);

create table item_price_history (
  id          uuid primary key,
  shop_id     uuid not null references shops(id),
  item_id     uuid not null references items(id),
  old_paise   bigint not null,
  new_paise   bigint not null,
  changed_by  uuid not null,
  changed_at  timestamptz not null default now()
);

-- Stock -----------------------------------------------------------------------------
create table stock_movements (
  id              uuid primary key,
  shop_id         uuid not null references shops(id),
  item_id         uuid not null references items(id),
  delta_milli     bigint not null check (delta_milli <> 0),
  reason          move_reason not null,
  ref_type        text check (ref_type in ('bill','purchase','count','manual')),
  ref_id          uuid,
  unit_cost_paise bigint,
  note            text check (char_length(note) <= 120),
  occurred_at     timestamptz not null default now(),
  user_id         uuid not null,
  device_id       uuid not null
);
create index stock_movements_item on stock_movements (shop_id, item_id, occurred_at desc);

create table item_stock (
  shop_id    uuid not null references shops(id),
  item_id    uuid not null references items(id),
  qty_milli  bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (shop_id, item_id)
);

create table purchases (
  id                  uuid primary key,
  shop_id             uuid not null references shops(id),
  supplier_invoice_no text check (char_length(supplier_invoice_no) <= 30),
  total_paise         bigint not null check (total_paise >= 0),
  note                text check (char_length(note) <= 120),
  occurred_at         timestamptz not null default now(),
  user_id             uuid not null,
  device_id           uuid not null
);

-- Customers and khata ----------------------------------------------------------------
create table customers (
  id                 uuid primary key,
  shop_id            uuid not null references shops(id),
  name               text not null check (char_length(name) between 1 and 60),
  nickname           text check (char_length(nickname) <= 40),
  area               text check (char_length(area) <= 60),
  phone_hash         bytea,
  phone_enc          bytea,
  phone_last4        char(4),
  credit_limit_paise bigint check (credit_limit_paise >= 0),
  balance_paise      bigint not null default 0,
  is_example         boolean not null default false,
  anonymised_at      timestamptz,
  version            bigint not null default 1,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  deleted_at         timestamptz
);
create unique index customers_shop_phone_uq on customers (shop_id, phone_hash) where phone_hash is not null and deleted_at is null;

create table customer_ledger (
  id           uuid primary key,
  shop_id      uuid not null references shops(id),
  customer_id  uuid not null references customers(id),
  kind         ledger_kind not null,
  amount_paise bigint not null check (amount_paise > 0),
  bill_id      uuid,
  payment_id   uuid,
  note         text check (char_length(note) <= 120),
  occurred_at  timestamptz not null default now(),
  user_id      uuid not null,
  device_id    uuid not null
);
create index customer_ledger_cust on customer_ledger (shop_id, customer_id, occurred_at);

-- Bills --------------------------------------------------------------------------------
create table bills (
  id               uuid primary key,
  shop_id          uuid not null references shops(id),
  doc              doc_type not null,
  status           bill_status not null,
  fy               char(5) not null,
  invoice_no       text not null check (char_length(invoice_no) <= 16),
  customer_id      uuid references customers(id),
  original_bill_id uuid references bills(id),
  subtotal_paise   bigint not null,
  discount_paise   bigint not null default 0 check (discount_paise >= 0),
  round_off_paise  bigint not null default 0 check (round_off_paise between -99 and 99),
  total_paise      bigint not null,
  note             text check (char_length(note) <= 120),
  created_by       uuid not null,
  device_id        uuid not null,
  completed_at     timestamptz not null default now(),
  voided_at        timestamptz,
  voided_by        uuid,
  void_reason      text check (char_length(void_reason) <= 120),
  check (total_paise = subtotal_paise - discount_paise + round_off_paise),
  check (status <> 'void' or (voided_at is not null and void_reason is not null)),
  check ((doc = 'credit_note') = (original_bill_id is not null))
);
create unique index bills_invoice_uq on bills (shop_id, fy, invoice_no);
create index bills_shop_time on bills (shop_id, completed_at desc);
create index bills_customer on bills (shop_id, customer_id) where customer_id is not null;

create table bill_lines (
  id                        uuid primary key,
  shop_id                   uuid not null references shops(id),
  bill_id                   uuid not null references bills(id),
  line_no                   smallint not null,
  item_id                   uuid references items(id),
  item_name                 text not null,
  unit                      unit_kind not null,
  qty_milli                 bigint not null check (qty_milli <> 0),
  unit_price_paise          bigint not null check (unit_price_paise >= 0),
  line_discount_paise       bigint not null default 0,
  bill_discount_share_paise bigint not null default 0,
  line_total_paise          bigint not null,
  net_paise                 bigint not null,
  unit_cost_paise           bigint,
  orig_line_id              uuid references bill_lines(id),
  unique (bill_id, line_no)
);
create index bill_lines_orig on bill_lines (orig_line_id) where orig_line_id is not null;
create index bill_lines_item on bill_lines (shop_id, item_id);

create table payments (
  id           uuid primary key,
  shop_id      uuid not null references shops(id),
  bill_id      uuid references bills(id),
  customer_id  uuid references customers(id),
  mode         pay_mode not null,
  amount_paise bigint not null check (amount_paise > 0),
  direction    text not null default 'in' check (direction in ('in','out')),
  status       pay_status not null,
  upi_ref      text check (char_length(upi_ref) <= 35),
  received_at  timestamptz not null default now(),
  confirmed_by uuid,
  confirmed_at timestamptz,
  user_id      uuid not null,
  device_id    uuid not null,
  check (bill_id is not null or customer_id is not null)
);
create index payments_bill on payments (bill_id);
create index payments_shop_time on payments (shop_id, received_at desc);

-- Expenses -----------------------------------------------------------------------------
create table expenses (
  id           uuid primary key,
  shop_id      uuid not null references shops(id),
  category     text not null check (category in ('rent','electricity','salary','transport','tea_snacks','repair','other')),
  amount_paise bigint not null check (amount_paise > 0),
  mode         pay_mode not null default 'cash' check (mode <> 'credit'),
  note         text check (char_length(note) <= 120),
  occurred_at  timestamptz not null default now(),
  user_id      uuid not null,
  device_id    uuid not null
);
create index expenses_shop_time on expenses (shop_id, occurred_at desc);

-- Idempotency, audit, privacy ---------------------------------------------------------
create table applied_ops (
  shop_id      uuid not null references shops(id),
  client_op_id uuid not null,
  kind         text not null,
  body_hash    bytea not null,
  result       jsonb,
  applied_at   timestamptz not null default now(),
  primary key (shop_id, client_op_id)
);

create table audit_log (
  id        bigserial primary key,
  shop_id   uuid not null references shops(id),
  actor_id  uuid,
  device_id uuid,
  action    text not null,
  entity    text not null,
  entity_id uuid,
  before    jsonb,
  after     jsonb,
  approved_by uuid,
  ip        inet,
  at        timestamptz not null default clock_timestamp(),
  prev_hash bytea,
  hash      bytea not null default '\x00'
);
create index audit_log_shop on audit_log (shop_id, id desc);

create table data_requests (
  id          uuid primary key,
  shop_id     uuid not null references shops(id),
  user_id     uuid not null,
  kind        text not null check (kind in ('export','erase_account','erase_customer')),
  subject_id  uuid,
  status      text not null default 'received' check (status in ('received','in_progress','done','cancelled')),
  erase_after timestamptz,
  created_at  timestamptz not null default now(),
  done_at     timestamptz
);

-- Triggers: caches ------------------------------------------------------------------------
create function trg_stock_cache() returns trigger language plpgsql as $$
begin
  insert into item_stock (shop_id, item_id, qty_milli, updated_at)
  values (new.shop_id, new.item_id, new.delta_milli, now())
  on conflict (shop_id, item_id)
  do update set qty_milli = item_stock.qty_milli + excluded.qty_milli, updated_at = now();
  return new;
end $$;
create trigger stock_movements_cache after insert on stock_movements for each row execute function trg_stock_cache();

create function trg_ledger_cache() returns trigger language plpgsql as $$
begin
  update customers
     set balance_paise = balance_paise + case when new.kind = 'debit' then new.amount_paise else -new.amount_paise end,
         updated_at = now()
   where id = new.customer_id and shop_id = new.shop_id;
  if not found then raise exception 'customer not found for ledger entry'; end if;
  return new;
end $$;
create trigger customer_ledger_cache after insert on customer_ledger for each row execute function trg_ledger_cache();

-- Triggers: append-only guards --------------------------------------------------------------
create function trg_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'table % is append-only', tg_table_name using errcode = 'P0001';
end $$;
create trigger stock_movements_ro before update or delete on stock_movements for each row execute function trg_append_only();
create trigger customer_ledger_ro before update or delete on customer_ledger for each row execute function trg_append_only();
create trigger bill_lines_ro      before update or delete on bill_lines      for each row execute function trg_append_only();
create trigger audit_log_ro       before update or delete on audit_log       for each row execute function trg_append_only();
create trigger item_price_hist_ro before update or delete on item_price_history for each row execute function trg_append_only();
create trigger bills_no_delete    before delete on bills    for each row execute function trg_append_only();
create trigger payments_no_delete before delete on payments for each row execute function trg_append_only();
create trigger expenses_ro        before update or delete on expenses for each row execute function trg_append_only();

-- Completed bills may only move to void; nothing else may change.
create function trg_bill_guard() returns trigger language plpgsql as $$
begin
  if old.status = 'void' then raise exception 'void bills cannot change' using errcode = 'P0001'; end if;
  if new.status <> 'void' then raise exception 'completed bills cannot change' using errcode = 'P0001'; end if;
  if (new.id, new.shop_id, new.doc, new.fy, new.invoice_no, new.customer_id, new.original_bill_id, new.subtotal_paise,
      new.discount_paise, new.round_off_paise, new.total_paise, new.created_by, new.device_id, new.completed_at)
     is distinct from
     (old.id, old.shop_id, old.doc, old.fy, old.invoice_no, old.customer_id, old.original_bill_id, old.subtotal_paise,
      old.discount_paise, old.round_off_paise, old.total_paise, old.created_by, old.device_id, old.completed_at) then
    raise exception 'only void fields may change' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger bills_guard before update on bills for each row execute function trg_bill_guard();

-- Payments: only status transitions pending→confirmed/failed and confirmed→refunded.
create function trg_payment_guard() returns trigger language plpgsql as $$
begin
  if (new.id, new.shop_id, new.bill_id, new.customer_id, new.mode, new.amount_paise, new.direction, new.received_at, new.user_id, new.device_id)
     is distinct from
     (old.id, old.shop_id, old.bill_id, old.customer_id, old.mode, old.amount_paise, old.direction, old.received_at, old.user_id, old.device_id) then
    raise exception 'payment details cannot change' using errcode = 'P0001';
  end if;
  if not ((old.status = 'pending' and new.status in ('confirmed','failed'))
       or (old.status = 'confirmed' and new.status = 'refunded')
       or (old.status = 'pending' and new.status = 'refunded')) then
    raise exception 'invalid payment status change % → %', old.status, new.status using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger payments_guard before update on payments for each row execute function trg_payment_guard();

-- Bill totals: subtotal must equal the sum of its lines (checked at commit).
create function trg_bill_lines_sum() returns trigger language plpgsql as $$
declare s bigint; n int;
begin
  select coalesce(sum(line_total_paise), 0), count(*) into s, n from bill_lines where bill_id = new.id;
  if n = 0 then raise exception 'bill % has no lines', new.id using errcode = 'P0001'; end if;
  if s <> new.subtotal_paise then raise exception 'bill % subtotal mismatch', new.id using errcode = 'P0001'; end if;
  return null;
end $$;
create constraint trigger bills_sum_check after insert on bills deferrable initially deferred
  for each row execute function trg_bill_lines_sum();

-- Audit hash chain: serialised per shop with an advisory lock.
create function trg_audit_chain() returns trigger language plpgsql as $$
declare p bytea;
begin
  perform pg_advisory_xact_lock(hashtextextended(new.shop_id::text, 42));
  select hash into p from audit_log where shop_id = new.shop_id order by id desc limit 1;
  new.prev_hash := p;
  new.at := clock_timestamp();
  new.hash := digest(
    coalesce(p, '\x'::bytea) ||
    convert_to(concat_ws('|', new.shop_id, new.actor_id, new.device_id, new.action, new.entity, new.entity_id,
                         coalesce(new.before::text, ''), coalesce(new.after::text, ''), new.approved_by,
                         to_char(new.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8'),
    'sha256');
  return new;
end $$;
create trigger audit_log_chain before insert on audit_log for each row execute function trg_audit_chain();

-- Row-level security --------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['items','item_aliases','item_units','item_price_history','stock_movements','item_stock',
                           'purchases','customers','customer_ledger','bills','bill_lines','payments','expenses',
                           'applied_ops','audit_log','data_requests','number_series','device_series']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy shop_isolation on %I using (shop_id = app_shop_id()) with check (shop_id = app_shop_id())', t);
  end loop;
end $$;

-- shops: visible to members (for the shop picker) and to the active shop context.
alter table shops enable row level security;
alter table shops force row level security;
create policy shops_read on shops for select
  using (id = app_shop_id() or id in (select shop_id from shop_members where user_id = app_user_id() and status = 'active'));
create policy shops_insert on shops for insert with check (id = app_shop_id() and created_by = app_user_id());
create policy shops_update on shops for update using (id = app_shop_id()) with check (id = app_shop_id());

alter table shop_members enable row level security;
alter table shop_members force row level security;
create policy members_read on shop_members for select using (shop_id = app_shop_id() or user_id = app_user_id());
create policy members_write on shop_members for insert with check (shop_id = app_shop_id());
create policy members_update on shop_members for update using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
