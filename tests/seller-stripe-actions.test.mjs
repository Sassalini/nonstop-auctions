import assert from 'node:assert/strict';
import test from 'node:test';
import Stripe from 'stripe';
import { loadServerModule } from './helpers/load-server-module.mjs';

function fixture({ user = { id: 'authenticated-seller' }, enabled = true, failure = false } = {}) {
  let provisions = 0, links = 0, clients = 0, seller;
  const redirect = url => { throw Object.assign(new Error('Next redirect'), { redirectUrl: url }); };
  class SellerSetupRecoveryRequired extends Error {}
  const dependencies = {
    'next/navigation': { redirect },
    '@/lib/supabase/server': { createSupabaseServerClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) } }) },
    '@/lib/stripe-test': {
      stripeTestConfig: () => enabled ? {} : null,
      stripeTestOrigin: () => enabled ? 'https://auction.invalid' : null,
      stripeTestClients: () => { clients++; return { stripe: {}, admin: {} }; },
      testSellerAccount: async () => 'acct_authenticatedSeller',
    },
    '@/lib/transactions': {},
    '@/lib/seller-stripe-onboarding': {
      SellerSetupRecoveryRequired,
      requireStripeSandbox: async () => {},
      readSellerTestAccount: async () => ({ id: 'acct_authenticatedSeller' }),
      getOrCreateSellerTestAccount: async (_clients, id) => {
        provisions++; seller = id;
        if (failure) throw new Error('Synthetic provider failure with confidential details');
        return { id: 'acct_authenticatedSeller' };
      },
      sellerTestAccountLink: async () => { links++; return 'https://connect.stripe.com/setup/synthetic'; },
    },
  };
  return { dependencies, counts: () => ({ provisions, links, clients, seller }),
    action: loadServerModule('../../src/app/checkout-actions.ts', dependencies).openSellerTestOnboarding,
    refresh: loadServerModule('../../src/app/account/seller-payments/refresh/route.ts', dependencies).GET };
}

test('unauthenticated server action cannot provision or obtain an Account Link', async () => {
  const f = fixture({ user: null });
  assert.equal((await f.action()).error, 'Sign in to manage your seller account.');
  assert.equal(f.counts().clients, 0);
  assert.equal(f.counts().provisions, 0);
});

test('server action uses verified session identity and ignores supplied seller/account IDs', async () => {
  const f = fixture();
  await assert.rejects(f.action({ seller_id: 'victim', stripe_account: 'acct_attacker' }), error => error.redirectUrl === 'https://connect.stripe.com/setup/synthetic');
  assert.equal(f.counts().seller, 'authenticated-seller');
  assert.equal(f.counts().provisions, 1);
  assert.equal(f.counts().links, 1);
});

test('disabled sandbox blocks server action and provider failures do not expose details', async () => {
  const disabled = fixture({ enabled: false });
  assert.equal((await disabled.action()).error, 'Stripe test onboarding is unavailable.');
  assert.equal(disabled.counts().clients, 0);
  const failed = fixture({ failure: true });
  const result = await failed.action();
  assert.match(result.error, /Please try again/);
  assert.ok(!result.error.includes('confidential'));
  assert.equal(failed.counts().links, 0);
});

test('refresh authenticates, creates a new link for the mapped seller, and never provisions', async () => {
  const anonymous = fixture({ user: null });
  await assert.rejects(anonymous.refresh(), error => error.redirectUrl.startsWith('/login?'));
  assert.equal(anonymous.counts().clients, 0);
  const authenticated = fixture();
  await assert.rejects(authenticated.refresh(), error => error.redirectUrl === 'https://connect.stripe.com/setup/synthetic');
  assert.equal(authenticated.counts().provisions, 0);
  assert.equal(authenticated.counts().links, 1);
  const disabled = fixture({ enabled: false });
  await assert.rejects(disabled.refresh(), error => error.redirectUrl === '/account/seller-payments?onboarding=retry');
  assert.equal(disabled.counts().links, 0);
});

test('actual configuration rejects live credentials and mismatched sandbox settings', () => {
  const config = loadServerModule('../../src/lib/stripe-test.ts', { './seller-payment-status': {} });
  const values = { STRIPE_TEST_SECRET_KEY: 'sk_test_synthetic', STRIPE_TEST_WEBHOOK_SECRET: 'whsec_synthetic',
    NEXT_PUBLIC_SUPABASE_URL: 'https://sandbox.invalid', STRIPE_TEST_SUPABASE_URL: 'https://sandbox.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic', STRIPE_TEST_CHECKOUT_ENABLED: 'true', STRIPE_TEST_APP_ORIGIN: 'https://auction.invalid' };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, values);
    assert.ok(config.stripeTestConfig());
    assert.equal(config.stripeTestOrigin(), 'https://auction.invalid');
    process.env.STRIPE_TEST_SECRET_KEY = 'sk_live_synthetic';
    assert.equal(config.stripeTestConfig(), null);
    process.env.STRIPE_TEST_SECRET_KEY = values.STRIPE_TEST_SECRET_KEY;
    process.env.STRIPE_TEST_SUPABASE_URL = 'https://different.invalid';
    assert.equal(config.stripeTestConfig(), null);
    process.env.STRIPE_TEST_SUPABASE_URL = values.STRIPE_TEST_SUPABASE_URL;
    process.env.STRIPE_TEST_CHECKOUT_ENABLED = 'false';
    assert.equal(config.stripeTestOrigin(), null);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('signed thin pings and account notifications stay on separate paths', async t => {
  const stripe = new Stripe('sk_test_fixture', {
    httpClient: Stripe.createFetchHttpClient(async () => assert.fail('Unexpected Stripe API call')),
  });
  const secret = 'whsec_account_synthetic';
  const previous = process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
  process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET = secret;
  const warnings = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});
  const accounts = [];
  const { POST } = loadServerModule('../../src/app/api/stripe/account-events/route.ts', {
    '@/lib/stripe-test': { stripeTestConfig: () => ({}), stripeTestClients: () => ({ stripe }) },
    '@/lib/seller-stripe-onboarding': { reconcileSellerAccountEvent: async (_, id) => { accounts.push(id); } },
  });
  const accountEvent = {
    id: 'evt_fixture', object: 'v2.core.event', type: 'v2.core.account[requirements].updated', livemode: false,
    related_object: { id: 'acct_fixture', type: 'v2.core.account', url: '/v2/core/accounts/acct_fixture' },
  };
  const destinationId = 'ed_test_61Vpr03Qc3Caq24uB16Fixture';
  const ping = {
    id: 'evt_test_pingFixture', object: 'v2.core.event', type: 'v2.core.event_destination.ping', livemode: false,
    created: '2026-11-27T18:31:08.334Z',
    related_object: { id: destinationId, type: 'v2.core.event_destination',
      url: `/v2/core/event_destinations/${destinationId}` },
    reason: { type: 'request', request: { id: 'req_fixture', idempotency_key: 'fixture-key' } },
  };
  function request(event, { tamper = false, signingSecret = secret, signed = true } = {}) {
    const payload = JSON.stringify(event, null, 2);
    const headers = signed
      ? { 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret }) }
      : {};
    return new Request('https://auction.invalid/api/stripe/account-events', {
      method: 'POST', body: tamper ? payload + ' ' : payload, headers,
    });
  }
  try {
    assert.equal((await POST(request(ping))).status, 200);
    assert.equal((await POST(request(ping))).status, 200);
    delete process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
    assert.equal((await POST(request(ping))).status, 503);
    process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET = secret;
    assert.equal((await POST(request(ping, { signed: false }))).status, 400);
    assert.equal((await POST(request(ping, { tamper: true }))).status, 400);
    assert.equal((await POST(request(ping, { signingSecret: 'whsec_snapshot_synthetic' }))).status, 400);
    assert.equal((await POST(request({ ...ping, object: 'event' }))).status, 400);
    assert.equal((await POST(request({ ...ping, type: 'v2.core.account_person.updated' }))).status, 204);
    assert.equal((await POST(request({ ...ping, livemode: true }))).status, 400);
    assert.equal((await POST(request({ ...ping, related_object: accountEvent.related_object }))).status, 400);
    assert.equal((await POST(request({ ...accountEvent, livemode: true }))).status, 400);
    assert.equal((await POST(request({ ...accountEvent, related_object: ping.related_object }))).status, 204);
    assert.equal((await POST(request({
      ...accountEvent, related_object: { ...accountEvent.related_object, id: ping.related_object.id },
    }))).status, 204);
    assert.deepEqual(accounts, []);
    assert.equal((await POST(request(accountEvent))).status, 204);
    assert.deepEqual(accounts, ['acct_fixture']);
    const diagnostics = calls => calls.mock.calls.map(call => call.arguments);
    const entry = (reason, status) => [{ route: 'stripe_account_events', reason, status }];
    assert.deepEqual(diagnostics(warnings), [
      entry('missing_webhook_secret', 503),
      entry('missing_signature_header', 400),
      entry('invalid_signature', 400),
      entry('invalid_signature', 400),
      entry('thin_event_parse_failed', 400),
      entry('live_mode_rejected', 400),
      entry('invalid_related_object', 400),
      entry('live_mode_rejected', 400),
      entry('invalid_related_object', 204),
      entry('invalid_related_object', 204),
    ]);
    assert.deepEqual(diagnostics(info), [
      entry('ping_acknowledged', 200), entry('ping_acknowledged', 200), entry('unsupported_event_type', 204),
    ]);
  } finally {
    if (previous === undefined) delete process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
    else process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET = previous;
  }
});

test('a signed connected-account Checkout event settles once and platform events are ignored', async () => {
  const account = 'acct_sellerFixture';
  const attemptId = '00000000-0000-0000-0000-000000000123';
  const attempt = { id: attemptId, stripe_account: account, session_id: 'cs_test_fixture', total_minor: 5000 };
  const eventId = 'evt_paidFixture';
  const secret = 'whsec_snapshot_synthetic';
  let stripeReads = 0;
  const stripe = new Stripe('sk_test_fixture', {
    maxNetworkRetries: 0,
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      stripeReads++;
      assert.equal(new URL(input).pathname, '/v1/checkout/sessions/cs_test_fixture');
      assert.equal(new Headers(init.headers).get('Stripe-Account'), account);
      return Response.json({
        id: attempt.session_id, livemode: false, mode: 'payment', currency: 'gbp', payment_method_types: ['card'],
        amount_total: attempt.total_minor, metadata: { nonstop_test_attempt: attemptId },
        payment_status: 'paid', status: 'complete',
        payment_intent: { id: 'pi_fixture', livemode: false, currency: 'gbp', status: 'succeeded',
          amount: attempt.total_minor, amount_received: attempt.total_minor, metadata: { nonstop_test_attempt: attemptId } },
      });
    }),
  });
  const recorded = [];
  const admin = {
    from: table => ({
      select() { return this; },
      eq(field, id) { assert.equal(field, 'id'); this.id = id; return this; },
      async maybeSingle() {
        if (table === 'stripe_checkout_attempts') {
          assert.equal(this.id, attemptId);
          return { data: attempt };
        }
        assert.equal(table, 'stripe_payment_events');
        return { data: recorded.some(event => event.p_event === this.id) ? { id: this.id } : null };
      },
    }),
    async rpc(name, event) {
      assert.equal(name, 'record_test_payment');
      recorded.push(event);
      return { error: null };
    },
  };
  const stripeTest = loadServerModule('../../src/lib/stripe-test.ts', { './seller-payment-status': {} });
  const { POST } = loadServerModule('../../src/app/api/stripe/webhook/route.ts', {
    '@/lib/stripe-test': { ...stripeTest, stripeTestConfig: () => ({ signingSecret: secret }),
      stripeTestClients: () => ({ stripe, admin }) },
    '@/lib/transactions': { isUuid: value => value === attemptId },
  });
  function deliver(eventAccount) {
    const body = JSON.stringify({ id: eventId, object: 'event', type: 'checkout.session.completed', livemode: false,
      account: eventAccount, data: { object: { id: attempt.session_id, metadata: { nonstop_test_attempt: attemptId } } } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret });
    return POST(new Request('https://auction.invalid/api/stripe/webhook', {
      method: 'POST', headers: { 'stripe-signature': signature }, body,
    }));
  }
  assert.equal((await deliver(undefined)).status, 204);
  assert.equal((await deliver('acct_otherSeller')).status, 204);
  assert.equal(recorded.length, 0);
  assert.equal(stripeReads, 0);
  assert.equal((await deliver(account)).status, 204);
  assert.equal((await deliver(account)).status, 204);
  assert.equal(stripeReads, 1);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].p_event, eventId);
  assert.equal(recorded[0].p_account, account);
  assert.equal(recorded[0].p_kind, 'paid');
});

test('buyer Checkout stays blocked until the v2 seller is eligible and charges that seller directly', async () => {
  const { sellerCanAcceptTestPayments } = await import('../src/lib/seller-payment-status.ts');
  const account = { object: 'v2.core.account', id: 'acct_v2Seller', livemode: false, identity: { country: 'GB' },
    configuration: { merchant: { capabilities: { card_payments: { status: 'active' },
      stripe_balance: { payouts: { status: 'pending' } } } } },
    requirements: { entries: [], summary: {} } };
  const lot = '00000000-0000-0000-0000-000000000777';
  const order = { id: 'order-fixture', lot_id: lot, seller_id: 'seller-fixture', winning_minor: 5000, fulfilment_method: null };
  const attempt = { id: 'attempt-fixture', stripe_account: account.id, total_minor: 5000, postage_minor: 0 };
  let creates = 0;
  const stripe = new Stripe('sk_test_fixture', { maxNetworkRetries: 0,
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      creates++;
      assert.equal(new URL(input).pathname, '/v1/checkout/sessions');
      assert.equal(new Headers(init.headers).get('Stripe-Account'), account.id);
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('line_items[0][price_data][currency]'), 'gbp');
      assert.equal(form.get('line_items[0][price_data][unit_amount]'), '5000');
      assert.equal([...form.keys()].some(key => /transfer_data|application_fee/.test(key)), false);
      return Response.json({ id: 'cs_test_fixture', status: 'open', url: 'https://checkout.stripe.com/c/pay/fixture' });
    }),
  });
  const admin = { rpc: async name => ({
    data: name === 'reserve_test_checkout' ? attempt : true, error: null,
  }) };
  const redirects = url => { throw Object.assign(new Error('Next redirect'), { url }); };
  const { startTestCheckout } = loadServerModule('../../src/app/checkout-actions.ts', {
    'next/navigation': { redirect: redirects },
    '@/lib/supabase/server': { createSupabaseServerClient: async () => ({
      auth: { getUser: async () => ({ data: { user: { id: 'buyer-fixture' } } }) },
      from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: order }) }),
    }) },
    '@/lib/transactions': { isUuid: value => value === lot, isCheckoutOrder: () => true },
    '@/lib/seller-stripe-onboarding': { readSellerTestAccount: async (_, id, expected) => {
      assert.equal(id, order.seller_id);
      assert.equal(expected, account.id);
      return account;
    } },
    '@/lib/stripe-test': {
      stripeTestCheckoutSetup: () => ({ origin: 'https://auction.invalid' }), stripeTestClients: () => ({ stripe, admin }),
      activeTestCheckout: async () => null, testSellerAccount: async () => account.id, sellerCanAcceptTestPayments,
      canRetryTestCheckoutCreation: () => true, testCheckoutCreatedAt: () => Math.floor(Date.now() / 1000),
      testCheckoutSessionState: () => 'open', verifyTestCheckout: () => {}, verifiedTestIntent: () => null,
    },
  });
  const form = new FormData();
  form.set('lot', lot);
  form.set('method', 'collection');
  assert.match((await startTestCheckout(form)).error, /not ready to accept payments/);
  assert.equal(creates, 0);
  account.configuration.merchant.capabilities.stripe_balance.payouts.status = 'active';
  await assert.rejects(startTestCheckout(form), error => error.url === 'https://checkout.stripe.com/c/pay/fixture');
  assert.equal(creates, 1);
});
