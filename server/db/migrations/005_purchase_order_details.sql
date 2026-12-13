-- Purchase orders: free-text notes (supplier's order reference, delivery instructions) and when the order was
-- fully received. The PHP app had neither.
alter table purchase_orders
  add column notes varchar(500) null,
  add column received_at timestamptz null;

create index purchase_order_items_order on purchase_order_items(company_id, purchase_order_id);
create index stock_items_supplier on stock_items(company_id, supplier_id);
