ALTER TABLE "work_items" RENAME COLUMN "external_id" TO "tracker_id";--> statement-breakpoint
ALTER TABLE "work_items" RENAME COLUMN "identifier" TO "ticket_key";--> statement-breakpoint
ALTER TABLE "work_items" DROP CONSTRAINT "work_items_source_external_id_unique";--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_source_tracker_id_unique" UNIQUE("source","tracker_id");