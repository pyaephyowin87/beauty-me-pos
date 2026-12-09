CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `business_locations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'stock' NOT NULL,
	`invoice_layout` text DEFAULT 'retail' NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `business_locations_code_unique` ON `business_locations` (`code`);
--> statement-breakpoint
INSERT OR IGNORE INTO `business_locations` (`code`, `name`, `kind`, `invoice_layout`, `is_active`, `sort_order`, `created_at`) VALUES ('retail', 'Retail', 'sale', 'retail', 1, 1, 0);
--> statement-breakpoint
INSERT OR IGNORE INTO `business_locations` (`code`, `name`, `kind`, `invoice_layout`, `is_active`, `sort_order`, `created_at`) VALUES ('wholesale', 'Wholesale', 'sale', 'wholesale', 1, 2, 0);
--> statement-breakpoint
INSERT OR IGNORE INTO `business_locations` (`code`, `name`, `kind`, `invoice_layout`, `is_active`, `sort_order`, `created_at`) VALUES ('warehouse', 'Warehouse', 'stock', 'retail', 1, 3, 0);
