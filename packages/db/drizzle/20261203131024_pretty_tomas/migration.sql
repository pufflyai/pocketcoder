CREATE TABLE "managed_recovery_points" (
	"id" uuid PRIMARY KEY,
	"principal_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"turn_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"template_digest" text NOT NULL,
	"state" text NOT NULL,
	"grant_digest" text NOT NULL,
	"grant_expires_at" timestamp with time zone NOT NULL,
	"archive_name" text,
	"archive_digest" text,
	"archive_bytes" bigint,
	"created_at" timestamp with time zone NOT NULL,
	"committed_at" timestamp with time zone,
	CONSTRAINT "managed_recovery_points_request" UNIQUE("principal_id","session_id","request_id")
);
--> statement-breakpoint
CREATE INDEX "managed_recovery_points_session" ON "managed_recovery_points" ("principal_id","session_id","state");--> statement-breakpoint
ALTER TABLE "managed_recovery_points" ADD CONSTRAINT "managed_recovery_points_principal_id_principals_id_fkey" FOREIGN KEY ("principal_id") REFERENCES "principals"("id");