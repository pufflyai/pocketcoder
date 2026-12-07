CREATE TABLE "attach_leases" (
	"id" uuid PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"incarnation_id" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"session" text NOT NULL,
	"root" text NOT NULL,
	"secret_digest" bytea NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "managed_session_targets" (
	"binding_id" uuid NOT NULL,
	"principal_id" uuid,
	"session_id" uuid,
	"controller" text NOT NULL,
	"workspace_id" uuid NOT NULL,
	"incarnation_id" text NOT NULL,
	"root" text NOT NULL,
	"lease_id" uuid NOT NULL,
	"lease" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attached_at" timestamp with time zone NOT NULL,
	CONSTRAINT "managed_session_targets_pkey" PRIMARY KEY("principal_id","session_id")
);
--> statement-breakpoint
CREATE INDEX "attach_leases_workspace" ON "attach_leases" ("workspace_id");--> statement-breakpoint
ALTER TABLE "managed_session_targets" ADD CONSTRAINT "managed_session_targets_principal_id_principals_id_fkey" FOREIGN KEY ("principal_id") REFERENCES "principals"("id");