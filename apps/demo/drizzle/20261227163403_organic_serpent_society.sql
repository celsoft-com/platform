CREATE TABLE "mcp_cap" (
	"client_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"cap" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_cap_client_id_user_id_pk" PRIMARY KEY("client_id","user_id"),
	CONSTRAINT "mcp_cap_level" CHECK ("mcp_cap"."cap" in ('read', 'create', 'write', 'delete', 'manage'))
);
--> statement-breakpoint
ALTER TABLE "mcp_cap" ADD CONSTRAINT "mcp_cap_client_id_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_cap" ADD CONSTRAINT "mcp_cap_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_cap_user_id_idx" ON "mcp_cap" USING btree ("user_id");