ALTER TABLE `website_sync_outbox` ADD `kind` text DEFAULT 'sku' NOT NULL;--> statement-breakpoint
ALTER TABLE `website_sync_outbox` ADD `product_id` integer;--> statement-breakpoint
ALTER TABLE `website_sync_log` ADD `kind` text DEFAULT 'sku' NOT NULL;
