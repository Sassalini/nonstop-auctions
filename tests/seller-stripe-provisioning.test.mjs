import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import Stripe from 'stripe';
import { releaseDatabase } from './helpers/release-database.mjs';
import { loadServerModule } from './helpers/load-server-module.mjs';
import { sellerPaymentStatus, sellerCanAcceptTestPayments } from '../src/lib/seller-payment-status.ts';

let db;
const platform = 'acct_platformFixture';
const legacySeller = '00000000-0000-0000-0000-000000000101';
before(async () => {
  db = await releaseDatabase({ throughMigration: 18 });
  await db.query('insert into public.seller_stripe_test_accounts values ($1,$2)', [legacySeller, 'acct_existingFixture']);
  const before = (await db.query('select * from public.seller_stripe_test_accounts')).rows;
  const orders = (await db.query('select * from public.fulfilment_orders')).rows;
  await db.exec(await readFile(new URL('../supabase/migrations/019_seller_stripe_test_provisioning.sql', import.meta.url), 'utf8'));
  assert.deepEqual((await db.query('select * from public.seller_stripe_test_accounts')).rows, before);
  assert.deepEqual((await db.query('select * from public.fulfilment_orders')).rows, orders);
  // Exercise the forward migration against an already pending reservation.
  const pendingSeller = randomUUID();
  await db.query('insert into auth.users(id,email_confirmed_at) values ($1,now())', [pendingSeller]);
  await db.query('select public.reserve_seller_stripe_test_account($1,$2)', [pendingSeller, platform]);
  const intents = (await db.query('select * from public.seller_stripe_test_provisioning')).rows;
  await db.exec(await readFile(new URL('../supabase/migrations/020_seller_stripe_reservation_origin.sql', import.meta.url), 'utf8'));
  assert.deepEqual((await db.query('select * from public.seller_stripe_test_provisioning')).rows, intents);
  assert.deepEqual((await db.query('select * from public.seller_stripe_test_accounts')).rows, before);
  assert.deepEqual((await db.query('select * from public.fulfilment_orders')).rows, orders);
  await db.exec(await readFile(new URL('../supabase/migrations/021_seller_stripe_accounts_v2.sql', import.meta.url), 'utf8'));
  const migrated = (await db.query('select * from public.seller_stripe_test_provisioning')).rows;
  assert.deepEqual(migrated.map(({ api_version, successor_id, successor_created_at, rejected_request_id, retry_approved_at, ...intent }) => {
    assert.deepEqual([api_version, successor_id, successor_created_at, rejected_request_id, retry_approved_at], [1, null, null, null, null]);
    return intent;
  }), intents);
});
after(async () => db?.close());

const service = loadServerModule('../../src/lib/seller-stripe-onboarding.ts', {
  './stripe-test': { testSellerAccount: async (admin, seller) => {
    const { data, error } = await admin.from('seller_stripe_test_accounts').select('stripe_account').eq('seller_id', seller).maybeSingle();
    if (error) throw error;
    return data?.stripe_account;
  } },
});

async function fixture() {
  const seller = randomUUID();
  await db.query('insert into auth.users(id,email_confirmed_at) values ($1,now())', [seller]);
  let failBind = false, failCreate = false, loseResponse = false, mode = false;
  let createRequests = 0, creations = 0, linkCount = 0;
  const accounts = new Map(), keys = new Map();
  const admin = {
    from: table => ({ select() { return this; }, eq(column, value) { this.value = value; return this; },
      or(filter) { this.intent = filter.match(/^successor_id\.eq\.([a-f0-9-]+),id\.eq\.\1$/i)?.[1]; return this; },
      async maybeSingle() {
      const { rows } = this.intent
        ? await db.query('select * from public.seller_stripe_test_provisioning where id=$1 or successor_id=$1', [this.intent])
        : await db.query(`select * from public.${table} where seller_id=$1`, [this.value]);
      return { data: rows[0] ?? null, error: null };
    } }),
    async rpc(name, args) {
      if (name === 'bind_seller_stripe_test_account' && failBind) return { data: null, error: new Error('Synthetic database failure') };
      const values = Object.values(args), placeholders = values.map((_, i) => `$${i+1}`).join(',');
      try { return { data: (await db.query(`select public.${name}(${placeholders}) as result`, values)).rows[0].result, error: null }; }
      catch (error) { return { data: null, error }; }
    },
  };
  const stripe = {
    balance: { retrieve: async () => ({ livemode: mode }) },
    accounts: {
      retrieve: async id => id === 'acct_existingFixture' ? { id, country: 'GB', metadata: {} }
        : id ? accounts.get(id) : { id: platform },
      async *list() {},
    },
    v2: { core: {
      accounts: {
        retrieve: async id => accounts.get(id),
        async create(params, options) {
          createRequests++;
          assert.equal(params.identity.country, 'GB');
          assert.equal(params.dashboard, 'full');
          assert.deepEqual(params.defaults.responsibilities, { losses_collector: 'stripe', fees_collector: 'stripe' });
          assert.deepEqual(params.configuration, { merchant: { capabilities: { card_payments: { requested: true } } } });
          assert.equal(options.idempotencyKey, `nonstop-test-seller-v2-${params.metadata.nonstop_test_provisioning}`);
          if (failCreate) throw new Error('Synthetic Stripe failure');
          if (!keys.has(options.idempotencyKey)) {
            const account = { id: `acct_${randomUUID().replaceAll('-','')}`, ...params,
              object: 'v2.core.account', livemode: false, applied_configurations: ['merchant'],
              defaults: { responsibilities: { ...params.defaults.responsibilities, requirements_collector: 'stripe' } } };
            creations++; accounts.set(account.id, account); keys.set(options.idempotencyKey, { params: JSON.stringify(params), account });
          }
          await new Promise(resolve => setImmediate(resolve));
          const saved = keys.get(options.idempotencyKey);
          assert.equal(JSON.stringify(params), saved.params);
          if (loseResponse) throw new Error('Synthetic lost Stripe response');
          return saved.account;
        },
        async *list() { yield* [...accounts.values()]; },
      },
      accountLinks: { create: async params => {
        assert.equal(params.use_case.type, 'account_onboarding');
        assert.equal(params.use_case.account_onboarding.return_url, 'https://auction.invalid/account/seller-payments');
        assert.equal(params.use_case.account_onboarding.refresh_url, 'https://auction.invalid/account/seller-payments/refresh');
        return { account: params.account, livemode: false, url: `https://accounts.stripe.com/r/synthetic-${++linkCount}` };
      } },
    } },
  };
  return { seller, clients: { stripe, admin }, accounts, keys,
    counts: () => ({ createRequests, creations, linkCount }),
    failures: flags => { failBind = flags.bind ?? false; failCreate = flags.create ?? false; loseResponse = flags.lost ?? false; mode = flags.live ?? false; },
    async expire() { await db.query("update public.seller_stripe_test_provisioning set created_at=now()-interval '8 days' where seller_id=$1", [seller]); },
  };
}

async function accountId(clients, seller) {
  return (await service.getOrCreateSellerTestAccount(clients, seller)).id;
}

test('new seller provisions once, persists the mapping, and repeats reuse it', async () => {
  const f = await fixture();
  const id = await accountId(f.clients, f.seller);
  assert.equal(await accountId(f.clients, f.seller), id);
  assert.equal(f.counts().creations, 1);
  assert.equal(f.counts().createRequests, 1);
  assert.equal((await db.query('select stripe_account from public.seller_stripe_test_accounts where seller_id=$1', [f.seller])).rows[0].stripe_account, id);
});

test('simultaneous onboarding requests share one durable intent and one Stripe account', async () => {
  const f = await fixture();
  const ids = await Promise.all(Array.from({ length: 8 }, () => accountId(f.clients, f.seller)));
  assert.equal(new Set(ids).size, 1);
  assert.equal(f.counts().creations, 1);
  assert.equal((await db.query('select count(*) from public.seller_stripe_test_provisioning where seller_id=$1', [f.seller])).rows[0].count, 1);
});

test('lost Stripe response is reconciled by reservation metadata', async () => {
  const f = await fixture(); f.failures({ lost: true });
  assert.ok(await accountId(f.clients, f.seller));
  assert.equal(f.counts().creations, 1);
});

test('failed mapping write retries the same account and creation parameters', async () => {
  const f = await fixture(); f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller), /mapping could not be saved/);
  f.failures({});
  const id = await accountId(f.clients, f.seller);
  assert.equal(id, [...f.accounts.keys()][0]);
  assert.equal(f.counts().creations, 1);
  assert.equal(f.counts().createRequests, 1, 'Recover before replaying account creation');
});

test('after idempotency retention, recovery finds the orphan without another create', async () => {
  const f = await fixture(); f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller));
  await f.expire(); f.failures({});
  assert.equal(await accountId(f.clients, f.seller), [...f.accounts.keys()][0]);
  assert.equal(f.counts().createRequests, 1);
});

test('Stripe error retains the intent; expired unknown attempts never create again', async () => {
  const f = await fixture(); f.failures({ create: true });
  await assert.rejects(accountId(f.clients, f.seller), /could not be confirmed/);
  const intent = (await db.query('select id from public.seller_stripe_test_provisioning where seller_id=$1', [f.seller])).rows[0].id;
  await f.expire(); f.failures({});
  await assert.rejects(accountId(f.clients, f.seller), /needs reconciliation/);
  assert.equal(f.counts().createRequests, 1);
  assert.equal((await db.query('select id from public.seller_stripe_test_provisioning where seller_id=$1', [f.seller])).rows[0].id, intent);
});

test('recovery refuses ambiguous duplicate metadata or an incomplete scan', async () => {
  const f = await fixture(); f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller));
  await f.expire(); f.failures({});
  const account = [...f.accounts.values()][0];
  f.accounts.set('acct_duplicate', { ...account, id: 'acct_duplicate' });
  await assert.rejects(accountId(f.clients, f.seller), /needs reconciliation/);
  f.accounts.delete('acct_duplicate');
  f.clients.stripe.v2.core.accounts.list = async function* () { for (let i=0; i<1001; i++) yield account; };
  await assert.rejects(accountId(f.clients, f.seller), /needs reconciliation/);
  assert.equal(f.counts().creations, 1);
});

test('recovery follows pagination and a changed platform cannot create a replacement', async () => {
  const f = await fixture(); f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller));
  f.failures({});
  f.clients.stripe.accounts.retrieve = async () => ({ id: 'acct_changedPlatform' });
  await assert.rejects(accountId(f.clients, f.seller), /needs reconciliation/);
  assert.equal(f.counts().createRequests, 1);
  f.clients.stripe.accounts.retrieve = async () => ({ id: platform });
  await f.expire();
  const account = [...f.accounts.values()][0];
  f.clients.stripe.v2.core.accounts.list = async function* () { yield { id: 'acct_unrelated', metadata: {} }; yield account; };
  assert.equal(await accountId(f.clients, f.seller), account.id);
  assert.equal(f.counts().createRequests, 1);
});

test('a failed mapping lookup cannot authorize account creation', async () => {
  const f = await fixture();
  f.clients.admin.from = () => ({ select() { return this; }, eq() { return this; },
    maybeSingle: async () => ({ data: null, error: new Error('Synthetic read failure') }) });
  await assert.rejects(accountId(f.clients, f.seller), /Synthetic read failure/);
  assert.equal(f.counts().createRequests, 0);
});

test('live API mode is rejected before database provisioning or account creation', async () => {
  const f = await fixture(); f.failures({ live: true });
  await assert.rejects(accountId(f.clients, f.seller), /Sandbox required/);
  assert.equal(f.counts().createRequests, 0);
  assert.equal((await db.query('select count(*) from public.seller_stripe_test_provisioning where seller_id=$1', [f.seller])).rows[0].count, 0);
});

test('existing operator mappings are reused without provisioning or replacing accounts', async () => {
  const f = await fixture();
  assert.equal(await accountId(f.clients, legacySeller), 'acct_existingFixture');
  assert.equal(f.counts().createRequests, 0);
});

test('every onboarding continuation or expired-link refresh gets a fresh Account Link', async () => {
  const f = await fixture();
  const account = await service.getOrCreateSellerTestAccount(f.clients, f.seller);
  const first = await service.sellerTestAccountLink(f.clients.stripe, 'https://auction.invalid', account);
  const second = await service.sellerTestAccountLink(f.clients.stripe, 'https://auction.invalid', account);
  assert.notEqual(first, second);
  assert.equal(f.counts().creations, 1);
  f.clients.stripe.v2.core.accountLinks.create = async () => ({ account: account.id, livemode: false, url: 'https://malicious.invalid/' });
  await assert.rejects(service.sellerTestAccountLink(f.clients.stripe, 'https://auction.invalid', account), /Invalid onboarding redirect/);
});

test('seller payment status reflects actual capabilities and requirements', () => {
  const account = { country: 'GB', details_submitted: false, capabilities: {}, requirements: {} };
  assert.equal(sellerPaymentStatus(null).title, 'Not set up');
  assert.equal(sellerPaymentStatus(null, true).title, 'Setup in progress');
  assert.equal(sellerPaymentStatus(account).title, 'Setup in progress');
  account.details_submitted = true; account.requirements.currently_due = ['representative.verification.document'];
  assert.equal(sellerPaymentStatus(account).title, 'Verification required');
  account.requirements = { pending_verification: ['representative.verification.document'] };
  assert.equal(sellerPaymentStatus(account).title, 'Setup in progress');
  account.requirements = {}; account.charges_enabled = true; account.payouts_enabled = true; account.capabilities.card_payments = 'active';
  assert.equal(sellerPaymentStatus(account).title, 'Ready to accept payments');
  account.requirements = { disabled_reason: 'rejected.fraud' };
  assert.equal(sellerPaymentStatus(account).title, 'Restricted');
});

test('direct card checkout requires charge and payout eligibility and active cards, without platform transfers', () => {
  const ready = { country: 'GB', details_submitted: true, charges_enabled: true, payouts_enabled: true,
    capabilities: { card_payments: 'active' }, requirements: {} };
  assert.equal(sellerCanAcceptTestPayments(ready), true);
  for (const overrides of [{ charges_enabled: false }, { payouts_enabled: false }, { details_submitted: false },
    { capabilities: { card_payments: 'pending' } }, { capabilities: {} }, { country: 'US' },
    { requirements: { disabled_reason: 'requirements.past_due' } }]) {
    const account = { ...ready, ...overrides };
    assert.equal(sellerCanAcceptTestPayments(account), false);
    assert.notEqual(sellerPaymentStatus(account).title, 'Ready to accept payments');
  }
});

test('RLS and grants deny browser roles all mapping/intent access and provisioning RPCs', async () => {
  for (const role of ['anon', 'authenticated']) {
    for (const sql of [
      'select * from public.seller_stripe_test_accounts',
      'select * from public.seller_stripe_test_provisioning',
      `insert into public.seller_stripe_test_accounts values ('${legacySeller}','acct_attack')`,
      `update public.seller_stripe_test_accounts set stripe_account='acct_attack'`,
      'delete from public.seller_stripe_test_accounts',
      `select public.reserve_seller_stripe_test_account_v2('${legacySeller}','${platform}')`,
      `select public.bind_seller_stripe_test_account('${legacySeller}','${randomUUID()}','${platform}','acct_attack')`,
    ]) {
      await db.exec('begin');
      try { await db.exec(`set local role ${role}`); await assert.rejects(db.exec(sql), /permission denied/); }
      finally { await db.exec('rollback'); }
    }
  }
  const tables = await db.query("select relname,relrowsecurity from pg_class where relname in ('seller_stripe_test_accounts','seller_stripe_test_provisioning')");
  assert.ok(tables.rows.every(row => row.relrowsecurity));
});

test('service RPCs preserve reservation scope, refuse replacements, and permit safe repeated binding', async () => {
  const f = await fixture();
  await db.exec('begin; set local role service_role');
  try {
    const reserved = (await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', { p_seller: f.seller, p_platform: platform })).data;
    assert.equal(reserved.may_create, true);
    const args = { p_seller: f.seller, p_reservation: reserved.id, p_platform: platform, p_account: 'acct_boundFixture' };
    assert.equal((await f.clients.admin.rpc('bind_seller_stripe_test_account', args)).data, args.p_account);
    assert.equal((await f.clients.admin.rpc('bind_seller_stripe_test_account', args)).data, args.p_account);
    await db.exec('savepoint rejection');
    assert.ok((await f.clients.admin.rpc('bind_seller_stripe_test_account', { ...args, p_account: 'acct_replacement' })).error);
    await db.exec('rollback to savepoint rejection');
    await assert.rejects(db.exec("update public.seller_stripe_test_provisioning set created_at=now()"), /permission denied/);
  } finally { await db.exec('rollback'); }
  await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', { p_seller: f.seller, p_platform: platform });
  assert.ok((await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', { p_seller: f.seller, p_platform: 'acct_otherPlatform' })).error);
  assert.ok((await f.clients.admin.rpc('bind_seller_stripe_test_account', { p_seller: f.seller, p_reservation: randomUUID(), p_platform: platform, p_account: 'acct_wrongIntent' })).error);
});

test('expired empty reservations explain the block and preserve the original intent', async () => {
  const f = await fixture();
  const { data: intent } = await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', { p_seller: f.seller, p_platform: platform });
  await f.expire();
  await assert.rejects(accountId(f.clients, f.seller), error =>
    error.reason === 'expired_unresolved' && error.message.includes('Support code: expired_unresolved'));
  assert.equal(f.counts().createRequests, 0);
  assert.equal((await db.query('select id from public.seller_stripe_test_provisioning where seller_id=$1', [f.seller])).rows[0].id, intent.id);
});

test('a Worker interruption after creation recovers without another POST inside the retry window', async () => {
  const f = await fixture();
  f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller));
  const original = [...f.accounts.keys()][0];
  // Simulate losing the API idempotency cache: recovery must still prefer the
  // existing account's durable metadata, even before the local window expires.
  f.keys.clear(); f.failures({});
  assert.equal(await accountId(f.clients, f.seller), original);
  assert.equal(f.counts().createRequests, 1);
});

test('a scan failure or incomplete scan cannot authorize another create', async () => {
  const f = await fixture();
  await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', { p_seller: f.seller, p_platform: platform });
  f.clients.stripe.v2.core.accounts.list = async function* () { throw new Error('Synthetic read timeout'); };
  await assert.rejects(accountId(f.clients, f.seller), /Synthetic read timeout/);
  assert.equal(f.counts().createRequests, 0);
  f.clients.stripe.v2.core.accounts.list = async function* () { for (let i=0; i<1001; i++) yield { metadata: {} }; };
  await assert.rejects(accountId(f.clients, f.seller), error => error.reason === 'incomplete_scan');
  assert.equal(f.counts().createRequests, 0);
});

test('expiration during a slow recovery scan rechecks the database before any create', async () => {
  const f = await fixture();
  await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', { p_seller: f.seller, p_platform: platform });
  f.clients.stripe.v2.core.accounts.list = async function* () { await f.expire(); };
  await assert.rejects(accountId(f.clients, f.seller), error => error.reason === 'expired_unresolved');
  assert.equal(f.counts().createRequests, 0);
});

test('safe retry after an API timeout uses the original idempotency key and exact parameters', async () => {
  const f = await fixture(); f.failures({ create: true });
  await assert.rejects(accountId(f.clients, f.seller));
  const intent = (await db.query('select id from public.seller_stripe_test_provisioning where seller_id=$1', [f.seller])).rows[0].id;
  f.failures({});
  const id = await accountId(f.clients, f.seller);
  assert.equal(f.keys.get(`nonstop-test-seller-v2-${intent}`).account.id, id);
  assert.equal(f.counts().creations, 1);
});

test('owned mappings are read-only verified; tampered metadata or platforms stay blocked', async () => {
  const f = await fixture();
  const id = await accountId(f.clients, f.seller);
  const original = structuredClone(f.accounts.get(id));
  assert.equal((await service.readSellerTestAccount(f.clients, f.seller)).id, id);
  for (const overrides of [
    { metadata: { nonstop_test_provisioning: randomUUID() } },
    { identity: { country: 'US' } },
    { defaults: { responsibilities: { ...original.defaults.responsibilities, requirements_collector: 'application' } } },
  ]) {
    f.accounts.set(id, { ...original, ...overrides });
    await assert.rejects(accountId(f.clients, f.seller), error => error.reason === 'account_mismatch');
  }
  f.accounts.set(id, original);
  const retrieve = f.clients.stripe.accounts.retrieve;
  f.clients.stripe.accounts.retrieve = async id => id ? retrieve(id) : { id: 'acct_wrongPlatform' };
  await assert.rejects(service.readSellerTestAccount(f.clients, f.seller), error => error.reason === 'platform_mismatch');
  assert.equal(f.counts().createRequests, 1);
  assert.equal((await db.query('select stripe_account from public.seller_stripe_test_accounts where seller_id=$1', [f.seller])).rows[0].stripe_account, id);
});

test('a generated account mapped to a different seller cannot be resumed as a legacy mapping', async () => {
  const f = await fixture();
  const id = await accountId(f.clients, f.seller);
  const other = randomUUID();
  await db.query('insert into auth.users(id,email_confirmed_at) values ($1,now())', [other]);
  // Synthetic operator corruption; browser/service roles cannot write mappings.
  await db.query('update public.seller_stripe_test_accounts set seller_id=$1 where seller_id=$2', [other, f.seller]);
  await assert.rejects(accountId(f.clients, other), error => error.reason === 'account_mismatch');
  assert.equal(f.counts().creations, 1);
  assert.equal((await db.query('select stripe_account from public.seller_stripe_test_accounts where seller_id=$1', [other])).rows[0].stripe_account, id);
});

test('recovery refuses incorrect account metadata/controller without binding or replacing it', async () => {
  const f = await fixture(); f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller));
  f.failures({});
  const account = [...f.accounts.values()][0];
  account.defaults.responsibilities.fees_collector = 'application';
  await assert.rejects(accountId(f.clients, f.seller), error => error.reason === 'account_mismatch');
  assert.equal(f.counts().createRequests, 1);
  assert.equal((await db.query('select count(*) from public.seller_stripe_test_accounts where seller_id=$1', [f.seller])).rows[0].count, 0);
});

test('only the inserting request is new; fresh sellers do not need a platform-wide recovery scan', async () => {
  const f = await fixture();
  const args = { p_seller: f.seller, p_platform: platform };
  const first = (await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', args)).data;
  const second = (await f.clients.admin.rpc('reserve_seller_stripe_test_account_v2', args)).data;
  assert.equal(first.new_reservation, true);
  assert.equal(second.new_reservation, false);
  assert.equal(first.id, second.id);
  const fresh = await fixture();
  fresh.clients.stripe.v2.core.accounts.list = async function* () { throw new Error('Unnecessary recovery scan'); };
  assert.ok(await accountId(fresh.clients, fresh.seller));
});

test('responses without the origin flag safely recover before replay', async () => {
  const f = await fixture();
  const rpc = f.clients.admin.rpc;
  f.clients.admin.rpc = async (name, args) => {
    const result = await rpc(name, args);
    if (name === 'reserve_seller_stripe_test_account_v2' && result.data) delete result.data.new_reservation;
    return result;
  };
  f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller));
  f.failures({});
  assert.equal(await accountId(f.clients, f.seller), [...f.accounts.keys()][0]);
  assert.equal(f.counts().createRequests, 1);
});

test('operator inspection SQL is read-only and distinguishes unknown, expired and mapped state', async () => {
  const f = await fixture();
  const sql = (await readFile(new URL('../supabase/operations/inspect_seller_stripe_onboarding.sql', import.meta.url), 'utf8'))
    .replace('00000000-0000-0000-0000-000000000000', f.seller);
  async function inspect(expected) {
    const before = (await db.query('select * from public.seller_stripe_test_provisioning order by seller_id')).rows;
    const mappings = (await db.query('select * from public.seller_stripe_test_accounts order by seller_id')).rows;
    const results = await db.exec(sql);
    assert.equal(results.flatMap(result => result.rows).find(row => row.database_observation)?.database_observation, expected);
    assert.deepEqual((await db.query('select * from public.seller_stripe_test_provisioning order by seller_id')).rows, before);
    assert.deepEqual((await db.query('select * from public.seller_stripe_test_accounts order by seller_id')).rows, mappings);
  }
  await inspect('NO_MAPPING_OR_INTENT');
  f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller));
  await inspect('PENDING_OUTCOME_UNKNOWN');
  await f.expire();
  await inspect('EXPIRED_OUTCOME_UNKNOWN');
  f.failures({});
  await accountId(f.clients, f.seller);
  await inspect('MAPPED_VERIFY_STRIPE');
});

test('missing reservation data cannot authorize a provisioning request', async () => {
  const f = await fixture();
  f.clients.admin.rpc = async () => ({ data: {}, error: null });
  await assert.rejects(accountId(f.clients, f.seller), error => error.reason === 'invalid_reservation');
  assert.equal(f.counts().createRequests, 0);
});

test('v2 readiness requires both active capabilities and current verification', () => {
  const account = { object: 'v2.core.account', livemode: false, identity: { country: 'GB' },
    configuration: { merchant: { capabilities: { card_payments: { status: 'active' },
      stripe_balance: { payouts: { status: 'active' } } } } },
    requirements: { entries: [], summary: {} } };
  assert.equal(sellerCanAcceptTestPayments(account), true);
  for (const change of [
    { closed: true }, { livemode: true }, { requirements: null },
    { identity: { country: 'US' } }, { requirements: { entries: [], summary: { minimum_deadline: { status: 'currently_due' } } } },
    { requirements: { entries: [{ awaiting_action_from: 'stripe', errors: [] }] } },
    { configuration: { merchant: { capabilities: { card_payments: { status: 'active' } } } } },
  ]) assert.equal(sellerCanAcceptTestPayments({ ...account, ...change }), false);
});

test('an unapproved v1 reservation can reuse only its ownership-verified v1 account', async () => {
  const f = await fixture();
  const { rows: [intent] } = await db.query(
    'insert into public.seller_stripe_test_provisioning (seller_id,platform_account) values ($1,$2) returning *',
    [f.seller, platform]);
  await assert.rejects(accountId(f.clients, f.seller), error => error.reason === 'expired_unresolved');
  const existing = { id: 'acct_legacyOrphan', country: 'GB', object: 'account', metadata: { nonstop_test_provisioning: intent.id },
    controller: { fees: { payer: 'account' }, losses: { payments: 'stripe' }, requirement_collection: 'stripe', stripe_dashboard: { type: 'full' } } };
  f.accounts.set(existing.id, existing);
  f.clients.stripe.accounts.list = async function* () { yield existing; };
  assert.equal(await accountId(f.clients, f.seller), existing.id);
  assert.equal(await accountId(f.clients, f.seller), existing.id);
  assert.equal(f.counts().createRequests, 0);
});

test('operator-approved v1 rejection records evidence and mints only one separate v2 successor', async () => {
  const f = await fixture();
  const { rows: [intent] } = await db.query(
    "insert into public.seller_stripe_test_provisioning (seller_id,platform_account,created_at) values ($1,$2,now()-interval '2 days') returning *",
    [f.seller, platform]);
  const sql = (await readFile(new URL('../supabase/operations/approve_seller_stripe_v2_retry.sql', import.meta.url), 'utf8'))
    .replace("target_seller constant uuid := '00000000-0000-0000-0000-000000000000'", `target_seller constant uuid := '${f.seller}'`)
    .replace("target_reservation constant uuid := '00000000-0000-0000-0000-000000000000'", `target_reservation constant uuid := '${intent.id}'`)
    .replace('REPLACE_WITH_STRIPE_SANDBOX_PLATFORM_ACCOUNT_ID', platform)
    .replace('REPLACE_WITH_VERIFIED_WORKBENCH_REQUEST_ID', 'req_verifiedFixture')
    .replace('REPLACE_WITH_VERIFIED_WORKBENCH_IDEMPOTENCY_KEY', `nonstop-test-seller-v1-${intent.id}`);
  await assert.rejects(accountId(f.clients, f.seller), error => error.reason === 'expired_unresolved');
  await db.exec(sql);
  assert.equal(f.counts().creations, 0);
  const ids = await Promise.all([accountId(f.clients, f.seller), accountId(f.clients, f.seller)]);
  const { rows: [saved] } = await db.query('select * from public.seller_stripe_test_provisioning where seller_id=$1', [f.seller]);
  assert.equal(saved.id, intent.id);
  assert.deepEqual(saved.created_at, intent.created_at);
  assert.equal(saved.rejected_request_id, 'req_verifiedFixture');
  assert.notEqual(saved.successor_id, intent.id);
  assert.ok(f.keys.has(`nonstop-test-seller-v2-${saved.successor_id}`));
  assert.deepEqual(ids, [saved.stripe_account, saved.stripe_account]);
  assert.equal(f.counts().creations, 1);
  await assert.rejects(db.exec(sql), /Reservation or mapping changed/);
  await db.exec('rollback');
});

test('the pinned Stripe SDK sends v2 JSON requests and returns a hosted sandbox link', async () => {
  const f = await fixture();
  const paths = [];
  let hostedAccount;
  const stripe = new Stripe('sk_test_fixture', { maxNetworkRetries: 0,
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      const { pathname } = new URL(input);
      paths.push(pathname);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('stripe-version'), Stripe.API_VERSION);
      let response;
      switch (pathname) {
        case '/v1/balance': response = { livemode: false }; break;
        case '/v1/account': response = { id: platform }; break;
        case '/v2/core/accounts': {
          assert.equal(init.method, 'POST');
          const params = JSON.parse(init.body);
          assert.equal(headers.get('idempotency-key'), `nonstop-test-seller-v2-${params.metadata.nonstop_test_provisioning}`);
          response = hostedAccount = { ...params, id: 'acct_hostedFixture', object: 'v2.core.account',
            livemode: false, applied_configurations: ['merchant'],
            defaults: { responsibilities: { ...params.defaults.responsibilities, requirements_collector: 'stripe' } } };
          break;
        }
        case '/v2/core/account_links': {
          assert.equal(init.method, 'POST');
          const params = JSON.parse(init.body);
          assert.equal(params.account, hostedAccount.id);
          assert.equal(params.use_case.type, 'account_onboarding');
          response = { account: hostedAccount.id, livemode: false, url: 'https://accounts.stripe.com/r/fixture' };
          break;
        }
        default: assert.fail(`Unexpected Stripe endpoint ${pathname}`);
      }
      return Response.json(response);
    }),
  });
  const account = await service.getOrCreateSellerTestAccount({ stripe, admin: f.clients.admin }, f.seller);
  assert.equal(account.id, hostedAccount.id);
  assert.equal(await service.sellerTestAccountLink(stripe, 'https://auction.invalid', account), 'https://accounts.stripe.com/r/fixture');
  assert.deepEqual(paths, ['/v1/balance', '/v1/account', '/v2/core/accounts', '/v2/core/account_links']);
});

test('an account event repairs a missing mapping after a failed write and repeats safely', async () => {
  const f = await fixture();
  f.failures({ bind: true });
  await assert.rejects(accountId(f.clients, f.seller), /mapping could not be saved/);
  const [id] = f.accounts.keys();
  f.failures({});
  await service.reconcileSellerAccountEvent(f.clients, id);
  await service.reconcileSellerAccountEvent(f.clients, id);
  assert.equal(await accountId(f.clients, f.seller), id);
  assert.equal(f.counts().createRequests, 1);
});
