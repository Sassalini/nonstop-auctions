# Stripe Accounts v2 sandbox rollout and seller recovery

## Account and payment model

Sandbox sellers use UK merchant configuration, full Stripe Dashboard access, and
the card payments capability. Stripe collects fees from the seller and collects
verification requirements. The Stripe losses collector is Stripe, as in the
previous controller configuration. The merchant payout capability must be active
before the app offers Checkout. The app reads Stripe requirements on return and
before opening Checkout.

Checkout creates direct GBP card charges using the seller account as the
Stripe-Account header. Existing connected-account payment, refund and dispute
snapshot events still go to /api/stripe/webhook. Refunds are handled on the
connected seller charge. There are no platform transfers or transfer reversals
in this flow. Existing mapped accounts retain their IDs and use their original
Account Link and readiness paths.

The repository pins stripe-node 23.1.0, whose default is 2026-10-28.endive and
which includes stable Accounts v2, v2 Account Links and thin event verification.
The Checkout API and signing configuration can stay on their existing versions.
Stripe documents the current stable version separately in its API versioning guide.

- [Accounts v2 configuration and controller mapping](https://docs.stripe.com/connect/accounts-v2/connected-account-configuration)
- [Direct charge Checkout and refunds](https://docs.stripe.com/connect/direct-charges?platform=web&ui=stripe-hosted)
- [Account Links](https://docs.stripe.com/api/v2/core/account-links/create)
- [Account events](https://docs.stripe.com/api/v2/core/accounts/event-types)
- [API v2 idempotency](https://docs.stripe.com/api-v2-overview#idempotency)
- [Stripe API versioning](https://docs.stripe.com/api/versioning)

## Sandbox setup after rollout approval

1. Confirm the dedicated Supabase test project and Stripe sandbox, including
   Accounts v2 access and Connect settings for full Dashboard merchant accounts.
   Confirm the Worker points to the dedicated Supabase project.
2. Apply migration 021 in that sandbox after 017, 019 and 020. Coordinate Worker
   rollout with the migration. Migration 021 revokes the legacy reserve RPC
   from the old Worker, so seller provisioning through that Worker stops until
   the new code is deployed.
3. In Stripe Workbench, use **Connected accounts** for the sandbox snapshot
   destination at /api/stripe/webhook and set its signing secret as
   STRIPE_TEST_WEBHOOK_SECRET. See the
   [payment event list](PAYMENTS_AND_CONNECT_READINESS.md#local-and-staging-setup).
   Use **Your account** for the sandbox thin destination at
   /api/stripe/account-events and subscribe to
   v2.core.account.created, v2.core.account.updated,
   v2.core.account[requirements].updated and
   v2.core.account[configuration.merchant].capability_status_updated. Set its
   separate signing secret as STRIPE_TEST_ACCOUNT_WEBHOOK_SECRET. A signed sandbox
   destination ping should receive HTTP 200 and leaves seller records untouched.
4. Verify the deployed staging Worker has STRIPE_TEST_CHECKOUT_ENABLED=true,
   STRIPE_TEST_SECRET_KEY, STRIPE_TEST_WEBHOOK_SECRET, STRIPE_TEST_APP_ORIGIN,
   STRIPE_TEST_SUPABASE_URL matching NEXT_PUBLIC_SUPABASE_URL, and the matching
   staging SUPABASE_SERVICE_ROLE_KEY. Keep this flow disabled in production.
5. Use a fresh seller and a buyer with a won auction. Open hosted onboarding,
   repeat the click and check that the account ID stays the same. Complete the
   sandbox information, return, and check actual readiness. Use a Stripe test
   card on the buyer order. Confirm the signed event settles the order once,
   then check collection or dispatch and a test refund in the seller's Stripe
   Dashboard. Follow Workbench delivery logs for both event destinations.

## Recover the 17 November reservation

Workbench shows POST /v1/accounts returned HTTP 400 with invalid_request_error
and directed the platform to Accounts v2. The screenshot shows the key
nonstop-test-seller-v1-811c7c80-d5f2-4d49-a67f-2e4b1e9d94ba and an Original
request field. Copy the request IDs directly from Workbench. Two restricted
accounts shown in the evidence were connected on 9 November. Neither has been
linked to this seller.

1. Verify the sandbox name and platform account ID in Stripe Workbench and
   the isolated Supabase project. In a read-only transaction there, locate the
   reservation by ID and record the seller UUID, reserved platform, timestamp
   and both sides of the mapping. For example:

   ```sql
   begin read only;
   select p.seller_id, p.id, p.created_at, p.platform_account,
          p.stripe_account as provisioned_account, m.stripe_account as mapped_account
   from public.seller_stripe_test_provisioning p
   left join public.seller_stripe_test_accounts m on m.seller_id=p.seller_id
   where p.id='811c7c80-d5f2-4d49-a67f-2e4b1e9d94ba';
   commit;
   ```

   Confirm the seller UUID against the affected test login. After migration 021,
   also query api_version, rejected_request_id, retry_approved_at, successor_id
   and successor_created_at. Escalate conflicting IDs or platform scope.
2. In Workbench, open the Original request and the 17 November replay by
   request ID. Check method, path, sandbox, timestamp, full idempotency key,
   request metadata and response. Review other requests for that key and any
   account-created evidence. Trace any uncertain outcome with Stripe Support.
   List connected accounts with pagination in the same sandbox and inspect
   relevant accounts by ID, including closed v2 accounts where accessible.
   A missing list result alone does not prove that a create was rejected.
3. If an account exists, verify the exact reservation marker in Stripe metadata,
   platform scope, GB and the original controller settings. If the mapping or
   request evidence identifies another account, stop for review. A unique valid
   legacy orphan can be bound by the seller's normal Continue action after the
   migration. If application scanning cannot see a verified account, a sandbox
   operator can bind it with the existing bind_seller_stripe_test_account RPC
   using the verified seller, reservation, platform and account IDs. Do this
   only after checking the evidence and securing recovery approval.
4. If the original request and all retries were definitively rejected with no
   account created, confirm no account or mapping exists and obtain approval
   for one successor. Fill in the four verified identifiers and matching key
   in supabase/operations/approve_seller_stripe_v2_retry.sql. Run it only on the
   confirmed sandbox after migration 021. It locks the seller and records the
   rejection only if the exact expired v1 reservation still has no mapping,
   bound account or prior approval. It makes no Stripe requests.
5. The seller selects Continue. The app reserves a distinct v2 UUID once, keeps
   the original intent and rejection evidence, and uses the new key for v2.
   Check Workbench and the resulting Supabase mapping. Any remaining ambiguity
   keeps recovery on hold.

The v2 retry window is seven days, within Stripe's 30-day idempotency window.
The app uses the same request body and key during that period. The account
metadata scan and signed account event can recover a successful create across
a lost response or failed database write. After the window, a seller can still
recover an existing match. An unmatched or ambiguous reservation requires review.
