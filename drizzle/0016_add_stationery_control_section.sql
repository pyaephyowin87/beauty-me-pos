CREATE TABLE `stationery_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sku` text NOT NULL,
	`name` text NOT NULL,
	`category` text DEFAULT '' NOT NULL,
	`unit` text DEFAULT 'Pcs' NOT NULL,
	`reorder_level` integer DEFAULT 10 NOT NULL,
	`track_mode` text DEFAULT 'count' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stationery_items_sku_unique` ON `stationery_items` (`sku`);
--> statement-breakpoint
CREATE TABLE `stationery_batches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`item_id` integer NOT NULL REFERENCES `stationery_items`(`id`),
	`purchase_id` integer REFERENCES `stationery_purchases`(`id`),
	`qty_in` integer NOT NULL,
	`qty_remaining` integer NOT NULL,
	`cost_price` integer DEFAULT 0 NOT NULL,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stationery_purchases` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`supplier` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`total_cost` integer DEFAULT 0 NOT NULL,
	`created_by` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stationery_purchase_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`purchase_id` integer NOT NULL REFERENCES `stationery_purchases`(`id`),
	`item_id` integer NOT NULL REFERENCES `stationery_items`(`id`),
	`batch_id` integer NOT NULL REFERENCES `stationery_batches`(`id`),
	`qty` integer NOT NULL,
	`cost_price` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stationery_issues` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`reference_no` text DEFAULT '' NOT NULL,
	`item_id` integer NOT NULL REFERENCES `stationery_items`(`id`),
	`qty` integer NOT NULL,
	`cost_total` integer DEFAULT 0 NOT NULL,
	`taken_by` text DEFAULT '' NOT NULL,
	`purpose` text DEFAULT '' NOT NULL,
	`expense_id` integer REFERENCES `expenses`(`id`),
	`created_by` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stationery_issue_batches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`issue_id` integer NOT NULL REFERENCES `stationery_issues`(`id`),
	`batch_id` integer NOT NULL REFERENCES `stationery_batches`(`id`),
	`qty` integer NOT NULL,
	`cost_price` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stationery_adjustments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`reference_no` text DEFAULT '' NOT NULL,
	`reason` text DEFAULT 'count_error' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_by` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stationery_adjustment_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`adjustment_id` integer NOT NULL REFERENCES `stationery_adjustments`(`id`),
	`item_id` integer NOT NULL REFERENCES `stationery_items`(`id`),
	`system_qty` integer NOT NULL,
	`counted_qty` integer NOT NULL,
	`qty_change` integer NOT NULL,
	`cost_impact` integer DEFAULT 0 NOT NULL
);
