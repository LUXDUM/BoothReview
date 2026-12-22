-- 表示名変更・絵文字リアクション・スクリーンショット添付 (手書き)。
-- 既存データはそのまま残る。旧匿名レビューにも影響しない。
ALTER TABLE "users" ADD COLUMN "custom_display_name" text;
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_custom_display_name_length" CHECK ("custom_display_name" IS NULL OR char_length("custom_display_name") BETWEEN 1 AND 32);
--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "image_path" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "review_reactions" (
	"review_id" bigint NOT NULL,
	"user_id" bigint NOT NULL,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_reactions_pkey" PRIMARY KEY("review_id","user_id","emoji"),
	CONSTRAINT "review_reactions_emoji_check" CHECK ("emoji" IN ('👍', '❤️', '😂', '😮', '😢', '🎉'))
);
--> statement-breakpoint
ALTER TABLE "review_reactions" ADD CONSTRAINT "review_reactions_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "review_reactions" ADD CONSTRAINT "review_reactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_reactions_user_idx" ON "review_reactions" USING btree ("user_id");
