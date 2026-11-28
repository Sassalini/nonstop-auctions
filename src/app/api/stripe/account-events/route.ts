import Stripe from "stripe";
import { reconcileSellerAccountEvent } from "@/lib/seller-stripe-onboarding";
import { stripeTestClients, stripeTestConfig } from "@/lib/stripe-test";

const accountEvents = new Set([
  "v2.core.account.created",
  "v2.core.account.updated",
  "v2.core.account[requirements].updated",
  "v2.core.account[configuration.merchant].capability_status_updated",
]);

const webhookRoute = "stripe_account_events";

function reject(reason: string, status: number) {
  console.warn({ route: webhookRoute, reason, status });
  return new Response(null, { status });
}

export async function POST(request: Request) {
  const secret = process.env.STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET;
  if (!secret) return reject("missing_webhook_secret", 503);
  if (!secret.startsWith("whsec_")) return reject("invalid_webhook_secret_format", 503);
  const config = stripeTestConfig();
  if (!config) return reject("sandbox_configuration_unavailable", 503);

  const signature = request.headers.get("stripe-signature");
  if (!signature) return reject("missing_signature_header", 400);
  if (signature.length > 4096) return reject("oversized_signature_header", 400);
  if (Number(request.headers.get("content-length")) > 1024 * 1024) {
    return reject("oversized_payload", 413);
  }

  let body: Uint8Array;
  try {
    body = new Uint8Array(await request.arrayBuffer());
  } catch {
    return reject("body_read_failed", 400);
  }
  if (body.byteLength > 1024 * 1024) return reject("oversized_payload", 413);

  const clients = stripeTestClients(config);
  let event: Awaited<ReturnType<typeof clients.stripe.parseEventNotificationAsync>>;
  try {
    event = await clients.stripe.parseEventNotificationAsync(body, signature, secret, undefined, Stripe.createSubtleCryptoProvider());
  } catch (error) {
    const invalidSignature = error instanceof Error && "type" in error &&
      error.type === "StripeSignatureVerificationError";
    return reject(invalidSignature ? "invalid_signature" : "thin_event_parse_failed", 400);
  }

  if (event.object !== "v2.core.event" || typeof event.type !== "string") {
    return reject("thin_event_parse_failed", 400);
  }
  if (event.livemode === true) return reject("live_mode_rejected", 400);
  if (event.livemode !== false) return reject("thin_event_parse_failed", 400);

  const related = "related_object" in event ? event.related_object : null;
  const relatedId = related && typeof related === "object" && "id" in related ? related.id : undefined;
  if (event.type === "v2.core.event_destination.ping") {
    if (related?.type !== "v2.core.event_destination" || typeof relatedId !== "string" ||
      !/^ed_test_[A-Za-z0-9]+$/.test(relatedId)) {
      return reject("invalid_related_object", 400);
    }
    console.info({ route: webhookRoute, reason: "ping_acknowledged", status: 200 });
    return new Response(null, { status: 200 });
  }

  if (!accountEvents.has(event.type)) {
    console.info({ route: webhookRoute, reason: "unsupported_event_type", status: 204 });
    return new Response(null, { status: 204 });
  }
  if (related?.type !== "v2.core.account" || typeof relatedId !== "string" ||
    !/^acct_[A-Za-z0-9]+$/.test(relatedId)) {
    console.warn({ route: webhookRoute, reason: "invalid_related_object", status: 204 });
    return new Response(null, { status: 204 });
  }
  try {
    await reconcileSellerAccountEvent(clients, relatedId);
    return new Response(null, { status: 204 });
  } catch {
    console.error({ route: webhookRoute, reason: "seller_reconciliation_failed", status: 503 });
    return new Response(null, { status: 503 });
  }
}
