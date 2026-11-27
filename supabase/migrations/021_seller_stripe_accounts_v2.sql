begin;

-- Existing intents default to v1. An approved successor carries its own immutable
-- UUID and start time. Keep the original reservation and its Stripe request evidence.
alter table public.seller_stripe_test_provisioning
 add column api_version smallint not null default 1 check (api_version in (1,2)),
 add column rejected_request_id text unique check (rejected_request_id ~ '^req_[A-Za-z0-9]+$'),
 add column retry_approved_at timestamptz,
 add column successor_id uuid unique,
 add column successor_created_at timestamptz,
 add constraint seller_stripe_test_successor_evidence check (
  (rejected_request_id is null) = (retry_approved_at is null)
  and (successor_id is null) = (successor_created_at is null)
  and (rejected_request_id is null or api_version=1)
  and (successor_id is null or (rejected_request_id is not null and successor_id<>id))
 );

-- The old Worker must never send a v1 create for a v2 reservation during rollout.
revoke execute on function public.reserve_seller_stripe_test_account(uuid,text) from service_role;

create function public.reserve_seller_stripe_test_account_v2(p_seller uuid,p_platform text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 r public.seller_stripe_test_provisioning%rowtype;
 account_id text;
 inserted boolean;
begin
 perform 1 from public.profiles where id=p_seller for update;
 if not found then raise exception 'Seller unavailable'; end if;
 select stripe_account into account_id from public.seller_stripe_test_accounts where seller_id=p_seller;
 if found then return jsonb_build_object('stripe_account',account_id); end if;
 insert into public.seller_stripe_test_provisioning(seller_id,platform_account,api_version)
 values(p_seller,p_platform,2) on conflict(seller_id) do nothing;
 inserted := found;
 select * into r from public.seller_stripe_test_provisioning where seller_id=p_seller for update;
 if r.platform_account is distinct from p_platform then raise exception 'Seller setup requires reconciliation'; end if;
 if r.retry_approved_at is not null and r.successor_id is null and r.stripe_account is null then
  update public.seller_stripe_test_provisioning set successor_id=gen_random_uuid(),successor_created_at=clock_timestamp()
  where seller_id=p_seller returning * into r;
  inserted := true;
 end if;
 return jsonb_build_object('id',coalesce(r.successor_id,r.id),'stripe_account',r.stripe_account,
   'api_version',case when r.successor_id is not null then 2 else r.api_version end,
   'may_create', (r.api_version=2 or r.successor_id is not null)
     and clock_timestamp() < coalesce(r.successor_created_at,r.created_at) + interval '7 days',
   'new_reservation',inserted);
end;
$$;

create or replace function public.bind_seller_stripe_test_account(p_seller uuid,p_reservation uuid,p_platform text,p_account text)
returns text language plpgsql security definer set search_path='' as $$
declare
 r public.seller_stripe_test_provisioning%rowtype;
 account_id text;
begin
 perform 1 from public.profiles where id=p_seller for update;
 if not found then raise exception 'Seller unavailable'; end if;
 select * into r from public.seller_stripe_test_provisioning where seller_id=p_seller for update;
 if not found or coalesce(r.successor_id,r.id) is distinct from p_reservation or r.platform_account is distinct from p_platform
   or (r.stripe_account is not null and r.stripe_account is distinct from p_account) then
  raise exception 'Seller setup does not match the reservation';
 end if;
 select stripe_account into account_id from public.seller_stripe_test_accounts where seller_id=p_seller;
 if found and account_id is distinct from p_account then
  raise exception 'Seller already has a different payment account';
 end if;
 if not found then
  insert into public.seller_stripe_test_accounts(seller_id,stripe_account) values(p_seller,p_account);
 end if;
 update public.seller_stripe_test_provisioning set stripe_account=p_account
 where seller_id=p_seller and stripe_account is null;
 return p_account;
end;
$$;

revoke all on function public.reserve_seller_stripe_test_account_v2(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.reserve_seller_stripe_test_account_v2(uuid,text) to service_role;

commit;
