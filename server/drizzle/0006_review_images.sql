-- 添付画像を最大3枚にするため、reviews.image_path (1枚) を review_images テーブルへ移す (手書き)。
-- 既存の画像は sort_order=0 で移行し、実ファイル (IMAGE_DIR 配下) はそのまま使う。
CREATE TABLE IF NOT EXISTS "review_images" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"review_id" bigint NOT NULL,
	"path" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_images_sort_order_check" CHECK ("sort_order" >= 0)
);
--> statement-breakpoint
ALTER TABLE "review_images" ADD CONSTRAINT "review_images_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_images_review_idx" ON "review_images" USING btree ("review_id","sort_order");
--> statement-breakpoint
INSERT INTO "review_images" ("review_id", "path", "sort_order")
SELECT "id", "image_path", 0 FROM "reviews" WHERE "image_path" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "reviews" DROP COLUMN "image_path";
