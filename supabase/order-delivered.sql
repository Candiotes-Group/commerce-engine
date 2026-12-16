-- "Order completed" WhatsApp on delivery. Run once in the Supabase SQL
-- editor BEFORE deploying the code that uses these columns. Safe to re-run.

alter table clients add column if not exists order_completed_template text;
alter table orders add column if not exists order_name text;          -- Shopify order number, e.g. #1003
alter table orders add column if not exists customer_first_name text; -- for the template greeting
alter table orders add column if not exists delivered_at timestamptz; -- when the courier marked it delivered
alter table orders add column if not exists completed_sent_at timestamptz; -- when the "order completed" WhatsApp went

comment on column clients.order_completed_template is 'Approved WhatsApp template sent when the courier marks an order delivered. Body: {{1}} customer first name, {{2}} order number.';

-- Turn it on for a client once its template is APPROVED in Meta:
--   update clients set order_completed_template = 'order_completed' where slug = 'belora';

-- Check courier tracking every 3 hours, 06:00 to 21:00 SAST (04:00-19:00 UTC),
-- only when a shipped order is waiting. Reuses social_call() and its Vault
-- secrets from supabase/social-publisher.sql.
select cron.schedule('orders-check-delivered', '0 4-19/3 * * *', $$
  select social_call('/api/orders/check-delivered')
  where exists (
    select 1 from orders
    where status = 'shipped' and completed_sent_at is null
      and tracking_number is not null and tracking_number <> 'N/A');
$$);
