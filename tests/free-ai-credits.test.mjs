import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';

const root = path.resolve(import.meta.dirname, '..');

async function loadCreditService() {
  const server = await createServer({
    configFile: false,
    root,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    return await server.ssrLoadModule('/supabase/functions/_shared/monthly-credits.ts');
  } finally {
    await server.close();
  }
}

function makeMonthlyLedgerRpc() {
  let month = '2026-12-01';
  const plans = new Map();
  const used = new Map();
  const reservations = new Map();
  const calls = [];
  const key = (user, currentMonth = month) => `${user}:${currentMonth}`;
  const reset = () => {
    const [year, monthNumber] = month.split('-').map(Number);
    return new Date(Date.UTC(year, monthNumber, 1)).toISOString().replace('.000Z', 'Z');
  };

  const rpc = async (name, args) => {
    calls.push({ name, args });
    if (name === 'ai_reserve_monthly_credit') {
      const { p_user_id: user, p_reservation_id: id, p_operation: operation, p_requires_pro: requiresPro } = args;
      const plan = plans.get(user) ?? 'free';
      if (requiresPro && !['pro', 'infinity'].includes(plan)) {
        return { data: { allowed: false, code: 'PLAN_REQUIRED', remaining: null, reset_at: reset(), unlimited: false }, error: null };
      }
      if (reservations.has(id)) return { data: null, error: { code: '23505' } };
      if (['pro', 'infinity'].includes(plan)) {
        reservations.set(id, { user, operation, status: 'reserved', consumes: false, month });
        return { data: { allowed: true, remaining: null, reset_at: reset(), unlimited: true }, error: null };
      }
      const usageKey = key(user);
      const count = used.get(usageKey) ?? 0;
      if (count >= 8) return { data: { allowed: false, remaining: 0, reset_at: reset(), unlimited: false }, error: null };
      used.set(usageKey, count + 1);
      reservations.set(id, { user, operation, status: 'reserved', consumes: true, month });
      return { data: { allowed: true, remaining: 7 - count, reset_at: reset(), unlimited: false }, error: null };
    }
    if (name === 'ai_refund_monthly_credit' || name === 'ai_confirm_monthly_credit') {
      const reservation = reservations.get(args.p_reservation_id);
      if (!reservation) return { data: null, error: { code: 'P0002' } };
      const refund = name === 'ai_refund_monthly_credit';
      if (reservation.status === 'reserved') {
        reservation.status = refund ? 'refunded' : 'confirmed';
        if (refund && reservation.consumes) {
          const usageKey = key(reservation.user, reservation.month);
          used.set(usageKey, Math.max((used.get(usageKey) ?? 0) - 1, 0));
        }
      }
      const count = used.get(key(reservation.user, reservation.month)) ?? 0;
      return { data: { status: reservation.status, remaining: reservation.consumes ? 8 - count : null, reset_at: `${reservation.month.slice(0, 7)}-01T00:00:00Z` }, error: null };
    }
    throw new Error(`Unexpected RPC ${name}`);
  };

  return { rpc, plans, used, reservations, calls, setMonth(value) { month = value; } };
}

test('Free monthly credits: eight shared routine/recommendation reservations, ninth denied', async () => {
  const { MonthlyCreditService } = await loadCreditService();
  const ledger = makeMonthlyLedgerRpc();
  const credits = new MonthlyCreditService({ rpc: ledger.rpc });
  const operations = ['routine', 'recommendation', 'routine', 'recommendation', 'routine', 'recommendation', 'routine', 'recommendation'];
  const accepted = [];
  for (const [index, operation] of operations.entries()) {
    accepted.push(await credits.reserve('free-user', `reservation-${index}`, operation));
  }
  assert.equal(accepted.length, 8);
  assert.equal(accepted[7].remaining, 0);
  assert.equal((await credits.reserve('free-user', 'reservation-ninth', 'routine')).allowed, false);
  assert.equal(ledger.used.get('free-user:2026-12-01'), 8);
});

test('Free monthly credits: only one concurrent request wins the last credit', async () => {
  const { MonthlyCreditService } = await loadCreditService();
  const ledger = makeMonthlyLedgerRpc();
  ledger.used.set('racer:2026-12-01', 7);
  const first = new MonthlyCreditService({ rpc: ledger.rpc });
  const second = new MonthlyCreditService({ rpc: ledger.rpc });
  const results = await Promise.all([
    first.reserve('racer', 'race-1', 'routine'),
    second.reserve('racer', 'race-2', 'recommendation'),
  ]);
  assert.equal(results.filter((item) => item.allowed).length, 1);
  assert.equal(ledger.used.get('racer:2026-12-01'), 8);
});

test('Free monthly credits: refund is idempotent and restores only monthly usage', async () => {
  const { MonthlyCreditService } = await loadCreditService();
  const ledger = makeMonthlyLedgerRpc();
  const credits = new MonthlyCreditService({ rpc: ledger.rpc });
  await credits.reserve('refund-user', 'failed-generation', 'routine');
  await credits.refund('failed-generation');
  await credits.refund('failed-generation');
  assert.equal(ledger.used.get('refund-user:2026-12-01'), 0);
  assert.equal(ledger.reservations.get('failed-generation').status, 'refunded');
  assert.equal(ledger.calls.filter((call) => call.name === 'ai_consume_quota').length, 0);
});

test('Free monthly credits: new UTC month, missing/null plan Free, Pro and Infinity unlimited', async () => {
  const { MonthlyCreditService } = await loadCreditService();
  const ledger = makeMonthlyLedgerRpc();
  const credits = new MonthlyCreditService({ rpc: ledger.rpc });
  const december = await credits.reserve('missing-profile', 'dec', 'routine');
  assert.equal(december.resetAt, '2027-01-01T00:00:00Z');
  ledger.plans.set('null-plan', null);
  await credits.reserve('null-plan', 'dec-null', 'recommendation');
  ledger.setMonth('2027-01-01');
  const january = await credits.reserve('missing-profile', 'jan', 'recommendation');
  assert.equal(january.remaining, 7);
  assert.equal(january.resetAt, '2027-02-01T00:00:00Z');
  ledger.plans.set('pro-user', 'pro');
  ledger.plans.set('infinity-user', 'infinity');
  assert.equal((await credits.reserve('pro-user', 'pro', 'routine')).unlimited, true);
  assert.equal((await credits.reserve('infinity-user', 'infinity', 'recommendation')).unlimited, true);
});

test('migration protects plans and routine limit with owner fences and an advisory lock', async () => {
  const sql = await readFile(path.join(root, 'supabase/migrations/20261206000100_free_ai_credits_and_routine_limit.sql'), 'utf8');
  assert.match(sql, /create function public\.ai_free_monthly_credit_limit\(\)[\s\S]*?select 8/);
  assert.match(sql, /pg_advisory_xact_lock[\s\S]*?routine_limit/);
  assert.match(sql, /coalesce\(p\.plan, 'free'\)/);
  assert.match(sql, /coalesce\(auth\.role\(\), ''\) in \('anon', 'authenticated'\)[\s\S]*?new\.plan := 'free'/);
  assert.match(sql, /create policy tt_free_credits_routines_owner_fence[\s\S]*?user_id=auth\.uid\(\)/);
  assert.match(sql, /create policy tt_free_credits_profiles_anon_deny/);
  assert.match(sql, /create policy tt_free_credits_routines_anon_deny/);
  const app = await readFile(path.join(root, 'App.tsx'), 'utf8');
  const profileSave = app.slice(app.indexOf('const saveUserProfile'), app.indexOf('const getViewTitle'));
  const profileUpsert = profileSave.match(/from\('profiles'\)\.upsert\(\{([\s\S]*?)\n    \}\)/)?.[1] ?? '';
  assert.doesNotMatch(profileUpsert, /\bplan\s*:/);
});
