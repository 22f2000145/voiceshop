-- Background jobs role: bypasses RLS (it works across shops) but holds only the grants retention needs.
grant usage on schema public to vs_jobs;
grant select, update on data_requests, customers, shop_members, shops, users, devices, refresh_tokens to vs_jobs;
grant insert on audit_log to vs_jobs;
grant select on audit_log to vs_jobs;
grant select, delete on otp_codes, used_tokens to vs_jobs;
grant usage, select on sequence audit_log_id_seq to vs_jobs;
grant execute on function app_shop_id(), app_user_id() to vs_jobs;
