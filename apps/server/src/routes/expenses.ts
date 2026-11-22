import type { FastifyInstance } from 'fastify';
import { schemas } from '@voiceshop/core';
import { authenticate, idempotent, inShop, parse, type Services } from '../context';
import { uuidv7 } from '../lib/crypto';

/** Shop expenses (rent, electricity, salary, tea...). */

export default async function expenseRoutes(app: FastifyInstance, svc: Services) {
  app.addHook('preHandler', async (req) => {
    await authenticate(svc, req);
  });

  // ---------------- Expenses ----------------
  app.post('/expenses', async (req, reply) => {
    const body = parse(schemas.ExpenseCreate, req.body);
    return inShop(svc, req, async (ctx) => {
      await ctx.require('expense.create');
      const out = await idempotent(ctx, body.client_id, 'expense.create', body, async () => {
        const id = uuidv7();
        await ctx.db.query(
          `insert into expenses (id, shop_id, category, amount_paise, mode, note, user_id, device_id) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id, ctx.shopId, body.category, body.amount_paise, body.mode, body.note ?? null, ctx.userId, ctx.deviceId],
        );
        await ctx.audit('expense.create', 'expense', id, null, { category: body.category, amount_paise: body.amount_paise });
        return { id };
      });
      reply.code(201);
      return out;
    });
  });

  app.get('/expenses', async (req) => {
    const q = parse(schemas.ListQuery, req.query);
    return inShop(svc, req, async (ctx) => {
      const all = ctx.can('expense.view_all');
      const r = await ctx.db.query(
        `select id, category, amount_paise, mode, note, occurred_at, user_id from expenses
          where ($1::boolean or user_id = $2) order by occurred_at desc limit $3`,
        [all, ctx.userId, q.limit],
      );
      return { expenses: r.rows };
    });
  });
}

