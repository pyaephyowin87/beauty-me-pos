ALTER TABLE product_options ADD COLUMN wholesale_price INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE batches ADD COLUMN location TEXT NOT NULL DEFAULT 'retail';
--> statement-breakpoint
ALTER TABLE purchases ADD COLUMN location TEXT NOT NULL DEFAULT 'warehouse';
--> statement-breakpoint
ALTER TABLE purchase_items ADD COLUMN location TEXT NOT NULL DEFAULT 'warehouse';
--> statement-breakpoint
ALTER TABLE sales ADD COLUMN location TEXT NOT NULL DEFAULT 'retail';
--> statement-breakpoint
CREATE TABLE stock_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  option_id INTEGER NOT NULL REFERENCES product_options(id),
  from_location TEXT NOT NULL,
  to_location TEXT NOT NULL,
  qty INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
