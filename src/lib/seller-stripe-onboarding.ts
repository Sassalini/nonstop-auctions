import "server-only";
import type Stripe from "stripe";
import { stripeTestClients, testSellerAccount } from "./stripe-test";

type Clients = ReturnType<typeof stripeTestClients>;
type Reservation = { id?: string; stripe_account?: string; may_create?: boolean; new_reservation?: boolean; api_version?: 1 | 2 };
type Account = Stripe.Account | Stripe.V2.Core.Account;
const accountIncludes = ["configuration.merchant", "defaults", "identity", "requirements"] as const;

type RecoveryReason = "platform_mismatch" | "invalid_reservation" | "account_mismatch" |
  "ambiguous_accounts" | "incomplete_scan" | "expired_unresolved";

export class SellerSetupRecoveryRequired extends Error {
  constructor(readonly reason: RecoveryReason = "invalid_reservation") {
    super(`Your seller payment setup needs reconciliation. Contact support; another account will not be created. Support code: ${reason}.`);
    this.name = "SellerSetupRecoveryRequired";
  }
}

export async function requireStripeSandbox(stripe: Clients["stripe"]) {
  if ((await stripe.balance.retrieve()).livemode !== false) throw new Error("Sandbox required");
}

function validateProvisionedAccount(account: Account, reservationId: string) {
  if (account.metadata?.nonstop_test_provisioning !== reservationId) {
    throw new SellerSetupRecoveryRequired("account_mismatch");
  }
  const valid = account.object === "v2.core.account"
    ? account.livemode === false && account.identity?.country?.toUpperCase() === "GB" &&
      account.applied_configurations.includes("merchant") && account.dashboard === "full" &&
      account.defaults?.responsibilities?.fees_collector === "stripe" &&
      account.defaults.responsibilities.losses_collector === "stripe" &&
      account.defaults.responsibilities.requirements_collector === "stripe"
    : account.country === "GB" && account.controller?.fees?.payer === "account" &&
      account.controller?.losses?.payments === "stripe" && account.controller?.requirement_collection === "stripe" &&
      account.controller?.stripe_dashboard?.type === "full";
  if (!valid) throw new SellerSetupRecoveryRequired("account_mismatch");
  return account;
}

function retrieveV2(stripe: Clients["stripe"], id: string) {
  return stripe.v2.core.accounts.retrieve(id, { include: [...accountIncludes] });
}

// Returns fresh Stripe state and verifies the existing seller mapping. Used for
// seller status, onboarding and buyer checkout. It never creates a mapping.
export async function readSellerTestAccount({ stripe, admin }: Clients, sellerId: string, expectedAccount?: string) {
  const accountId = await testSellerAccount(admin, sellerId);
  if (!accountId) return null;
  if (expectedAccount && accountId !== expectedAccount) throw new SellerSetupRecoveryRequired("account_mismatch");
  const { data: intent, error } = await admin.from("seller_stripe_test_provisioning")
    .select("id,platform_account,stripe_account,api_version,successor_id").eq("seller_id", sellerId).maybeSingle();
  if (error) throw error;
  if (intent && (await stripe.accounts.retrieve(null)).id !== intent.platform_account) {
    throw new SellerSetupRecoveryRequired("platform_mismatch");
  }
  const account = intent?.api_version === 2 || intent?.successor_id
    ? await retrieveV2(stripe, accountId)
    : await stripe.accounts.retrieve(accountId);
  if (account.id !== accountId) throw new SellerSetupRecoveryRequired("account_mismatch");
  if (intent) {
    if (intent.stripe_account && intent.stripe_account !== accountId) throw new SellerSetupRecoveryRequired("account_mismatch");
    return validateProvisionedAccount(account, intent.successor_id ?? intent.id);
  }
  if (account.metadata?.nonstop_test_provisioning) throw new SellerSetupRecoveryRequired("account_mismatch");
  return account;
}

async function recoverAccount(stripe: Clients["stripe"], id: string, version: 1 | 2) {
  // Bounded scan. A missing account alone is never evidence that create failed.
  const accounts: AsyncIterable<Account> = version === 2
    ? stripe.v2.core.accounts.list({ limit: 100 })
    : stripe.accounts.list({ limit: 100 });
  let match: Account | undefined;
  let count = 0;
  for await (const account of accounts) {
    if (++count > 1000) throw new SellerSetupRecoveryRequired("incomplete_scan");
    if (account.metadata?.nonstop_test_provisioning !== id) continue;
    if (match && match.id !== account.id) throw new SellerSetupRecoveryRequired("ambiguous_accounts");
    match = version === 2 ? await retrieveV2(stripe, account.id) : account;
    validateProvisionedAccount(match, id);
  }
  return match;
}

async function bindAccount({ admin }: Clients, sellerId: string, id: string, platform: string, account: Account) {
  validateProvisionedAccount(account, id);
  if (account.object === "v2.core.account" && account.closed) throw new SellerSetupRecoveryRequired("account_mismatch");
  const { data, error } = await admin.rpc("bind_seller_stripe_test_account", {
    p_seller: sellerId, p_reservation: id, p_platform: platform, p_account: account.id,
  });
  if (error || data !== account.id) throw new Error("Seller mapping could not be saved");
  return account;
}

async function reserve({ admin }: Clients, sellerId: string, platform: string) {
  const { data, error } = await admin.rpc("reserve_seller_stripe_test_account_v2", { p_seller: sellerId, p_platform: platform });
  if (error?.message === "Seller setup requires reconciliation") throw new SellerSetupRecoveryRequired("platform_mismatch");
  if (error) throw error;
  return data as Reservation | null;
}

export async function getOrCreateSellerTestAccount(clients: Clients, sellerId: string) {
  const { stripe } = clients;
  await requireStripeSandbox(stripe);
  const existing = await readSellerTestAccount(clients, sellerId);
  if (existing) return existing;
  const platform = (await stripe.accounts.retrieve(null)).id;
  const reservation = await reserve(clients, sellerId, platform);
  if (reservation?.stripe_account) return requireMappedAccount(clients, sellerId, reservation.stripe_account);
  const id = reservation?.id;
  const version = reservation?.api_version;
  if (!id || (version !== 1 && version !== 2)) throw new SellerSetupRecoveryRequired();
  let account = reservation.new_reservation ? undefined : await recoverAccount(stripe, id, version);
  if (!account && version === 2 && reservation.may_create) {
    // Recheck after scanning. A concurrent bind or an expired window precludes
    // another create. All retries in the window share the same v2 key and body.
    const retry = reservation.new_reservation ? reservation : await reserve(clients, sellerId, platform);
    if (retry?.stripe_account) return requireMappedAccount(clients, sellerId, retry.stripe_account);
    if (retry?.id !== id || retry.api_version !== 2 || retry.may_create !== true) {
      throw new SellerSetupRecoveryRequired("expired_unresolved");
    }
    try {
      account = await stripe.v2.core.accounts.create({
        identity: { country: "GB" },
        dashboard: "full",
        defaults: { responsibilities: { fees_collector: "stripe", losses_collector: "stripe" } },
        configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
        metadata: { nonstop_test_provisioning: id },
        include: [...accountIncludes],
      }, { idempotencyKey: `nonstop-test-seller-v2-${id}` });
    } catch {
      account = await recoverAccount(stripe, id, 2);
      if (!account) throw new Error("Stripe setup could not be confirmed");
    }
  }
  if (!account) throw new SellerSetupRecoveryRequired("expired_unresolved");
  return bindAccount(clients, sellerId, id, platform, account);
}

async function requireMappedAccount(clients: Clients, sellerId: string, accountId: string) {
  const account = await readSellerTestAccount(clients, sellerId, accountId);
  if (!account) throw new SellerSetupRecoveryRequired("account_mismatch");
  return account;
}

export async function reconcileSellerAccountEvent(clients: Clients, accountId: string) {
  const { stripe, admin } = clients;
  const account = await retrieveV2(stripe, accountId);
  const id = account.metadata?.nonstop_test_provisioning;
  if (account.livemode !== false || account.closed || !id || !/^[a-f0-9-]{36}$/i.test(id)) return;
  const { data, error } = await admin.from("seller_stripe_test_provisioning")
    .select("seller_id,id,api_version,successor_id,platform_account,stripe_account")
    .or(`successor_id.eq.${id},id.eq.${id}`).maybeSingle();
  if (error) throw error;
  if (!data || (data.successor_id ? data.successor_id !== id : data.api_version !== 2)) return;
  if (data.stripe_account === accountId) return; // status is always read directly from Stripe
  const platform = (await stripe.accounts.retrieve(null)).id;
  if (platform !== data.platform_account || account.id !== accountId) throw new SellerSetupRecoveryRequired("platform_mismatch");
  await bindAccount(clients, data.seller_id, id, platform, account);
}

export async function sellerTestAccountLink(stripe: Clients["stripe"], origin: string, account: Account) {
  const urls = {
    refresh_url: `${origin}/account/seller-payments/refresh`,
    return_url: `${origin}/account/seller-payments`,
  };
  let link: { url: string };
  if (account.object === "v2.core.account") {
    if (account.closed || account.livemode !== false) throw new SellerSetupRecoveryRequired("account_mismatch");
    const v2Link = await stripe.v2.core.accountLinks.create({
      account: account.id, use_case: { type: "account_onboarding", account_onboarding: urls },
    });
    if (v2Link.account !== account.id || v2Link.livemode !== false) throw new Error("Invalid sandbox onboarding link");
    link = v2Link;
  } else {
    link = await stripe.accountLinks.create({ account: account.id, type: "account_onboarding", ...urls });
  }
  const url = new URL(link.url);
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
    !["connect.stripe.com", "accounts.stripe.com"].includes(url.hostname)) throw new Error("Invalid onboarding redirect");
  return link.url;
}
