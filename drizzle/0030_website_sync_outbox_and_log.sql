ALTER TABLE `products` ADD `paused` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE `website_sync_outbox` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sku` text NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
CREATE TABLE `website_sync_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sku` text DEFAULT '' NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`result` text DEFAULT 'failed' NOT NULL,
	`response` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
