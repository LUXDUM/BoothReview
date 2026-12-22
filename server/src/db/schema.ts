import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  char,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * users: Discord OAuth でログインしたユーザー。
 * scope は identify のみ。メールアドレス等は取得しない。
 */
export const users = pgTable("users", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  discordId: text("discord_id").notNull().unique(),
  username: text("username").notNull(),
  displayName: text("display_name").notNull(),
  /** 本人が設定した表示名。null なら Discord 表示名を使う。ログイン同期では上書きしない */
  customDisplayName: text("custom_display_name"),
  avatarUrl: text("avatar_url"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
});

/**
 * sessions: 拡張へ渡す不透明トークンのセッション。
 * トークン自体は保存せず SHA-256 ハッシュのみ (漏洩してもそのまま使えない)。
 */
export const sessions = pgTable(
  "sessions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    tokenHash: char("token_hash", { length: 64 }).notNull().unique(),
    userId: bigint("user_id", { mode: "number" })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/**
 * oauth_states: Discord 認可フローの state (CSRF 対策)。
 * state 自体はハッシュのみ保存し、callback で一回限り消費する。
 */
export const oauthStates = pgTable("oauth_states", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  stateHash: char("state_hash", { length: 64 }).notNull().unique(),
  /** 拡張の chromiumapp.org リダイレクト先 */
  redirectUri: text("redirect_uri").notNull(),
  /** 拡張側が生成した state (そのまま返す) */
  extensionState: text("extension_state").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * login_codes: 認可完了後に拡張へ渡す一回限りコード。
 * コード自体はハッシュのみ保存し、exchange でセッショントークンに替える。
 */
export const loginCodes = pgTable("login_codes", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  codeHash: char("code_hash", { length: 64 }).notNull().unique(),
  userId: bigint("user_id", { mode: "number" })
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * reviews: レビュー本体。
 * - user_id が投稿ユーザー。旧匿名レビューは user_id が null で author_hash だけを持つ
 * - status で公開/非表示/削除を管理 (物理削除はしない)
 * - (item_id, user_id) 部分ユニーク = 1つの商品あたり1ユーザー1件
 */
export const reviews = pgTable(
  "reviews",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    itemId: bigint("item_id", { mode: "number" }).notNull(),
    /** 投稿元URLから採取したショップのサブドメイン (旧データは null) */
    shop: text("shop"),
    userId: bigint("user_id", { mode: "number" }).references(() => users.id),
    /** 旧匿名レビューの匿名IDハッシュ (新規投稿では null) */
    authorHash: char("author_hash", { length: 64 }),
    rating: smallint("rating").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull().default("published"),
    hiddenReason: text("hidden_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("reviews_item_author_uq").on(t.itemId, t.authorHash),
    uniqueIndex("reviews_item_user_uq")
      .on(t.itemId, t.userId)
      .where(sql`${t.userId} IS NOT NULL`),
    index("reviews_list_idx").on(t.itemId, t.status, t.createdAt),
    index("reviews_user_idx").on(t.userId, t.createdAt),
    // ショップページ集計用 (投稿時にURLから採取したサブドメイン)。null は旧データ
    index("reviews_shop_list_idx").on(t.shop, t.status, t.createdAt),
  ],
);

/**
 * reports: 通報。
 * - reporter_user_id で同一ユーザーによる重複通報を防ぐ (旧データは reporter_hash のみ)
 */
export const reports = pgTable(
  "reports",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    reviewId: bigint("review_id", { mode: "number" })
      .notNull()
      .references(() => reviews.id),
    reporterUserId: bigint("reporter_user_id", { mode: "number" }).references(() => users.id),
    /** 旧匿名通報のハッシュ (新規通報では null) */
    reporterHash: char("reporter_hash", { length: 64 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("reports_review_reporter_uq").on(t.reviewId, t.reporterHash),
    uniqueIndex("reports_review_reporter_user_uq")
      .on(t.reviewId, t.reporterUserId)
      .where(sql`${t.reporterUserId} IS NOT NULL`),
    index("reports_review_idx").on(t.reviewId),
  ],
);

/**
 * author_blocks: 投稿禁止 (BAN) リスト。ユーザー単位。
 * - reason は管理ダッシュボード由来の参照 (例: "review:<id>") を想定
 * - 旧匿名BANは author_hash のみで残るが、新規投稿がログイン制のため実質無効
 * - 解除は管理ダッシュボードから行う (対象レビューの ID 経由で参照)
 */
export const authorBlocks = pgTable(
  "author_blocks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: bigint("user_id", { mode: "number" }).references(() => users.id, {
      onDelete: "cascade",
    }),
    /** 旧匿名BANのハッシュ (新規BANでは null) */
    authorHash: char("author_hash", { length: 64 }),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("author_blocks_user_uq")
      .on(t.userId)
      .where(sql`${t.userId} IS NOT NULL`),
    uniqueIndex("author_blocks_author_hash_uq")
      .on(t.authorHash)
      .where(sql`${t.authorHash} IS NOT NULL`),
  ],
);

/**
 * review_stats: 集計テーブル。
 * レビュー件数が増えても GET summary が O(1) となるようトリガーでメンテナンスする。
 * (トリガーは migrations の SQL で定義)
 */
export const reviewStats = pgTable("review_stats", {
  itemId: bigint("item_id", { mode: "number" }).primaryKey(),
  reviewCount: integer("review_count").notNull().default(0),
  ratingSum: integer("rating_sum").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * review_reactions: 絵文字リアクション。
 * 1ユーザーが同じレビューに同じ絵文字を付けられるのは1回まで (複合主キー)。
 * 許可絵文字の検証はアプリ側と CHECK 制約の両方で行う。
 */
export const reviewReactions = pgTable(
  "review_reactions",
  {
    reviewId: bigint("review_id", { mode: "number" })
      .notNull()
      .references(() => reviews.id, { onDelete: "cascade" }),
    userId: bigint("user_id", { mode: "number" })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.reviewId, t.userId, t.emoji] }),
    index("review_reactions_user_idx").on(t.userId),
  ],
);

/**
 * review_images: レビューの添付画像 (1件につき最大3枚。枚数上限はアプリ側で検証)。
 * path は相対パス (ファイル名) で、実ファイルは IMAGE_DIR 配下。
 * 表示順は sort_order 昇順。レビュー行自体は物理削除しないが、
 * 論理削除 (deleted) のときはアプリ側でこの行とファイルを消す。
 */
export const reviewImages = pgTable(
  "review_images",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    reviewId: bigint("review_id", { mode: "number" })
      .notNull()
      .references(() => reviews.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("review_images_review_idx").on(t.reviewId, t.sortOrder)],
);
