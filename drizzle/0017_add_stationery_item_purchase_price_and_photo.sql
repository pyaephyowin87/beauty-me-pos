ALTER TABLE `stationery_items` ADD COLUMN `purchase_price` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `stationery_items` ADD COLUMN `image_blob_key` text;
