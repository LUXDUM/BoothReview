import { and, asc, avg, count, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  authorBlocks,
  loginCodes,
  oauthStates,
  reports,
  reviewReactions,
  reviewStats,
  reviews,
  sessions,
  users,
} from "./schema.js";
import {
  LEGACY_AUTHOR,
  REACTION_EMOJIS,
  type AuthorBlockRecord,
  type ReactionEmoji,
  type ReactionSummary,
  type ReviewRecord,
  type ReviewRepository,
  type ReviewSort,
  type ReviewStatus,
  type Summary,
  type UserRecord,
} from "../lib/repo.js";
type Db = NodePgDatabase<Record<string, never>>;

/** reviews + 作者(users) の結合行 */
type Row = {
  id: number;
  itemId: number;
  shop: string | null;
  userId: number | null;
  authorHash: string | null;
  rating: number;
  body: string;
  imagePath: string | null;
  status: string;
  hiddenReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  authorUsername: string | null;
  authorDiscordId: string | null;
  authorDisplayName: string | null;
  authorCustomDisplayName: string | null;
  authorAvatarUrl: string | null;
};

function toRecord(row: Row | undefined | null): ReviewRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    itemId: Number(row.itemId),
    userId: row.userId === null ? null : Number(row.userId),
    authorHash: row.authorHash,
    author:
      row.userId === null
        ? { ...LEGACY_AUTHOR }
        : {
            displayName:
              row.authorCustomDisplayName ??
              row.authorDisplayName ??
              row.authorUsername ??
              "ユーザー",
            username: row.authorUsername,
            discordId: row.authorDiscordId,
            avatarUrl: row.authorAvatarUrl,
          },
    rating: row.rating,
    body: row.body,
    imagePath: row.imagePath ?? null,
    shop: row.shop ?? null,
    status: row.status as ReviewStatus,
    hiddenReason: row.hiddenReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toUser(row: {
  id: number;
  discordId: string;
  username: string;
  displayName: string;
  customDisplayName: string | null;
  avatarUrl: string | null;
}): UserRecord {
  return {
    id: Number(row.id),
    discordId: row.discordId,
    username: row.username,
    displayName: row.displayName,
    customDisplayName: row.customDisplayName ?? null,
    avatarUrl: row.avatarUrl,
  };
}

/** 一覧の並び順。同評価内は新しい順にそろえる */
function reviewOrderBy(sort: ReviewSort = "newest") {
  if (sort === "rating_desc") {
    return [desc(reviews.rating), desc(reviews.createdAt), desc(reviews.id)];
  }
  if (sort === "rating_asc") {
    return [asc(reviews.rating), desc(reviews.createdAt), desc(reviews.id)];
  }
  return [desc(reviews.createdAt), desc(reviews.id)];
}

/** 管理機能共通: 通報数。生TABLE名で書く (sql テンプレート内の列補間はテーブル名が失われるため) */
const REPORT_COUNT_SQL = sql`(SELECT COUNT(*) FROM reports WHERE reports.review_id = reviews.id)`;

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

export function createDrizzleRepository(db: Db): ReviewRepository {
  /** 作者情報を付けたレビュー取得の土台 */
  function selectReviews() {
    return db
      .select({
        id: reviews.id,
        itemId: reviews.itemId,
        shop: reviews.shop,
        userId: reviews.userId,
        authorHash: reviews.authorHash,
        rating: reviews.rating,
        body: reviews.body,
        imagePath: reviews.imagePath,
        status: reviews.status,
        hiddenReason: reviews.hiddenReason,
        createdAt: reviews.createdAt,
        updatedAt: reviews.updatedAt,
        authorUsername: users.username,
        authorDiscordId: users.discordId,
        authorDisplayName: users.displayName,
        authorCustomDisplayName: users.customDisplayName,
        authorAvatarUrl: users.avatarUrl,
      })
      .from(reviews)
      .leftJoin(users, eq(reviews.userId, users.id));
  }

  const repo: ReviewRepository = {
    async ping(): Promise<void> {
      await db.execute(sql`SELECT 1`);
    },

    // --- 認証 ---

    async createOAuthState(input) {
      await db.insert(oauthStates).values(input);
    },

    async consumeOAuthState(stateHash) {
      const deleted = await db
        .delete(oauthStates)
        .where(eq(oauthStates.stateHash, stateHash))
        .returning();
      const row = deleted[0];
      if (!row || row.expiresAt.getTime() <= Date.now()) return null;
      return { redirectUri: row.redirectUri, extensionState: row.extensionState };
    },

    async upsertUser(profile) {
      const now = new Date();
      const rows = await db
        .insert(users)
        .values({ ...profile, lastLoginAt: now })
        .onConflictDoUpdate({
          target: users.discordId,
          set: {
            username: profile.username,
            displayName: profile.displayName,
            avatarUrl: profile.avatarUrl,
            updatedAt: now,
            lastLoginAt: now,
          },
        })
        .returning();
      return toUser(rows[0]!);
    },

    async getUser(id) {
      const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
      return rows[0] ? toUser(rows[0]) : null;
    },

    async setCustomDisplayName(userId, customDisplayName) {
      const rows = await db
        .update(users)
        .set({ customDisplayName, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      return rows[0] ? toUser(rows[0]) : null;
    },

    async createLoginCode(input) {
      await db.insert(loginCodes).values(input);
    },

    async consumeLoginCode(codeHash) {
      const deleted = await db
        .delete(loginCodes)
        .where(eq(loginCodes.codeHash, codeHash))
        .returning();
      const row = deleted[0];
      if (!row || row.expiresAt.getTime() <= Date.now()) return null;
      return Number(row.userId);
    },

    async createSession(input) {
      await db.insert(sessions).values(input);
    },

    async findSessionUser(tokenHash) {
      const rows = await db
        .select({
          expiresAt: sessions.expiresAt,
          id: users.id,
          discordId: users.discordId,
          username: users.username,
          displayName: users.displayName,
          customDisplayName: users.customDisplayName,
          avatarUrl: users.avatarUrl,
        })
        .from(sessions)
        .innerJoin(users, eq(sessions.userId, users.id))
        .where(eq(sessions.tokenHash, tokenHash))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      if (row.expiresAt.getTime() <= Date.now()) {
        await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
        return null;
      }
      return { user: toUser(row), expiresAt: row.expiresAt };
    },

    async deleteSession(tokenHash) {
      await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
    },

    async getUserStats(userId) {
      const rows = await db
        .select({ reviewCount: count(), avgRating: avg(reviews.rating) })
        .from(reviews)
        .where(and(eq(reviews.userId, userId), eq(reviews.status, "published")));
      const row = rows[0];
      const reviewCount = Number(row?.reviewCount ?? 0);
      return {
        reviewCount,
        averageRating:
          reviewCount === 0 || row?.avgRating === null || row?.avgRating === undefined
            ? null
            : Number(Number(row.avgRating).toFixed(2)),
      };
    },

    async listUserReviews(userId, page, perPage) {
      const where = eq(reviews.userId, userId);
      const rows = await selectReviews()
        .where(where)
        .orderBy(desc(reviews.createdAt), desc(reviews.id))
        .limit(perPage)
        .offset((page - 1) * perPage);
      const totalRows = await db.select({ total: count() }).from(reviews).where(where);
      return {
        items: rows.map((r) => toRecord(r)!),
        total: Number(totalRows[0]?.total ?? 0),
      };
    },

    // --- レビュー ---

    async listPublishedReviews(itemId, page, perPage, sort = "newest") {
      const where = and(eq(reviews.itemId, itemId), eq(reviews.status, "published"));
      const rows = await selectReviews()
        .where(where)
        .orderBy(...reviewOrderBy(sort))
        .limit(perPage)
        .offset((page - 1) * perPage);
      const totalRows = await db.select({ total: count() }).from(reviews).where(where);
      return {
        items: rows.map((r) => toRecord(r)!),
        total: Number(totalRows[0]?.total ?? 0),
      };
    },

    async getSummary(itemId): Promise<Summary> {
      const rows = await db
        .select()
        .from(reviewStats)
        .where(eq(reviewStats.itemId, itemId))
        .limit(1);
      const row = rows[0];
      if (!row) return { reviewCount: 0, ratingSum: 0 };
      return { reviewCount: row.reviewCount, ratingSum: row.ratingSum };
    },

    async listSummaries(itemIds) {
      if (itemIds.length === 0) return [];
      const rows = await db
        .select()
        .from(reviewStats)
        .where(inArray(reviewStats.itemId, itemIds));
      return rows.map((r) => ({
        itemId: Number(r.itemId),
        reviewCount: r.reviewCount,
        ratingSum: r.ratingSum,
      }));
    },

    async getShopSummary(shop): Promise<Summary> {
      const rows = await db
        .select({ reviewsCount: count(), ratingSum: sql`COALESCE(SUM(${reviews.rating}), 0)` })
        .from(reviews)
        .where(and(eq(reviews.shop, shop), eq(reviews.status, "published")));
      const row = rows[0];
      if (!row) return { reviewCount: 0, ratingSum: 0 };
      return { reviewCount: Number(row.reviewsCount), ratingSum: Number(row.ratingSum) };
    },

    async listShopReviews(shop, page, perPage, sort = "newest") {
      const where = and(eq(reviews.shop, shop), eq(reviews.status, "published"));
      const rows = await selectReviews()
        .where(where)
        .orderBy(...reviewOrderBy(sort))
        .limit(perPage)
        .offset((page - 1) * perPage);
      const totalRows = await db.select({ total: count() }).from(reviews).where(where);
      return {
        items: rows.map((r) => toRecord(r)!),
        total: Number(totalRows[0]?.total ?? 0),
      };
    },

    async findReviewByUser(itemId, userId) {
      const rows = await selectReviews()
        .where(and(eq(reviews.itemId, itemId), eq(reviews.userId, userId)))
        .limit(1);
      return toRecord(rows[0]);
    },

    async upsertReview({ itemId, userId, rating, body, shop, imagePath }) {
      // 更新/新規どちらかを返すため、まず既存を探す (レース時は後段で仕上げる)
      const existing = await repo.findReviewByUser(itemId, userId);
      if (existing) {
        // ユーザー自身の削除 (deleted) からの再投稿は「新規投稿」として復活させる。
        // 管理者/通報による hidden は復活させない。
        const revive = existing.status === "deleted";
        await db
          .update(reviews)
          .set({
            rating,
            body,
            updatedAt: new Date(),
            ...(revive ? { status: "published" as const, hiddenReason: null } : {}),
            // ショップは指定があったときだけ更新 (旧データの紐付けを消さない)
            ...(shop !== undefined ? { shop } : {}),
            // 画像も指定があったときだけ更新 (null は削除)
            ...(imagePath !== undefined ? { imagePath } : {}),
          })
          .where(eq(reviews.id, existing.id));
        return { review: (await repo.getReview(existing.id))!, created: false };
      }
      try {
        const inserted = await db
          .insert(reviews)
          .values({
            itemId,
            userId,
            rating,
            body,
            imagePath: imagePath ?? null,
            ...(shop !== undefined ? { shop } : {}),
          })
          .returning({ id: reviews.id });
        return { review: (await repo.getReview(inserted[0]!.id))!, created: true };
      } catch (e) {
        // 部分ユニーク (item_id, user_id) の競合: 同一ユーザーの同時投稿 → 更新に寄せる
        if (isUniqueViolation(e)) {
          const again = await repo.findReviewByUser(itemId, userId);
          if (again) {
            const reviveAgain = again.status === "deleted";
            await db
              .update(reviews)
              .set({
                rating,
                body,
                updatedAt: new Date(),
                ...(reviveAgain ? { status: "published" as const, hiddenReason: null } : {}),
                ...(shop !== undefined ? { shop } : {}),
                ...(imagePath !== undefined ? { imagePath } : {}),
              })
              .where(eq(reviews.id, again.id));
            return { review: (await repo.getReview(again.id))!, created: false };
          }
        }
        throw e;
      }
    },

    async getReview(id) {
      const rows = await selectReviews().where(eq(reviews.id, id)).limit(1);
      return toRecord(rows[0]);
    },

    async updateOwnReview(id, userId, patch) {
      const review = await repo.getReview(id);
      if (!review) return { found: false, owned: false, review: null };
      if (review.userId !== userId) return { found: true, owned: false, review: null };
      const set: {
        rating?: number;
        body?: string;
        shop?: string;
        imagePath?: string | null;
        updatedAt: Date;
      } = { updatedAt: new Date() };
      if (patch.rating !== undefined) set.rating = patch.rating;
      if (patch.body !== undefined) set.body = patch.body;
      if (patch.shop !== undefined) set.shop = patch.shop;
      if (patch.imagePath !== undefined) set.imagePath = patch.imagePath;
      await db.update(reviews).set(set).where(eq(reviews.id, id));
      return { found: true, owned: true, review: await repo.getReview(id) };
    },

    async deleteOwnReview(id, userId) {
      const review = await repo.getReview(id);
      if (!review) return { found: false, owned: false, imagePath: null };
      if (review.userId !== userId) return { found: true, owned: false, imagePath: null };
      await db
        .update(reviews)
        .set({ status: "deleted", imagePath: null, updatedAt: new Date() })
        .where(eq(reviews.id, id));
      return { found: true, owned: true, imagePath: review.imagePath };
    },

    async toggleReaction(reviewId, userId, emoji) {
      const removed = await db
        .delete(reviewReactions)
        .where(
          and(
            eq(reviewReactions.reviewId, reviewId),
            eq(reviewReactions.userId, userId),
            eq(reviewReactions.emoji, emoji),
          ),
        )
        .returning({ reviewId: reviewReactions.reviewId });
      if (removed.length > 0) return false;
      await db
        .insert(reviewReactions)
        .values({ reviewId, userId, emoji })
        .onConflictDoNothing();
      // 同時操作で既に入っていた場合も「付いている」状態として返す
      return true;
    },

    async getReactions(reviewIds, viewerUserId) {
      const out: Record<number, ReactionSummary[]> = {};
      if (reviewIds.length === 0) return out;
      const countRows = await db
        .select({
          reviewId: reviewReactions.reviewId,
          emoji: reviewReactions.emoji,
          total: count(),
        })
        .from(reviewReactions)
        .where(inArray(reviewReactions.reviewId, reviewIds))
        .groupBy(reviewReactions.reviewId, reviewReactions.emoji);
      const mine = new Set<string>();
      if (viewerUserId !== null) {
        const myRows = await db
          .select({ reviewId: reviewReactions.reviewId, emoji: reviewReactions.emoji })
          .from(reviewReactions)
          .where(
            and(
              inArray(reviewReactions.reviewId, reviewIds),
              eq(reviewReactions.userId, viewerUserId),
            ),
          );
        for (const r of myRows) mine.add(`${Number(r.reviewId)}:${r.emoji}`);
      }
      const byReview = new Map<number, Map<string, number>>();
      for (const r of countRows) {
        const reviewId = Number(r.reviewId);
        if (!byReview.has(reviewId)) byReview.set(reviewId, new Map());
        byReview.get(reviewId)!.set(r.emoji, Number(r.total));
      }
      for (const [reviewId, counts] of byReview) {
        const summaries: ReactionSummary[] = [];
        for (const emoji of REACTION_EMOJIS) {
          const total = counts.get(emoji) ?? 0;
          if (total === 0) continue;
          summaries.push({
            emoji: emoji as ReactionEmoji,
            count: total,
            reacted: mine.has(`${reviewId}:${emoji}`),
          });
        }
        if (summaries.length > 0) out[reviewId] = summaries;
      }
      return out;
    },

    async addReport(reviewId, reporterUserId) {
      const inserted = await db
        .insert(reports)
        .values({ reviewId, reporterUserId })
        .onConflictDoNothing()
        .returning({ id: reports.id });
      return { added: inserted.length > 0 };
    },

    async countReports(reviewId) {
      const rows = await db
        .select({ total: count() })
        .from(reports)
        .where(eq(reports.reviewId, reviewId));
      return Number(rows[0]?.total ?? 0);
    },

    async setStatus(reviewId, status, hiddenReason) {
      const updated = await db
        .update(reviews)
        .set({
          status,
          hiddenReason,
          updatedAt: new Date(),
          ...(status === "deleted" ? { imagePath: null } : {}),
        })
        .where(eq(reviews.id, reviewId))
        .returning({ id: reviews.id });
      return updated.length > 0;
    },

    async adminListReviews({ status, itemId, query, authorQuery, order, page, perPage }) {
      const conds = [];
      if (status) conds.push(eq(reviews.status, status));
      if (itemId !== undefined) conds.push(eq(reviews.itemId, itemId));
      if (query) conds.push(ilike(reviews.body, `%${escapeLike(query)}%`));
      if (authorQuery) {
        const like = `%${escapeLike(authorQuery)}%`;
        conds.push(
          or(
            ilike(users.username, like),
            ilike(users.displayName, like),
            ilike(users.customDisplayName, like),
            ilike(users.discordId, like),
          ),
        );
      }
      const where = conds.length > 0 ? and(...conds) : undefined;

      const rows = await db
        .select({
          id: reviews.id,
          itemId: reviews.itemId,
          shop: reviews.shop,
          userId: reviews.userId,
          authorHash: reviews.authorHash,
          rating: reviews.rating,
          body: reviews.body,
          imagePath: reviews.imagePath,
          status: reviews.status,
          hiddenReason: reviews.hiddenReason,
          createdAt: reviews.createdAt,
          updatedAt: reviews.updatedAt,
          authorUsername: users.username,
          authorDiscordId: users.discordId,
          authorDisplayName: users.displayName,
          authorCustomDisplayName: users.customDisplayName,
          authorAvatarUrl: users.avatarUrl,
          reportCount: REPORT_COUNT_SQL,
        })
        .from(reviews)
        .leftJoin(users, eq(reviews.userId, users.id))
        .where(where)
        .orderBy(
          ...(order === "reports"
            ? [sql`${REPORT_COUNT_SQL} desc`, desc(reviews.id)]
            : [desc(reviews.createdAt), desc(reviews.id)]),
        )
        .limit(perPage)
        .offset((page - 1) * perPage);
      const totalRows = await db
        .select({ total: count() })
        .from(reviews)
        .leftJoin(users, eq(reviews.userId, users.id))
        .where(where);
      return {
        items: rows.map((r) => ({
          ...toRecord(r)!,
          reportCount: Number(r.reportCount),
        })),
        total: Number(totalRows[0]?.total ?? 0),
      };
    },

    async adminStats() {
      // --- status 別件数 ---
      const statusRows = await db
        .select({ status: reviews.status, count: count() })
        .from(reviews)
        .groupBy(reviews.status);
      const counts = { total: 0, published: 0, hidden: 0, deleted: 0 };
      for (const row of statusRows) {
        const key = row.status as ReviewStatus;
        counts[key] = Number(row.count);
        counts.total += Number(row.count);
      }

      // --- 公開レビューの平均 / 星分布 ---
      const avgRows = await db
        .select({ avgRating: avg(reviews.rating) })
        .from(reviews)
        .where(eq(reviews.status, "published"));
      const avgRating =
        avgRows[0]?.avgRating === null || avgRows[0]?.avgRating === undefined
          ? null
          : Number(avgRows[0].avgRating);
      const distRows = await db
        .select({ rating: reviews.rating, count: count() })
        .from(reviews)
        .where(eq(reviews.status, "published"))
        .groupBy(reviews.rating);
      const ratingDistribution = [0, 0, 0, 0, 0];
      for (const row of distRows) {
        const r = Number(row.rating);
        if (r >= 1 && r <= 5) ratingDistribution[r - 1] = Number(row.count);
      }

      // --- 通報 ---
      const reportRows = await db.select({ total: count() }).from(reports);
      const reportTotal = Number(reportRows[0]?.total ?? 0);
      const topRows = await db
        .select({
          id: reviews.id,
          itemId: reviews.itemId,
          shop: reviews.shop,
          userId: reviews.userId,
          authorHash: reviews.authorHash,
          rating: reviews.rating,
          body: reviews.body,
          imagePath: reviews.imagePath,
          status: reviews.status,
          hiddenReason: reviews.hiddenReason,
          createdAt: reviews.createdAt,
          updatedAt: reviews.updatedAt,
          authorUsername: users.username,
          authorDiscordId: users.discordId,
          authorDisplayName: users.displayName,
          authorCustomDisplayName: users.customDisplayName,
          authorAvatarUrl: users.avatarUrl,
          reportCount: REPORT_COUNT_SQL,
        })
        .from(reviews)
        .leftJoin(users, eq(reviews.userId, users.id))
        .orderBy(sql`${REPORT_COUNT_SQL} desc`, desc(reviews.id))
        .limit(10);
      const topReported = topRows
        .map((r) => ({ ...toRecord(r)!, reportCount: Number(r.reportCount) }))
        .filter((r) => r.reportCount > 0);

      // --- 直近30日の日次投稿数 (ゼロ埋め) ---
      const trendRows = await db.execute(
        sql`SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(c.count, 0)::int AS count
            FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') AS d(day)
            LEFT JOIN (
              SELECT date_trunc('day', created_at) AS day, COUNT(*) AS count
              FROM reviews GROUP BY 1
            ) c ON c.day = d.day
            ORDER BY d.day`,
      );
      const trend = (trendRows.rows as Array<{ day: string; count: number }>).map((r) => ({
        day: String(r.day),
        count: Number(r.count),
      }));

      // --- 公開レビューの多いアイテム ---
      const itemRows = await db
        .select({ itemId: reviews.itemId, count: count() })
        .from(reviews)
        .where(eq(reviews.status, "published"))
        .groupBy(reviews.itemId)
        .orderBy(sql`count(*) desc`)
        .limit(10);
      const topItems = itemRows.map((r) => ({ itemId: Number(r.itemId), count: Number(r.count) }));

      // --- DB サイズ ---
      let dbSizeBytes: number | null = null;
      try {
        const sizeRows = await db.execute(
          sql`SELECT pg_database_size(current_database())::bigint AS size`,
        );
        const r = (sizeRows.rows as Array<{ size: string | number }>)[0];
        dbSizeBytes = r ? Number(r.size) : null;
      } catch {
        dbSizeBytes = null;
      }

      // --- テーブル別サイズ ---
      let tableSizes: Array<{ table: string; bytes: number }> = [];
      try {
        const tRows = await db.execute(
          sql`SELECT c.relname AS table, pg_total_relation_size(c.oid)::bigint AS bytes
              FROM pg_class c
              WHERE c.relname IN ('reviews', 'reports', 'review_stats', 'users', 'sessions', 'review_reactions') AND c.relkind = 'r'`,
        );
        tableSizes = (tRows.rows as Array<{ table: string; bytes: string | number }>).map((r) => ({
          table: String(r.table),
          bytes: Number(r.bytes),
        }));
      } catch {
        tableSizes = [];
      }

      return {
        counts,
        avgRating,
        ratingDistribution,
        reportTotal,
        topReported,
        trend,
        topItems,
        dbSizeBytes,
        tableSizes,
      };
    },

    async listAuthorBlocks(): Promise<AuthorBlockRecord[]> {
      const rows = await db
        .select({
          userId: authorBlocks.userId,
          reason: authorBlocks.reason,
          createdAt: authorBlocks.createdAt,
          authorUsername: users.username,
          authorDiscordId: users.discordId,
          authorDisplayName: users.displayName,
          authorCustomDisplayName: users.customDisplayName,
          authorAvatarUrl: users.avatarUrl,
          // BAN解除の参照用に、このユーザーのレビュー1件 (最古) の ID を添える。
          // 注意: sql テンプレート内の列補間はテーブル名が失われるため、相関は生テーブル名で書く
          sampleReviewId: sql<number | null>`(
            SELECT MIN(r.id) FROM reviews r WHERE r.user_id = author_blocks.user_id
          )`,
        })
        .from(authorBlocks)
        .leftJoin(users, eq(authorBlocks.userId, users.id))
        .orderBy(desc(authorBlocks.createdAt));
      return rows.map((r) => ({
        userId: r.userId === null ? null : Number(r.userId),
        author:
          r.userId === null
            ? { ...LEGACY_AUTHOR }
            : {
                displayName:
                  r.authorCustomDisplayName ??
                  r.authorDisplayName ??
                  r.authorUsername ??
                  "ユーザー",
                username: r.authorUsername,
                discordId: r.authorDiscordId,
                avatarUrl: r.authorAvatarUrl,
              },
        reason: r.reason,
        createdAt: r.createdAt,
        sampleReviewId:
          r.sampleReviewId === null || r.sampleReviewId === undefined
            ? null
            : Number(r.sampleReviewId),
      }));
    },

    async isUserBlocked(userId) {
      const rows = await db
        .select({ x: authorBlocks.id })
        .from(authorBlocks)
        .where(eq(authorBlocks.userId, userId))
        .limit(1);
      return rows.length > 0;
    },

    async blockUser(userId, reason) {
      const inserted = await db
        .insert(authorBlocks)
        .values({ userId, reason })
        .onConflictDoNothing()
        .returning({ id: authorBlocks.id });
      return inserted.length > 0;
    },

    async unblockUser(userId) {
      const deleted = await db
        .delete(authorBlocks)
        .where(eq(authorBlocks.userId, userId))
        .returning({ id: authorBlocks.id });
      return deleted.length > 0;
    },
  };
  return repo;
}

function isUniqueViolation(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    "code" in e &&
    (e as { code?: unknown }).code === "23505"
  );
}
