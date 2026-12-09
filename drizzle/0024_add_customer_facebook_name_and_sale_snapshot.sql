ALTER TABLE `customers` ADD COLUMN `facebook_name` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `sales` ADD COLUMN `customer_facebook_name` text DEFAULT '' NOT NULL;
