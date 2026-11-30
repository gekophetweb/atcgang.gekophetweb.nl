ALTER TABLE "gcal_connections" ADD COLUMN "syncing_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gcal_connections" ADD COLUMN "moving_to" text;--> statement-breakpoint
ALTER TABLE "gcal_connections" ADD COLUMN "moving_to_name" text;