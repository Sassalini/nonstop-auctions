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

test('verified sandbox thin events reconcile the account; invalid signatures and live events cannot', async () => {
  const stripe = new Stripe('sk_test_fixture');
  const secret = 'whsec_account_synthetic';
  const previous = process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
  process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET = secret;
  const accounts = [];
  const { POST } = loadServerModule('../../src/app/api/stripe/account-events/route.ts', {
    '@/lib/stripe-test': { stripeTestConfig: () => ({}), stripeTestClients: () => ({ stripe }) },
    '@/lib/seller-stripe-onboarding': { reconcileSellerAccountEvent: async (_, id) => { accounts.push(id); } },
  });
  function request(livemode, invalid = false) {
    const payload = JSON.stringify({ id: 'evt_fixture', object: 'v2.core.event', type: 'v2.core.account[requirements].updated',
      livemode, related_object: { id: 'acct_fixture', type: 'v2.core.account', url: '/v2/core/accounts/acct_fixture' } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
    return new Request('https://auction.invalid/api/stripe/account-events', {
      method: 'POST', body: invalid ? payload + ' ' : payload, headers: { 'stripe-signature': signature },
    });
  }
  try {
    assert.equal((await POST(request(false, true))).status, 400);
    assert.equal((await POST(request(true))).status, 204);
    assert.deepEqual(accounts, []);
    assert.equal((await POST(request(false))).status, 204);
    assert.deepEqual(accounts, ['acct_fixture']);
  } finally {
    if (previous === undefined) delete process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
    else process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET = previous;
  }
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
