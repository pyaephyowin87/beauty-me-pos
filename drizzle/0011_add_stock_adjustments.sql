CREATE TABLE `stock_adjustments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`reference_no` text DEFAULT '' NOT NULL,
	`location` text DEFAULT 'retail' NOT NULL,
	`reason` text DEFAULT 'count_error' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_by` text DEFAULT '' NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stock_adjustment_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`adjustment_id` integer NOT NULL REFERENCES `stock_adjustments`(`id`),
	`option_id` integer NOT NULL REFERENCES `product_options`(`id`),
	`batch_id` integer NOT NULL REFERENCES `batches`(`id`),
	`system_qty` integer NOT NULL,
	`counted_qty` integer NOT NULL,
	`qty_change` integer NOT NULL,
	`cost_price` integer DEFAULT 0 NOT NULL,
	`expiry_date` text
);
