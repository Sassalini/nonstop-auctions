import type Stripe from "stripe";

type SellerAccount = Stripe.Account | Stripe.V2.Core.Account;

function merchantStatus(account: Stripe.V2.Core.Account) {
  const capabilities = account.configuration?.merchant?.capabilities;
  const card = capabilities?.card_payments;
  const payout = capabilities?.stripe_balance?.payouts;
  const entries = account.requirements?.entries;
  const deadline = account.requirements?.summary?.minimum_deadline?.status;
  const details = [...(card?.status_details ?? []), ...(payout?.status_details ?? [])];
  const restricted = account.closed === true || account.livemode !== false ||
    account.identity?.country?.toUpperCase() !== "GB" ||
    [card?.status, payout?.status].some(status => status === "rejected" || status === "unsupported") ||
    details.some(detail => detail.resolution === "contact_stripe");
  const due = deadline === "currently_due" || deadline === "past_due" ||
    entries?.some(entry => entry.errors.length > 0);
  const pending = entries?.some(entry => entry.awaiting_action_from === "stripe") ||
    details.some(detail => detail.code === "requirements_pending_verification");
  return { restricted, due, pending,
    ready: !restricted && !due && !pending && Array.isArray(entries) &&
      card?.status === "active" && payout?.status === "active" };
}

export function sellerCanAcceptTestPayments(account: SellerAccount) {
  if (account.object === "v2.core.account") return merchantStatus(account).ready;
  // Checkout uses direct card charges in this connected account's scope.
  // Preserve the existing requirement that sellers can both charge and pay out;
  // platform transfers are not part of this checkout model.
  return account.country === "GB" && account.details_submitted && account.charges_enabled && account.payouts_enabled &&
    account.capabilities?.card_payments === "active" && !account.requirements?.disabled_reason;
}

export function sellerPaymentStatus(account: SellerAccount | null, provisioning = false) {
  if (!account) return provisioning
    ? { title: "Setup in progress", description: "A setup request is saved. Continue to check and resume it safely.", canOnboard: true }
    : { title: "Not set up", description: "Set up a Stripe sandbox account to receive test payments for your auctions.", canOnboard: true };
  if (account.object === "v2.core.account") {
    const { restricted, due, pending, ready } = merchantStatus(account);
    if (restricted) return { title: "Restricted", description: "Your sandbox account has a restriction. Contact support or review your Stripe Dashboard.", canOnboard: false };
    if (ready) return { title: "Ready to accept payments", description: "Your sandbox account can accept test payments. No live payments or payouts are enabled by this site.", canOnboard: false };
    if (due) return { title: "Verification required", description: "Stripe needs more information. Continue onboarding to review the outstanding requirements.", canOnboard: true };
    return { title: "Setup in progress", description: pending
      ? "Stripe is reviewing your verification information. Check back for an updated status."
      : "Your sandbox account setup is incomplete. Continue onboarding with Stripe.", canOnboard: true };
  }
  const requirements = account.requirements;
  const reason = requirements?.disabled_reason;
  if (account.country !== "GB" || (reason && !reason.startsWith("requirements."))) {
    return { title: "Restricted", description: "Your sandbox account has a restriction. Contact support or review your Stripe Dashboard.", canOnboard: false };
  }
  if (account.details_submitted && (requirements?.currently_due?.length || requirements?.past_due?.length || requirements?.errors?.length)) {
    return { title: "Verification required", description: "Stripe needs more information. Continue onboarding to review the outstanding requirements.", canOnboard: true };
  }
  if (sellerCanAcceptTestPayments(account)) {
    return { title: "Ready to accept payments", description: "Your sandbox account can accept test payments. No live payments or payouts are enabled by this site.", canOnboard: false };
  }
  return { title: "Setup in progress", description: requirements?.pending_verification?.length
    ? "Stripe is reviewing your verification information. Check back for an updated status."
    : "Your sandbox account setup is incomplete. Continue onboarding with Stripe.", canOnboard: true };
}
