-- Discord OAuth ログイン制への移行 (手書き)。
-- 旧匿名レビューは author_hash を保持したまま user_id = NULL で残す。
CREATE TABLE IF NOT EXISTS "users" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"discord_id" text NOT NULL,
	"username" text NOT NULL,
	"display_name" text NOT NULL,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	CONSTRAINT "users_discord_id_unique" UNIQUE("discord_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sessions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"token_hash" char(64) NOT NULL,
	"user_id" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oauth_states" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"state_hash" char(64) NOT NULL,
	"redirect_uri" text NOT NULL,
	"extension_state" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_states_state_hash_unique" UNIQUE("state_hash")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "login_codes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"code_hash" char(64) NOT NULL,
	"user_id" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "login_codes_code_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "login_codes" ADD CONSTRAINT "login_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sessions_user_idx" ON "sessions" USING btree ("user_id");
--> statement-breakpoint
-- reviews: ユーザー紐付けを追加し、旧匿名ハッシュは nullable 化
ALTER TABLE "reviews" ADD COLUMN "user_id" bigint;
--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reviews" ALTER COLUMN "author_hash" DROP NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "reviews_item_user_uq" ON "reviews" USING btree ("item_id","user_id") WHERE "reviews"."user_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reviews_user_idx" ON "reviews" USING btree ("user_id","created_at");
--> statement-breakpoint
-- reports: 通報ユーザーを追加し、旧匿名ハッシュは nullable 化
ALTER TABLE "reports" ADD COLUMN "reporter_user_id" bigint;
--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_reporter_user_id_users_id_fk" FOREIGN KEY ("reporter_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reports" ALTER COLUMN "reporter_hash" DROP NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "reports_review_reporter_user_uq" ON "reports" USING btree ("review_id","reporter_user_id") WHERE "reports"."reporter_user_id" IS NOT NULL;
--> statement-breakpoint
-- author_blocks: 匿名ハッシュ主キーから、ユーザー単位 (id主キー) へ移行
ALTER TABLE "author_blocks" DROP CONSTRAINT "author_blocks_pkey";
--> statement-breakpoint
ALTER TABLE "author_blocks" ADD COLUMN "id" bigserial PRIMARY KEY NOT NULL;
--> statement-breakpoint
ALTER TABLE "author_blocks" ALTER COLUMN "author_hash" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "author_blocks" ADD COLUMN "user_id" bigint;
--> statement-breakpoint
ALTER TABLE "author_blocks" ADD CONSTRAINT "author_blocks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "author_blocks_user_uq" ON "author_blocks" USING btree ("user_id") WHERE "author_blocks"."user_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "author_blocks_author_hash_uq" ON "author_blocks" USING btree ("author_hash") WHERE "author_blocks"."author_hash" IS NOT NULL;
