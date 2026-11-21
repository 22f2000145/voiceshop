-- Least privilege for the API role. Append-only tables get no UPDATE/DELETE at all.
revoke all on schema public from public;
grant usage on schema public to vs_app;

grant select, insert, update on users, devices, refresh_tokens, otp_codes, shops, shop_members,
  number_series, device_series, items, item_stock, customers, bills, payments, applied_ops, data_requests to vs_app;
grant select, insert on stock_movements, customer_ledger, bill_lines, audit_log, item_price_history,
  expenses, purchases to vs_app;
grant select, insert, delete on item_aliases, item_units, used_tokens to vs_app;
grant delete on otp_codes to vs_app;
grant usage, select on all sequences in schema public to vs_app;
grant execute on function app_shop_id(), app_user_id() to vs_app;
