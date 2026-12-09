ALTER TABLE `sales` RENAME COLUMN `note` TO `sell_note`;
--> statement-breakpoint
ALTER TABLE `sales` ADD COLUMN `staff_note` text DEFAULT '' NOT NULL;
--> statement-breakpoint
INSERT INTO `customers` (`name`, `phone`, `created_at`)
SELECT 'Walk-In', '09000001111', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE NOT EXISTS (
  SELECT 1 FROM `customers`
  WHERE lower(trim(`name`)) IN ('walk-in', 'walk in', 'walk-in customer', 'walk-in,')
     OR `phone` = '09000001111'
);
--> statement-breakpoint
UPDATE `customers` SET `name` = 'Walk-In'
WHERE `id` = (
  SELECT `id` FROM `customers`
  WHERE lower(trim(`name`)) IN ('walk-in', 'walk in', 'walk-in customer', 'walk-in,')
  ORDER BY `id` LIMIT 1
);
--> statement-breakpoint
UPDATE `sales`
SET `customer_id` = (
      SELECT `id` FROM `customers`
      WHERE lower(trim(`name`)) IN ('walk-in', 'walk in', 'walk-in customer', 'walk-in,')
         OR `phone` = '09000001111'
      ORDER BY `id` LIMIT 1
    ),
    `customer_name` = 'Walk-In'
WHERE `customer_id` IS NULL;
--> statement-breakpoint
UPDATE `sales` SET `customer_name` = 'Walk-In'
WHERE `customer_name` = 'Walk-In Customer';
