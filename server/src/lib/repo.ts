/**
 * レビュー・ユーザー永続化のインターフェース。
 * ルート層はこの型にのみ依存し、テストではインメモリ実装(DBなし)で差し替える。
 */

export type ReviewStatus = "published" | "hidden" | "deleted";

/** Discord ログインしたユーザー */
export type UserRecord = {
  id: number;
  discordId: string;
  username: string;
  /** Discord 側の表示名。ログインのたびに同期する */
  displayName: string;
  /** 本人が設定した表示名。未設定なら null で、Discord 表示名を使う */
  customDisplayName: string | null;
  avatarUrl: string | null;
};

/** 画面に出す表示名。カスタム表示名があればそちらを優先する */
export function effectiveDisplayName(user: Pick<UserRecord, "displayName" | "customDisplayName">): string {
  return user.customDisplayName ?? user.displayName;
}

/**
 * 作者情報の内部表現。displayName は実効表示名。
 * username / discordId は管理APIでのみ出し、公開APIでは落とす。
 * 旧匿名レビューは displayName のみで他は null。
 */
export type AuthorInfo = {
  displayName: string;
  username: string | null;
  discordId: string | null;
  avatarUrl: string | null;
};

export const LEGACY_AUTHOR: AuthorInfo = {
  displayName: "匿名ユーザー（旧）",
  username: null,
  discordId: null,
  avatarUrl: null,
};

/** リアクションに使える絵文字。レスポンスもこの順で返す */
export const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🎉"] as const;
export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

export type ReactionSummary = {
  emoji: ReactionEmoji;
  count: number;
  /** 閲覧中のユーザーが付けているか。未ログイン・無効トークンでは false */
  reacted: boolean;
};

/** レビュー一覧の並び順。同評価内は新しい順 */
export type ReviewSort = "newest" | "rating_desc" | "rating_asc";

/** 添付画像1枚。path は相対パス (ファイル名) で、APIには出さない */
export type ReviewImageRecord = {
  id: number;
  path: string;
  sortOrder: number;
};

export type ReviewRecord = {
  id: number;
  itemId: number;
  /** 投稿ユーザー (旧匿名レビューは null) */
  userId: number | null;
  /** 旧匿名レビューの匿名IDハッシュ (新規投稿では null)。APIには出さない */
  authorHash: string | null;
  author: AuthorInfo;
  rating: number;
  body: string;
  /** 添付画像 (sort_order 順、最大3枚)。APIには images / imageUrls として出す */
  images: ReviewImageRecord[];
  /** 投稿元URLから採取したショップのサブドメイン (未記録なら null / undefined) */
  shop?: string | null;
  status: ReviewStatus;
  hiddenReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type Summary = { reviewCount: number; ratingSum: number };

export type OwnLookup = {
  found: boolean;
  owned: boolean;
  review: ReviewRecord | null;
  /** 編集で外れた画像の相対パス (ファイル削除用)。画像変更が無ければ空 */
  removedImagePaths: string[];
};

/** 投稿禁止 (BAN) の記録。管理ダッシュボードの一覧と解除に使う */
export type AuthorBlockRecord = {
  userId: number | null;
  author: AuthorInfo;
  reason: string | null;
  createdAt: Date;
  /** BAN解除の参照用に、このユーザーのレビュー1件のID (レビューがない場合は null) */
  sampleReviewId: number | null;
};

export type DiscordProfileInput = {
  discordId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
};

export type ReviewRepository = {
  /** DB到達確認 (healthz) */
  ping(): Promise<void>;

  // --- 認証 (Discord OAuth) ---

  /** OAuth state を保存する (state 自体はハッシュのみ) */
  createOAuthState(input: {
    stateHash: string;
    redirectUri: string;
    extensionState: string;
    expiresAt: Date;
  }): Promise<void>;

  /** OAuth state を一回限りで消費する。期限切れ・不存在は null */
  consumeOAuthState(
    stateHash: string,
  ): Promise<{ redirectUri: string; extensionState: string } | null>;

  /** Discord プロフィールでユーザーを作成/更新し、最終ログインを更新する */
  upsertUser(profile: DiscordProfileInput): Promise<UserRecord>;

  getUser(id: number): Promise<UserRecord | null>;

  /** カスタム表示名を設定・解除する (null で解除)。ユーザーが無ければ null */
  setCustomDisplayName(userId: number, customDisplayName: string | null): Promise<UserRecord | null>;

  /** 一回限りログインコードを保存する (コード自体はハッシュのみ) */
  createLoginCode(input: { codeHash: string; userId: number; expiresAt: Date }): Promise<void>;

  /** ログインコードを一回限りで消費し、ユーザーIDを返す。期限切れ・不存在は null */
  consumeLoginCode(codeHash: string): Promise<number | null>;

  /** セッションを保存する (トークン自体はハッシュのみ) */
  createSession(input: { tokenHash: string; userId: number; expiresAt: Date }): Promise<void>;

  /** セッションからユーザーを引く。期限切れ・不存在は null */
  findSessionUser(tokenHash: string): Promise<{ user: UserRecord; expiresAt: Date } | null>;

  /** セッションを失効させる (存在しなくても成功扱い) */
  deleteSession(tokenHash: string): Promise<void>;

  /** プロフィール用の自分の集計 (公開レビューのみ) */
  getUserStats(userId: number): Promise<{ reviewCount: number; averageRating: number | null }>;

  /** 自分のレビュー一覧 (全ステータス、新しい順) */
  listUserReviews(
    userId: number,
    page: number,
    perPage: number,
  ): Promise<{ items: ReviewRecord[]; total: number }>;

  // --- レビュー ---

  /**
   * 公開中レビューの一覧。sort 未指定は新しい順。
   * excludeUserId を渡すと、そのユーザーのレビューを items と total の両方から除く
   * (自分のレビューを myReview として別枠で返すため。旧匿名レビューは除かれない)。
   */
  listPublishedReviews(
    itemId: number,
    page: number,
    perPage: number,
    sort?: ReviewSort,
    excludeUserId?: number | null,
  ): Promise<{ items: ReviewRecord[]; total: number }>;

  /** 公開中レビューの集計 (集計テーブルから O(1) で読む) */
  getSummary(itemId: number): Promise<Summary>;

  /** 一覧ページ用の一括集計 (存在しない itemId は含まれない) */
  listSummaries(itemIds: number[]): Promise<Array<Summary & { itemId: number }>>;

  /** ショップ集計: そのショップのサブドメインが付いた公開レビューのみ */
  getShopSummary(shop: string): Promise<Summary>;

  /** ショップ集計: 公開レビュー一覧。sort 未指定は新しい順 */
  listShopReviews(
    shop: string,
    page: number,
    perPage: number,
    sort?: ReviewSort,
  ): Promise<{ items: ReviewRecord[]; total: number }>;

  /** 自分のレビュー (同一ユーザー)。公開/非公開どちらも対象 */
  findReviewByUser(itemId: number, userId: number): Promise<ReviewRecord | null>;

  /**
   * 投稿。同一 (item_id, user_id) があれば更新 (再投稿は更新扱い)。
   * hidden は復活させない。deleted からの再投稿は公開に戻す。
   */
  upsertReview(input: {
    itemId: number;
    userId: number;
    rating: number;
    body: string;
    /** 投稿元のショップサブドメイン (指定時のみ更新)。ショップ集計に使用 */
    shop?: string | undefined;
    /**
     * 画像の相対パス一覧 (保存済みファイル、最大3枚)。
     * 未指定は既存画像を維持し、指定時は既存を全て差し替える (空配列は全削除)。
     * 差し替えで外れた旧画像は removedImagePaths で返し、呼び出し側がファイルを消す。
     */
    imagePaths?: string[] | undefined;
  }): Promise<{ review: ReviewRecord; created: boolean; removedImagePaths: string[] }>;

  getReview(id: number): Promise<ReviewRecord | null>;

  /** 画像1枚を引く。配信可否の判定用に、付いているレビューの status も返す */
  getReviewImage(
    imageId: number,
  ): Promise<{ id: number; reviewId: number; path: string; reviewStatus: ReviewStatus } | null>;

  updateOwnReview(
    id: number,
    userId: number,
    patch: {
      rating?: number | undefined;
      body?: string | undefined;
      shop?: string | undefined;
      /**
       * 画像の編集。未指定は既存を全て維持する。
       * 指定時は keepImageIds の既存画像だけを残し (並びは既存の sort_order 順)、
       * newImagePaths を後ろに追加する。外れた画像は removedImagePaths で返す。
       */
      images?:
        | { keepImageIds: number[]; newImagePaths: string[] }
        | undefined;
    },
  ): Promise<OwnLookup>;

  /**
   * 自分のレビューを論理削除し、添付画像の行も消す。
   * 戻り値の imagePaths は削除前に付いていた画像 (ファイル削除用)。
   */
  deleteOwnReview(
    id: number,
    userId: number,
  ): Promise<{ found: boolean; owned: boolean; imagePaths: string[] }>;

  /** リアクションを付け外しする。付けた直後なら true、外した直後なら false */
  toggleReaction(reviewId: number, userId: number, emoji: ReactionEmoji): Promise<boolean>;

  /**
   * 複数レビューのリアクション集計。count が 0 の絵文字は含めず、
   * REACTION_EMOJIS の順で返す。リアクションが無いレビューはキー自体が無い。
   */
  getReactions(
    reviewIds: number[],
    viewerUserId: number | null,
  ): Promise<Record<number, ReactionSummary[]>>;

  /** 通報登録。同一 (review_id, reporter_user_id) の重複は追加しない */
  addReport(reviewId: number, reporterUserId: number): Promise<{ added: boolean }>;

  /** 対象レビューに付いた通報の総数 */
  countReports(reviewId: number): Promise<number>;

  /**
   * 管理者操作 / 自動非表示: status の変更 (物理削除はしない)。
   * deleted にすると添付画像の行も消し、その相対パスを removedImagePaths で返す
   * (ファイルは呼び出し側で消す)。hidden では画像を残す (配信だけ止める)。
   */
  setStatus(
    reviewId: number,
    status: ReviewStatus,
    hiddenReason: string | null,
  ): Promise<{ ok: boolean; removedImagePaths: string[] }>;

  /** 管理用一覧 (status / itemId / 本文検索 / 作者検索 / 並び順で絞り込み, 通報数付き) */
  adminListReviews(filter: AdminListFilter): Promise<{ items: Array<ReviewRecord & { reportCount: number }>; total: number }>;

  /**
   * 管理ダッシュボード用の集計。ディスク/バックアップ等のホスト情報は
   * ルート層で付与するためここには含めない。
   */
  adminStats(): Promise<AdminStatsData>;

  /** 投稿禁止リスト (作成日時の新しい順) */
  listAuthorBlocks(): Promise<AuthorBlockRecord[]>;

  isUserBlocked(userId: number): Promise<boolean>;

  /** 登録済みでも上書きしない。戻り値は「今回新規に登録したか」 */
  blockUser(userId: number, reason: string | null): Promise<boolean>;

  unblockUser(userId: number): Promise<boolean>;
};

export type AdminListFilter = {
  status?: ReviewStatus | undefined;
  itemId?: number | undefined;
  /** 本文の部分一致検索 (LIKE) */
  query?: string | undefined;
  /** 作者検索: Discord username / 表示名 / Discord ID の部分一致 */
  authorQuery?: string | undefined;
  /** 並び順。未指定は作成日時の新しい順 */
  order?: "created" | "reports" | undefined;
  page: number;
  perPage: number;
};

export type AdminStatsData = {
  counts: { total: number; published: number; hidden: number; deleted: number };
  /** 公開レビューのみ対象 */
  avgRating: number | null;
  /** rating 1..5 の分布 (公開レビューのみ)。index 0 = rating 1 */
  ratingDistribution: number[];
  /** 通報の総数 */
  reportTotal: number;
  /** 通報数の多いレビュー (上位 limit) */
  topReported: Array<ReviewRecord & { reportCount: number }>;
  /** 直近 days 日の日次投稿数 (未来・当日を含むゼロ埋め) */
  trend: Array<{ day: string; count: number }>;
  /** 公開レビューの多いアイテム TOP */
  topItems: Array<{ itemId: number; count: number }>;
  /** DB のサイズ */
  dbSizeBytes: number | null;
  /** テーブル別サイズ (未作成テーブルは含まれない) */
  tableSizes: Array<{ table: string; bytes: number }>;
};

export type BackupFile = { file: string; bytes: number; modifiedAt: string };

export type AdminStats = AdminStatsData & {
  /** ディスク使用状況 (取得できない環境では null) */
  disk: { totalBytes: number; freeBytes: number } | null;
  /** バックアップディレクトリの一覧 */
  backups: BackupFile[];
};
