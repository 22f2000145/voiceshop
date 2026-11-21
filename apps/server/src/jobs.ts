import pg from 'pg';
import { randomBytes } from 'node:crypto';
import type { FieldCipher } from './lib/crypto';

/**
 * Daily retention job (spec 7.8). Runs as vs_jobs (BYPASSRLS, narrow grants), never as the API role.
 * - Erase accounts whose waiting period has passed: personal data removed, financial records kept as GST law requires.
 * - Delete OTP records older than 24 h and expired single-use tokens.
 */
export async function runRetention(jobsUrl: string, cipher: FieldCipher): Promise<{ erased: number; otps: number; tokens: number }> {
  const c = new pg.Client({ connectionString: jobsUrl });
  await c.connect();
  try {
    const due = await c.query(`select id, shop_id, user_id from data_requests where kind = 'erase_account' and status = 'received' and erase_after <= now()`);
    for (const r of due.rows) {
      await c.query('begin');
      try {
        await c.query(`update data_requests set status = 'in_progress' where id = $1`, [r.id]);
        const cust = await c.query(
          `update customers set name = 'Deleted customer', nickname = null, area = null, phone_hash = null, phone_enc = null, phone_last4 = null,
                  anonymised_at = coalesce(anonymised_at, now()) where shop_id = $1 returning id`,
          [r.shop_id],
        );
        await c.query(`update shop_members set status = 'removed' where shop_id = $1`, [r.shop_id]);
        await c.query(`update shops set deleted_at = now(), upi_vpa = null, address = null, phone_display = null where id = $1`, [r.shop_id]);
        const others = await c.query(`select 1 from shop_members where user_id = $1 and status = 'active' limit 1`, [r.user_id]);
        if (!others.rowCount) {
          await c.query(`update users set phone_hash = $2, phone_enc = $3, name = null, pin_hash = null, deleted_at = now() where id = $1`, [
            r.user_id, randomBytes(32), cipher.encrypt(`user:${r.user_id}`, 'deleted'),
          ]);
          await c.query(`update devices set revoked_at = coalesce(revoked_at, now()) where user_id = $1`, [r.user_id]);
          await c.query(`update refresh_tokens set revoked_at = coalesce(revoked_at, now()) where device_id in (select id from devices where user_id = $1)`, [r.user_id]);
        }
        await c.query(`insert into audit_log (shop_id, actor_id, action, entity, entity_id, after) values ($1, null, 'account.erased', 'shop', $1, $2)`, [
          r.shop_id, { customers_anonymised: cust.rowCount },
        ]);
        await c.query(`update data_requests set status = 'done', done_at = now() where id = $1`, [r.id]);
        await c.query('commit');
      } catch (e) {
        await c.query('rollback');
        throw e;
      }
    }
    const otps = await c.query(`delete from otp_codes where created_at < now() - interval '24 hours'`);
    const tokens = await c.query(`delete from used_tokens where expires_at < now()`);
    return { erased: due.rowCount ?? 0, otps: otps.rowCount ?? 0, tokens: tokens.rowCount ?? 0 };
  } finally {
    await c.end();
  }
}
