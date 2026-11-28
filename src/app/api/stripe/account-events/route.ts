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
  if (!config) {
    console.warn("Stripe account webhook: sandbox configuration unavailable");
    return new Response(null, { status: 503 });
  }
  const secret = process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
  if (!secret?.startsWith("whsec_")) {
    console.warn("Stripe account webhook: thin signing secret unavailable or invalid format");
    return new Response(null, { status: 503 });
  }
  const signature = request.headers.get("stripe-signature");
  if (!signature || signature.length > 4096) {
    console.warn("Stripe account webhook: missing or oversized signature header");
    return new Response(null, { status: 400 });
  }
  if (Number(request.headers.get("content-length")) > 1024 * 1024) {
    console.warn("Stripe account webhook: oversized payload");
    return new Response(null, { status: 413 });
  }

  const clients = stripeTestClients(config);
  let event: Awaited<ReturnType<typeof clients.stripe.parseEventNotificationAsync>>;
  try {
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength > 1024 * 1024) {
      console.warn("Stripe account webhook: oversized payload");
      return new Response(null, { status: 413 });
    }
    event = await clients.stripe.parseEventNotificationAsync(body, signature, secret, undefined, Stripe.createSubtleCryptoProvider());
  } catch (error) {
    const invalidSignature = error instanceof Error && "type" in error &&
      error.type === "StripeSignatureVerificationError";
    console.warn(invalidSignature
      ? "Stripe account webhook: signature verification failed"
      : "Stripe account webhook: could not read or parse thin notification");
    return new Response(null, { status: 400 });
  }

  if (event.livemode !== false) {
    console.warn("Stripe account webhook: rejected non-sandbox notification");
    return new Response(null, { status: 400 });
  }
  const related = "related_object" in event ? event.related_object : null;
  const relatedId = related && typeof related === "object" && "id" in related ? related.id : undefined;
  if (event.type === "v2.core.event_destination.ping") {
    if (related?.type !== "v2.core.event_destination" || typeof relatedId !== "string" ||
      !/^ed_test_[A-Za-z0-9]+$/.test(relatedId)) {
      console.warn("Stripe account webhook: rejected invalid sandbox destination ping");
      return new Response(null, { status: 400 });
    }
    console.info("Stripe account webhook: verified sandbox destination ping");
    return new Response(null, { status: 200 });
  }

  try {
    if (accountEvents.has(event.type)) {
      if (related?.type === "v2.core.account" && typeof relatedId === "string" &&
        /^acct_[A-Za-z0-9]+$/.test(relatedId)) {
        await reconcileSellerAccountEvent(clients, relatedId);
      } else {
        console.warn("Stripe account webhook: ignored account notification with invalid related object");
      }
    }
    return new Response(null, { status: 204 });
  } catch {
    console.error("Stripe account webhook: seller account event requires reconciliation");
    return new Response(null, { status: 503 });
  }
}
