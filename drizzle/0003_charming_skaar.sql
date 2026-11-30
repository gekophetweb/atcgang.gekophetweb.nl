CREATE TYPE "public"."gcal_status" AS ENUM('pending', 'active', 'needs_reconnect', 'calendar_unavailable');--> statement-breakpoint
CREATE TABLE "gcal_connections" (
	"user_id" text PRIMARY KEY NOT NULL,
	"access_token" text NOT NULL,
	"refresh_token" text NOT NULL,
	"access_token_expires_at" timestamp with time zone NOT NULL,
	"scope" text NOT NULL,
	"calendar_id" text,
	"calendar_name" text,
	"time_zone" text,
	"sync_token" text,
	"status" "gcal_status" DEFAULT 'pending' NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_error" text,
	"reconnect_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gcal_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"concert_id" uuid,
	"event_id" text NOT NULL,
	"etag" text DEFAULT '' NOT NULL,
	"app_hash" text DEFAULT '' NOT NULL,
	"removed_by_user" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gcal_connections" ADD CONSTRAINT "gcal_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gcal_links" ADD CONSTRAINT "gcal_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gcal_links" ADD CONSTRAINT "gcal_links_concert_id_concerts_id_fk" FOREIGN KEY ("concert_id") REFERENCES "public"."concerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gcal_links_user_id_event_id_index" ON "gcal_links" USING btree ("user_id","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gcal_links_user_id_concert_id_index" ON "gcal_links" USING btree ("user_id","concert_id");