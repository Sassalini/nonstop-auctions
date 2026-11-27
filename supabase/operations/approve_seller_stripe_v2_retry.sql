-- Sandbox only. Run only after approval and the positive evidence checks in
-- docs/SELLER_STRIPE_ACCOUNTS_V2.md. This authorizes a successor for one seller.
-- It neither calls Stripe nor creates an account. The seller starts the successor.
begin;

do $$
declare
 target_seller constant uuid := '00000000-0000-0000-0000-000000000000';
 target_reservation constant uuid := '00000000-0000-0000-0000-000000000000';
 target_platform constant text := 'REPLACE_WITH_STRIPE_SANDBOX_PLATFORM_ACCOUNT_ID';
 stripe_request constant text := 'REPLACE_WITH_VERIFIED_WORKBENCH_REQUEST_ID';
 stripe_key constant text := 'REPLACE_WITH_VERIFIED_WORKBENCH_IDEMPOTENCY_KEY';
begin
 if target_seller = '00000000-0000-0000-0000-000000000000'
    or target_reservation = '00000000-0000-0000-0000-000000000000'
    or target_platform !~ '^acct_[A-Za-z0-9]+$'
    or stripe_request !~ '^req_[A-Za-z0-9]+$'
    or stripe_key <> 'nonstop-test-seller-v1-' || target_reservation::text then
  raise exception 'Fill in the verified sandbox and Workbench identifiers';
 end if;
 perform 1 from public.profiles where id=target_seller for update;
 if not found then raise exception 'Seller does not exist'; end if;
 update public.seller_stripe_test_provisioning p
 set rejected_request_id=stripe_request,retry_approved_at=clock_timestamp()
 where p.seller_id=target_seller and p.id=target_reservation and p.platform_account=target_platform
   and p.api_version=1 and p.created_at <= clock_timestamp()-interval '1 hour'
   and p.stripe_account is null and p.retry_approved_at is null and p.successor_id is null
   and not exists (select 1 from public.seller_stripe_test_accounts where seller_id=target_seller);
 if not found then raise exception 'Reservation or mapping changed, or approval already exists'; end if;
end;
$$;

commit;
