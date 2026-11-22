-- Opening udhaar carried over from a paper khata. At most one per customer; the ledger stays append-only.
alter table customer_ledger add column is_opening boolean not null default false;
alter table customer_ledger add constraint customer_ledger_opening_plain
  check (not is_opening or (kind = 'debit' and bill_id is null and payment_id is null));
create unique index customer_ledger_opening_uq on customer_ledger (shop_id, customer_id) where is_opening;
