import {
  LEGACY_AUTHOR,
  REACTION_EMOJIS,
  effectiveDisplayName,
  type AuthorBlockRecord,
  type ReactionSummary,
  type ReviewRecord,
  type ReviewRepository,
  type ReviewSort,
  type ReviewStatus,
  type UserRecord,
} from "../../src/lib/repo.js";

/**
 * tests 用のインメモリ実装。
 * Drizzle 実装と同じセマンティクス (upsert・所有権・論理削除・通報の重複・認証) を再現する。
 */

type Row = {
  id: number;
  itemId: number;
  shop: string | null;
  userId: number | null;
  authorHash: string | null;
  rating: number;
  body: string;
  imagePath?: string | null;
  status: ReviewStatus;
  hiddenReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type MemoryDb = {
  reviews: Row[];
  reports: Array<{
    id: number;
    reviewId: number;
    reporterUserId: number | null;
    reporterHash: string | null;
    createdAt: Date;
  }>;
  blocks: Array<{ userId: number | null; authorHash: string | null; reason: string | null; createdAt: Date }>;
  users: UserRecord[];
  sessions: Array<{ tokenHash: string; userId: number; expiresAt: Date }>;
  oauthStates: Array<{
    stateHash: string;
    redirectUri: string;
    extensionState: string;
    expiresAt: Date;
  }>;
  loginCodes: Array<{ codeHash: string; userId: number; expiresAt: Date }>;
  reactions: Array<{ reviewId: number; userId: number; emoji: string; createdAt: Date }>;
};

export function createMemoryRepository(seed?: Partial<MemoryDb>): ReviewRepository {
  const db: MemoryDb = {
    reviews: [],
    reports: [],
    blocks: [],
    users: [],
    sessions: [],
    oauthStates: [],
    loginCodes: [],
    reactions: [],
    ...seed,
  };
  let nextReviewId = db.reviews.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  let nextReportId = db.reports.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  let nextUserId = db.users.reduce((m, u) => Math.max(m, u.id), 0) + 1;

  const byId = (id: number) => db.reviews.find((r) => r.id === id);
  const userById = (id: number | null) => db.users.find((u) => u.id === id);

  function clone(r: Row): ReviewRecord {
    const user = userById(r.userId);
    return {
      id: r.id,
      itemId: r.itemId,
      userId: r.userId,
      authorHash: r.authorHash,
      author: user
        ? {
            displayName: effectiveDisplayName(user),
            username: user.username,
            discordId: user.discordId,
            avatarUrl: user.avatarUrl,
          }
        : { ...LEGACY_AUTHOR },
      rating: r.rating,
      body: r.body,
      imagePath: r.imagePath ?? null,
      shop: r.shop ?? null,
      status: r.status,
      hiddenReason: r.hiddenReason,
      createdAt: new Date(r.createdAt),
      updatedAt: new Date(r.updatedAt),
    };
  }

  const sortReviews = (rows: Row[], sort: ReviewSort = "newest"): Row[] =>
    rows.sort((a, b) => {
      if (sort === "rating_desc" && b.rating !== a.rating) return b.rating - a.rating;
      if (sort === "rating_asc" && a.rating !== b.rating) return a.rating - b.rating;
      return b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id;
    });

  const reportCount = (reviewId: number) =>
    db.reports.filter((rep) => rep.reviewId === reviewId).length;

  return {
    async ping(): Promise<void> {},

    // --- 認証 ---

    async createOAuthState(input) {
      db.oauthStates.push({ ...input });
    },

    async consumeOAuthState(stateHash) {
      const i = db.oauthStates.findIndex((s) => s.stateHash === stateHash);
      if (i < 0) return null;
      const [row] = db.oauthStates.splice(i, 1);
      if (!row || row.expiresAt.getTime() <= Date.now()) return null;
      return { redirectUri: row.redirectUri, extensionState: row.extensionState };
    },

    async upsertUser(profile) {
      const existing = db.users.find((u) => u.discordId === profile.discordId);
      if (existing) {
        existing.username = profile.username;
        existing.displayName = profile.displayName;
        existing.avatarUrl = profile.avatarUrl;
        return { ...existing };
      }
      const user: UserRecord = { id: nextUserId++, ...profile, customDisplayName: null };
      db.users.push(user);
      return { ...user };
    },

    async getUser(id) {
      const user = userById(id);
      return user ? { ...user } : null;
    },

    async setCustomDisplayName(userId, customDisplayName) {
      const user = userById(userId);
      if (!user) return null;
      user.customDisplayName = customDisplayName;
      return { ...user };
    },

    async createLoginCode(input) {
      db.loginCodes.push({ ...input });
    },

    async consumeLoginCode(codeHash) {
      const i = db.loginCodes.findIndex((c) => c.codeHash === codeHash);
      if (i < 0) return null;
      const [row] = db.loginCodes.splice(i, 1);
      if (!row || row.expiresAt.getTime() <= Date.now()) return null;
      return row.userId;
    },

    async createSession(input) {
      db.sessions.push({ ...input });
    },

    async findSessionUser(tokenHash) {
      const i = db.sessions.findIndex((s) => s.tokenHash === tokenHash);
      if (i < 0) return null;
      const session = db.sessions[i]!;
      if (session.expiresAt.getTime() <= Date.now()) {
        db.sessions.splice(i, 1);
        return null;
      }
      const user = userById(session.userId);
      if (!user) return null;
      return { user: { ...user }, expiresAt: session.expiresAt };
    },

    async deleteSession(tokenHash) {
      db.sessions = db.sessions.filter((s) => s.tokenHash !== tokenHash);
    },

    async getUserStats(userId) {
      const published = db.reviews.filter(
        (r) => r.userId === userId && r.status === "published",
      );
      return {
        reviewCount: published.length,
        averageRating:
          published.length === 0
            ? null
            : Number(
                (published.reduce((s, r) => s + r.rating, 0) / published.length).toFixed(2),
              ),
      };
    },

    async listUserReviews(userId, page, perPage) {
      const mine = db.reviews
        .filter((r) => r.userId === userId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);
      return {
        items: mine.slice((page - 1) * perPage, page * perPage).map(clone),
        total: mine.length,
      };
    },

    // --- レビュー ---

    async listPublishedReviews(itemId, page, perPage, sort = "newest") {
      const published = sortReviews(
        db.reviews.filter((r) => r.itemId === itemId && r.status === "published"),
        sort,
      );
      return {
        items: published.slice((page - 1) * perPage, page * perPage).map(clone),
        total: published.length,
      };
    },

    async getSummary(itemId) {
      const published = db.reviews.filter(
        (r) => r.itemId === itemId && r.status === "published",
      );
      return {
        reviewCount: published.length,
        ratingSum: published.reduce((s, r) => s + r.rating, 0),
      };
    },

    async listSummaries(itemIds) {
      return itemIds.slice(0, 50).map((id) => {
        const published = db.reviews.filter((r) => r.itemId === id && r.status === "published");
        return {
          itemId: id,
          reviewCount: published.length,
          ratingSum: published.reduce((s, r) => s + r.rating, 0),
        };
      });
    },

    async getShopSummary(shop) {
      const published = db.reviews.filter(
        (r) => r.shop === shop && r.status === "published",
      );
      return {
        reviewCount: published.length,
        ratingSum: published.reduce((s, r) => s + r.rating, 0),
      };
    },

    async listShopReviews(shop, page, perPage, sort = "newest") {
      const published = sortReviews(
        db.reviews.filter((r) => r.shop === shop && r.status === "published"),
        sort,
      );
      return {
        items: published.slice((page - 1) * perPage, page * perPage).map(clone),
        total: published.length,
      };
    },

    async findReviewByUser(itemId, userId) {
      const row = db.reviews.find((r) => r.itemId === itemId && r.userId === userId);
      return row ? clone(row) : null;
    },

    async upsertReview(input) {
      const existing = db.reviews.find(
        (r) => r.itemId === input.itemId && r.userId === input.userId,
      );
      const now = new Date();
      if (existing) {
        // ユーザー自身の削除からの再投稿は「新規投稿」として復活 (hidden は復活させない)
        if (existing.status === "deleted") {
          existing.status = "published";
          existing.hiddenReason = null;
        }
        existing.rating = input.rating;
        existing.body = input.body;
        if (input.shop !== undefined) existing.shop = input.shop;
        if (input.imagePath !== undefined) existing.imagePath = input.imagePath;
        existing.updatedAt = now;
        return { review: clone(existing), created: false };
      }
      const row: Row = {
        id: nextReviewId++,
        itemId: input.itemId,
        shop: input.shop ?? null,
        userId: input.userId,
        authorHash: null,
        rating: input.rating,
        body: input.body,
        imagePath: input.imagePath ?? null,
        status: "published",
        hiddenReason: null,
        createdAt: now,
        updatedAt: now,
      };
      db.reviews.push(row);
      return { review: clone(row), created: true };
    },

    async getReview(id) {
      const row = byId(id);
      return row ? clone(row) : null;
    },

    async updateOwnReview(id, userId, patch) {
      const row = byId(id);
      if (!row) return { found: false, owned: false, review: null };
      if (row.userId !== userId) return { found: true, owned: false, review: null };
      if (patch.rating !== undefined) row.rating = patch.rating;
      if (patch.body !== undefined) row.body = patch.body;
      if (patch.shop !== undefined) row.shop = patch.shop;
      if (patch.imagePath !== undefined) row.imagePath = patch.imagePath;
      row.updatedAt = new Date();
      return { found: true, owned: true, review: clone(row) };
    },

    async deleteOwnReview(id, userId) {
      const row = byId(id);
      if (!row) return { found: false, owned: false, imagePath: null };
      if (row.userId !== userId) return { found: true, owned: false, imagePath: null };
      const imagePath = row.imagePath ?? null;
      row.status = "deleted";
      row.imagePath = null;
      row.updatedAt = new Date();
      return { found: true, owned: true, imagePath };
    },

    async toggleReaction(reviewId, userId, emoji) {
      const i = db.reactions.findIndex(
        (r) => r.reviewId === reviewId && r.userId === userId && r.emoji === emoji,
      );
      if (i >= 0) {
        db.reactions.splice(i, 1);
        return false;
      }
      db.reactions.push({ reviewId, userId, emoji, createdAt: new Date() });
      return true;
    },

    async getReactions(reviewIds, viewerUserId) {
      const out: Record<number, ReactionSummary[]> = {};
      for (const reviewId of reviewIds) {
        const summaries: ReactionSummary[] = [];
        for (const emoji of REACTION_EMOJIS) {
          const rows = db.reactions.filter((r) => r.reviewId === reviewId && r.emoji === emoji);
          if (rows.length === 0) continue;
          summaries.push({
            emoji,
            count: rows.length,
            reacted: viewerUserId !== null && rows.some((r) => r.userId === viewerUserId),
          });
        }
        if (summaries.length > 0) out[reviewId] = summaries;
      }
      return out;
    },

    async addReport(reviewId, reporterUserId) {
      const dup = db.reports.find(
        (r) => r.reviewId === reviewId && r.reporterUserId === reporterUserId,
      );
      if (dup) return { added: false };
      db.reports.push({
        id: nextReportId++,
        reviewId,
        reporterUserId,
        reporterHash: null,
        createdAt: new Date(),
      });
      return { added: true };
    },

    async countReports(reviewId) {
      return reportCount(reviewId);
    },

    async setStatus(reviewId, status, hiddenReason) {
      const row = byId(reviewId);
      if (!row) return false;
      row.status = status;
      row.hiddenReason = hiddenReason;
      if (status === "deleted") row.imagePath = null;
      row.updatedAt = new Date();
      return true;
    },

    async adminListReviews({ status, itemId, query, authorQuery, order, page, perPage }) {
      const filtered = db.reviews
        .filter((r) => {
          if (status !== undefined && r.status !== status) return false;
          if (itemId !== undefined && r.itemId !== itemId) return false;
          if (
            query !== undefined &&
            query !== "" &&
            !r.body.toLowerCase().includes(query.toLowerCase())
          )
            return false;
          if (authorQuery !== undefined && authorQuery !== "") {
            const user = userById(r.userId);
            if (!user) return false;
            const q = authorQuery.toLowerCase();
            const hit = [user.username, user.displayName, user.customDisplayName ?? "", user.discordId].some(
              (v) => v.toLowerCase().includes(q),
            );
            if (!hit) return false;
          }
          return true;
        })
        .sort((a, b) => {
          if (order === "reports") {
            return reportCount(b.id) - reportCount(a.id) || b.id - a.id;
          }
          return b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id;
        });
      return {
        items: filtered
          .slice((page - 1) * perPage, page * perPage)
          .map((r) => ({ ...clone(r), reportCount: reportCount(r.id) })),
        total: filtered.length,
      };
    },

    async adminStats() {
      const counts = { total: db.reviews.length, published: 0, hidden: 0, deleted: 0 };
      for (const r of db.reviews) counts[r.status] += 1;

      const published = db.reviews.filter((r) => r.status === "published");
      const ratingDistribution = [0, 0, 0, 0, 0];
      let ratingSum = 0;
      for (const r of published) {
        ratingDistribution[r.rating - 1] += 1;
        ratingSum += r.rating;
      }
      const avgRating = published.length > 0 ? ratingSum / published.length : null;

      const topReported = db.reviews
        .map((r) => ({ ...clone(r), reportCount: reportCount(r.id) }))
        .filter((r) => r.reportCount > 0)
        .sort((a, b) => b.reportCount - a.reportCount || b.id - a.id)
        .slice(0, 10);

      // 直近30日の日次投稿数 (UTC 日付でゼロ埋め)
      const trend: Array<{ day: string; count: number }> = [];
      const dayKey = (d: Date): string => d.toISOString().slice(0, 10);
      const today = new Date();
      for (let i = 29; i >= 0; i--) {
        const day = new Date(today);
        day.setUTCDate(day.getUTCDate() - i);
        const key = dayKey(day);
        trend.push({ day: key, count: db.reviews.filter((r) => dayKey(r.createdAt) === key).length });
      }

      const byItem = new Map<number, number>();
      for (const r of published) byItem.set(r.itemId, (byItem.get(r.itemId) ?? 0) + 1);
      const topItems = [...byItem.entries()]
        .map(([itemId, count]) => ({ itemId, count }))
        .sort((a, b) => b.count - a.count || b.itemId - a.itemId)
        .slice(0, 10);

      return {
        counts,
        avgRating,
        ratingDistribution,
        reportTotal: db.reports.length,
        topReported,
        trend,
        topItems,
        dbSizeBytes: null,
        tableSizes: [],
      };
    },

    async listAuthorBlocks(): Promise<AuthorBlockRecord[]> {
      return db.blocks
        .slice()
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((b) => {
          const user = userById(b.userId);
          const sample = db.reviews
            .filter((r) => r.userId !== null && r.userId === b.userId)
            .sort((a, b2) => a.id - b2.id)[0];
          return {
            userId: b.userId,
            author: user
              ? {
                  displayName: effectiveDisplayName(user),
                  username: user.username,
                  discordId: user.discordId,
                  avatarUrl: user.avatarUrl,
                }
              : { ...LEGACY_AUTHOR },
            reason: b.reason,
            createdAt: new Date(b.createdAt),
            sampleReviewId: sample ? sample.id : null,
          };
        });
    },

    async isUserBlocked(userId) {
      return db.blocks.some((b) => b.userId === userId);
    },

    async blockUser(userId, reason) {
      const existing = db.blocks.find((b) => b.userId === userId);
      if (existing) return false;
      db.blocks.push({ userId, authorHash: null, reason, createdAt: new Date() });
      return true;
    },

    async unblockUser(userId) {
      const before = db.blocks.length;
      db.blocks = db.blocks.filter((b) => b.userId !== userId);
      return db.blocks.length < before;
    },
  };
}
