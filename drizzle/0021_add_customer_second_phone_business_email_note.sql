ALTER TABLE `customers` ADD COLUMN `second_phone` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `customers` ADD COLUMN `business_name` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `customers` ADD COLUMN `email` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `customers` ADD COLUMN `note` text DEFAULT '' NOT NULL;
