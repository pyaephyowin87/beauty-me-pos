ALTER TABLE `product_options` ADD COLUMN `weight_kg` real DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `stock_transfer_item_batches` ADD COLUMN `transport_per_unit` integer DEFAULT 0 NOT NULL;
