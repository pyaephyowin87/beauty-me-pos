ALTER TABLE `sales` ADD COLUMN `shipping_details` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `sales` ADD COLUMN `shipping_fee` integer DEFAULT 0 NOT NULL;
