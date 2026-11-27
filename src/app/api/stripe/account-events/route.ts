import Stripe from "stripe";
import { reconcileSellerAccountEvent } from "@/lib/seller-stripe-onboarding";
import { stripeTestClients, stripeTestConfig } from "@/lib/stripe-test";

const accountEvents = new Set([
  "v2.core.account.created",
  "v2.core.account.updated",
  "v2.core.account[requirements].updated",
  "v2.core.account[configuration.merchant].capability_status_updated",
]);

export async function POST(request: Request) {
  const config = stripeTestConfig();
  const secret = process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
  if (!config || !secret?.startsWith("whsec_")) return new Response(null, { status: 503 });
  const signature = request.headers.get("stripe-signature");
  if (!signature || signature.length > 4096 || Number(request.headers.get("content-length")) > 1024 * 1024) {
    return new Response(null, { status: 400 });
  }

  const clients = stripeTestClients(config);
  let event: Awaited<ReturnType<typeof clients.stripe.parseEventNotificationAsync>>;
  try {
    const body = await request.text();
    if (body.length > 1024 * 1024) return new Response(null, { status: 413 });
    event = await clients.stripe.parseEventNotificationAsync(body, signature, secret, undefined, Stripe.createSubtleCryptoProvider());
  } catch {
    return new Response(null, { status: 400 });
  }

  try {
    const account = "related_object" in event ? event.related_object : null;
    if (event.livemode === false && accountEvents.has(event.type) &&
      account?.type === "v2.core.account" && "id" in account &&
      typeof account.id === "string" && /^acct_[A-Za-z0-9]+$/.test(account.id)) {
      await reconcileSellerAccountEvent(clients, account.id);
    }
    return new Response(null, { status: 204 });
  } catch {
    console.error("Stripe test account event requires reconciliation", event.id, event.type);
    return new Response(null, { status: 503 });
  }
}
