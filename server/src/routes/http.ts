import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { promises as fsp } from "node:fs";
import { z, ZodError } from "zod";
import type { Config } from "../config.js";
import {
  REACTION_EMOJIS,
  effectiveDisplayName,
  type ReactionEmoji,
  type ReactionSummary,
  type ReviewRecord,
  type ReviewRepository,
  type ReviewSort,
  type ReviewStatus,
  type UserRecord,
} from "../lib/repo.js";
import type { RateLimiter } from "../lib/rate-limit.js";
import type { Logger } from "../lib/logger.js";
import { AppError, Errors, errorBody } from "../lib/errors.js";
import {
  adminStatusSchema,
  createBodySchema,
  createPerPageSchema,
  itemIdSchema,
  pageSchema,
  ratingSchema,
  sanitizeBody,
  shopSchema,
} from "../lib/validation.js";
import {
  IMAGE_CONTENT_TYPE,
  MAX_IMAGE_BYTES,
  MAX_REVIEW_IMAGES,
  deleteImage,
  detectImageType,
  resolveImagePath,
  saveImage,
  type ImageType,
} from "../lib/images.js";
import { randomToken, sha256Hex } from "../lib/hash.js";
import { extractClientIp } from "../lib/ip.js";
import { assertBodyAllowed, createRepostGuard, type RepostGuard } from "../lib/moderation.js";
import {
  DISCORD_AUTHORIZE_URL,
  DiscordAuthError,
  createDiscordClient,
  type DiscordClient,
} from "../lib/discord.js";

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const FIVE_MIN_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
/** 画像付き投稿の上限。画像3枚分 (各5MB) に multipart の付随分を足した値 */
const MAX_UPLOAD_BYTES = MAX_REVIEW_IMAGES * MAX_IMAGE_BYTES + 128 * 1024;
const OAUTH_STATE_TTL_MS = 10 * MINUTE_MS;
const LOGIN_CODE_TTL_MS = 5 * MINUTE_MS;
const SESSION_TTL_MS = 30 * 24 * HOUR_MS;

/** BAN ユーザー向けのエラー文言 (拡張機能のフォームにそのまま表示される) */
const BANNED_MESSAGE = "このアカウントは管理者により投稿が禁止されています";

export type AppDeps = {
  config: Config;
  repo: ReviewRepository;
  limiter: RateLimiter;
  logger: Logger;
  /** 同一本文連投の判定 (省略時は実時間のインメモリ実装)。テストで時計を差し替える */
  repostGuard?: RepostGuard;
  /** Discord 通信 (省略時は実API)。テストで差し替える */
  discordClient?: DiscordClient;
};

/**
 * 公開APIのレビュー形。作者は表示名とアバターだけを出し、
 * Discord の username / ID は出さない (管理APIでのみ出す)。
 */
type PublicReview = {
  id: number;
  author: { displayName: string; avatarUrl: string | null };
  rating: number;
  body: string;
  /** 添付画像 (表示順)。編集時の keepImageIds にはここの id を使う */
  images: Array<{ id: number; url: string }>;
  /** images の url だけの一覧 (表示用) */
  imageUrls: string[];
  reactions: ReactionSummary[];
  createdAt: string;
  updatedAt: string;
};

function imagesOf(r: ReviewRecord): Array<{ id: number; url: string }> {
  return r.images.map((image) => ({ id: image.id, url: `/v1/images/${image.id}` }));
}

function toPublic(r: ReviewRecord, reactions: ReactionSummary[] = []): PublicReview {
  const images = imagesOf(r);
  return {
    id: r.id,
    author: { displayName: r.author.displayName, avatarUrl: r.author.avatarUrl },
    rating: r.rating,
    body: r.body,
    images,
    imageUrls: images.map((image) => image.url),
    reactions,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** 本人向けのユーザー形。displayName は実効表示名で、Discord の ID / username は出さない */
function toUserJson(u: UserRecord) {
  return {
    id: u.id,
    displayName: effectiveDisplayName(u),
    avatarUrl: u.avatarUrl,
    customDisplayName: u.customDisplayName,
  };
}

function toAdminReview(
  r: ReviewRecord & { reportCount: number },
  reactions: ReactionSummary[] = [],
) {
  return {
    id: r.id,
    itemId: r.itemId,
    userId: r.userId,
    // 管理画面では username / Discord ID まで見せてよい
    author: r.author,
    rating: r.rating,
    body: r.body,
    images: imagesOf(r),
    imageUrls: imagesOf(r).map((image) => image.url),
    reactions,
    status: r.status,
    hiddenReason: r.hiddenReason,
    shop: r.shop ?? null,
    reportCount: r.reportCount,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

function toZodErrorMessage(e: ZodError): string {
  const first = e.issues[0];
  const path = first && first.path.length > 0 ? `${first.path.join(".")}: ` : "";
  return `${path}${first?.message ?? "invalid input"}`;
}

async function readJson(c: { req: { json(): Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw Errors.validation("request body must be valid JSON");
  }
}

function parseWith<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) throw Errors.validation(toZodErrorMessage(result.error));
  return result.data as z.output<S>;
}

/** FNV-1a。ETag 用の簡易ハッシュ (内容が同一なら同一値) */
function contentHash(payload: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** 管理トークン比較 (定数時間) */
function safeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

type Req = {
  req: {
    param(name: string): string;
    query(name: string): string | undefined;
    header(name: string): string | undefined;
    json(): Promise<unknown>;
  };
  env?: { incoming?: { socket?: { remoteAddress?: string } } };
};

/**
 * 拡張のリダイレクト先検証。
 * https かつ *.chromiumapp.org のみ許可し、資格情報・ポート付きは拒否する
 * (オープンリダイレクトでログインコードを盗まれないため)。
 */
export function isAllowedExtensionRedirect(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.username !== "" || u.password !== "") return false;
  if (u.port !== "") return false;
  return u.hostname.endsWith(".chromiumapp.org");
}

export function createApp(deps: AppDeps): Hono {
  const { config, repo, limiter, logger } = deps;

  const bodySchema = createBodySchema(config);
  const perPageSchema = createPerPageSchema(config);
  // 同一本文連投の判定 (メモリ内。プロセス再起動でリセット)
  const repostGuard = deps.repostGuard ?? createRepostGuard();
  const discordClient = deps.discordClient ?? createDiscordClient(config.discord);
  const discordConfigured =
    config.discord.clientId.length > 0 && config.discord.clientSecret.length > 0;

  const app = new Hono();

  // --- 共通ミドルウェア ---

  if (config.corsOrigins.length > 0) {
    app.use("/v1/*", cors({ origin: config.corsOrigins }));
  }

  // 通常は64KB上限。画像付きの投稿・編集 (multipart) だけ上限を広げる
  app.use("*", async (c, next) => {
    const contentType = c.req.header("content-type") ?? "";
    const isUpload =
      contentType.includes("multipart/form-data") &&
      ((c.req.method === "POST" && /^\/v1\/items\/\d+\/reviews$/.test(c.req.path)) ||
        (c.req.method === "PATCH" && /^\/v1\/reviews\/\d+$/.test(c.req.path)));
    const limit = bodyLimit({
      maxSize: isUpload ? MAX_UPLOAD_BYTES : MAX_BODY_BYTES,
      onError: () =>
        new Response(
          JSON.stringify(
            isUpload
              ? errorBody("PAYLOAD_TOO_LARGE", "each image must be at most 5MB")
              : errorBody("VALIDATION_ERROR", "request body too large"),
          ),
          {
            status: isUpload ? 413 : 400,
            headers: { "content-type": "application/json" },
          },
        ),
    });
    return limit(c, next);
  });

  // 構造化リクエストログ。IPや本文は出力しない。
  app.use("*", async (c, next) => {
    const start = Date.now();
    await next();
    logger.info(
      {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Date.now() - start,
      },
      "request",
    );
  });

  app.onError((err, c) => {
    if (err instanceof AppError) {
      const headers: Record<string, string> = {};
      if (err.code === "RATE_LIMITED" && typeof err.extra?.retryAfterSeconds === "number") {
        headers["Retry-After"] = String(Math.ceil(err.extra.retryAfterSeconds));
      }
      const status = err.status as 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 503;
      return c.json(errorBody(err.code, err.message, err.extra), status, headers);
    }
    if (err instanceof ZodError) {
      return c.json(errorBody("VALIDATION_ERROR", toZodErrorMessage(err)), 400);
    }
    logger.error({ err }, "unhandled error");
    return c.json(errorBody("INTERNAL_ERROR", "internal server error"), 500);
  });

  app.notFound((c) => c.json(errorBody("NOT_FOUND", "route not found"), 404));

  // --- helpers ---

  const asReq = (c: unknown): Req => c as Req;

  function clientIp(c: unknown): string | null {
    const r = asReq(c);
    const headers = new Headers();
    const cfIp = r.req.header("cf-connecting-ip");
    if (cfIp) headers.set("cf-connecting-ip", cfIp);
    const { ip } = extractClientIp({
      remoteAddress: r.env?.incoming?.socket?.remoteAddress ?? null,
      headers,
      trustedProxyCidrs: config.trustedProxyCidrs,
    });
    return ip;
  }

  function ipBucketKey(prefix: string, c: unknown): string {
    return `${prefix}:ip:${clientIp(c) ?? "unknown"}`;
  }

  function limitOrThrow(bucketKey: string, limit: number, windowMs: number): void {
    const r = limiter.hit(bucketKey, limit, windowMs);
    if (!r.allowed) throw Errors.rateLimited(r.retryAfterSeconds);
  }

  async function numericParam(c: unknown, name: "itemId" | "id"): Promise<number> {
    return parseWith(itemIdSchema, asReq(c).req.param(name));
  }

  function pageParams(c: unknown): { page: number; perPage: number } {
    return {
      page: parseWith(pageSchema, asReq(c).req.query("page") ?? "1"),
      perPage: parseWith(
        perPageSchema,
        asReq(c).req.query("perPage") ?? String(config.perPageDefault),
      ),
    };
  }

  /** Bearer セッショントークンからログインユーザーを引く。未認証は 401 */
  async function requireUser(c: unknown): Promise<{ user: UserRecord; tokenHash: string }> {
    const auth = asReq(c).req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
    if (!token) throw Errors.unauthorized("login required");
    const tokenHash = sha256Hex(token);
    const session = await repo.findSessionUser(tokenHash);
    if (!session) throw Errors.unauthorized("login required");
    return { user: session.user, tokenHash };
  }

  async function assertNotBanned(userId: number): Promise<void> {
    if (await repo.isUserBlocked(userId)) throw Errors.forbidden(BANNED_MESSAGE);
  }

  /**
   * 公開GET用の任意認証。有効なセッションならユーザーを返し、
   * 未認証・無効トークンでもエラーにせず null を返す (reacted 判定用)。
   */
  async function optionalUser(c: unknown): Promise<UserRecord | null> {
    const auth = asReq(c).req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
    if (!token) return null;
    const session = await repo.findSessionUser(sha256Hex(token));
    return session?.user ?? null;
  }

  /** 一覧の並び順。不正値は他のクエリ検証と同じく 400 */
  function sortParam(c: unknown): ReviewSort {
    const raw = asReq(c).req.query("sort");
    if (raw === undefined) return "newest";
    return parseWith(z.enum(["newest", "rating_desc", "rating_asc"]), raw);
  }

  /** レビュー群にリアクション集計を付けて公開形にする */
  async function toPublicList(
    items: ReviewRecord[],
    viewerUserId: number | null,
  ): Promise<PublicReview[]> {
    const reactions = await repo.getReactions(
      items.map((r) => r.id),
      viewerUserId,
    );
    return items.map((r) => toPublic(r, reactions[r.id] ?? []));
  }

  async function toPublicOne(
    review: ReviewRecord,
    viewerUserId: number | null,
  ): Promise<PublicReview> {
    const [item] = await toPublicList([review], viewerUserId);
    return item!;
  }

  /** 管理用の一覧形 (リアクション付き) */
  async function toAdminList(items: Array<ReviewRecord & { reportCount: number }>) {
    const reactions = await repo.getReactions(
      items.map((r) => r.id),
      null,
    );
    return items.map((r) => toAdminReview(r, reactions[r.id] ?? []));
  }

  type UploadedImage = { bytes: Uint8Array; type: ImageType };
  type ReviewInput = {
    rating?: number | undefined;
    body?: string | undefined;
    shop?: string | undefined;
    /** 新規に送られた画像 (multipart の image フィールド、最大3枚) */
    images: UploadedImage[];
    /**
     * 編集時に保持する既存画像ID (multipart の keepImageIds)。
     * undefined はフィールド自体が無く既存を全て保持、空配列は全削除。
     */
    keepImageIds: number[] | undefined;
  };

  async function readUploadedImage(value: unknown): Promise<UploadedImage | null> {
    if (value === undefined || value === null || value === "") return null;
    const file = value as { size?: unknown; name?: unknown; arrayBuffer?: unknown };
    if (typeof file.size !== "number" || typeof file.arrayBuffer !== "function") {
      throw Errors.validation("image must be a file");
    }
    // ファイル未選択のフォームは空ファイルで来るので、無しとして扱う
    if (file.size === 0 && (file.name === "" || file.name === undefined)) return null;
    if (file.size > MAX_IMAGE_BYTES) {
      throw Errors.payloadTooLarge("each image must be at most 5MB");
    }
    const bytes = new Uint8Array(
      await (file.arrayBuffer as () => Promise<ArrayBuffer>)(),
    );
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw Errors.payloadTooLarge("each image must be at most 5MB");
    }
    const type = detectImageType(bytes);
    if (!type) throw Errors.validation("image must be png, jpeg or webp");
    return { bytes, type };
  }

  /** image フィールド (単体でも複数でも来る) を検証済み画像の一覧にする */
  async function readUploadedImages(value: unknown): Promise<UploadedImage[]> {
    const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
    // 空ファイル (未選択) は枚数に数えない
    const files = values.filter((v) => {
      if (v === undefined || v === null || v === "") return false;
      const file = v as { size?: unknown; name?: unknown };
      return !(file.size === 0 && (file.name === "" || file.name === undefined));
    });
    if (files.length > MAX_REVIEW_IMAGES) {
      throw Errors.validation(`images must be at most ${MAX_REVIEW_IMAGES}`);
    }
    const images: UploadedImage[] = [];
    for (const file of files) {
      const image = await readUploadedImage(file);
      if (image) images.push(image);
    }
    return images;
  }

  /** keepImageIds (カンマ区切り文字列) を画像IDの一覧にする。フィールドが無ければ undefined */
  function parseKeepImageIds(value: unknown): number[] | undefined {
    if (value === undefined) return undefined;
    // 同名フィールドが複数来た場合はカンマでつないで同じ扱いにする
    const raw = Array.isArray(value) ? value.join(",") : value;
    if (typeof raw !== "string") {
      throw Errors.validation("keepImageIds must be a comma-separated string");
    }
    if (raw.trim() === "") return [];
    const ids: number[] = [];
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!/^\d+$/.test(trimmed)) {
        throw Errors.validation("keepImageIds must be a comma-separated string of image ids");
      }
      const id = Number(trimmed);
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw Errors.validation("keepImageIds must be a comma-separated string of image ids");
      }
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  /**
   * 投稿・編集の入力を読む。JSON と multipart/form-data の両方を受け付ける。
   * multipart では rating / body / shop / keepImageIds が文字列、image がファイル (複数可)。
   * JSON では画像を変更できない (image / keepImageIds は無視する)。
   */
  async function parseReviewInput(
    c: unknown,
    mode: "post" | "patch",
  ): Promise<ReviewInput> {
    const contentType = asReq(c).req.header("content-type") ?? "";
    const raw: Record<string, unknown> = {};
    let images: UploadedImage[] = [];
    let keepImageIds: number[] | undefined;

    if (contentType.includes("multipart/form-data")) {
      let form: Record<string, unknown>;
      try {
        // all: true で同名フィールド (image の複数送信) を配列で受け取る
        form = await (
          c as {
            req: { parseBody(options: { all: boolean }): Promise<Record<string, unknown>> };
          }
        ).req.parseBody({ all: true });
      } catch {
        throw Errors.validation("request body must be valid multipart/form-data");
      }
      if (typeof form.rating === "string" && form.rating.trim() !== "") {
        raw.rating = Number(form.rating);
      } else if (form.rating !== undefined && form.rating !== "") {
        raw.rating = form.rating;
      }
      if (form.body !== undefined) raw.body = form.body;
      if (typeof form.shop === "string" && form.shop.trim() !== "") raw.shop = form.shop;
      else if (form.shop !== undefined && form.shop !== "") raw.shop = form.shop;
      images = await readUploadedImages(form.image);
      // keepImageIds は編集でのみ意味を持つ (投稿では無視する)
      if (mode === "patch") keepImageIds = parseKeepImageIds(form.keepImageIds);
    } else {
      const json = await readJson(c as { req: { json(): Promise<unknown> } });
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        throw Errors.validation("request body must be an object");
      }
      const obj = json as Record<string, unknown>;
      if (obj.rating !== undefined) raw.rating = obj.rating;
      if (obj.body !== undefined) raw.body = obj.body;
      if (obj.shop !== undefined) raw.shop = obj.shop;
    }

    if (mode === "post") {
      const input = parseWith(
        z.object({
          rating: ratingSchema,
          body: bodySchema,
          shop: shopSchema.optional(),
        }),
        raw,
      );
      return { ...input, images, keepImageIds };
    }
    const input = parseWith(
      z
        .object({
          rating: ratingSchema.optional(),
          body: bodySchema.optional(),
          shop: shopSchema.optional(),
        })
        .refine(
          (v) =>
            v.rating !== undefined ||
            v.body !== undefined ||
            v.shop !== undefined ||
            images.length > 0 ||
            keepImageIds !== undefined,
          {
            message:
              "at least one of rating, body, shop, image or keepImageIds is required",
          },
        ),
      raw,
    );
    return { ...input, images, keepImageIds };
  }

  /** 画像ファイルをまとめて消す。1件失敗しても残りは消し、最初のエラーを投げる */
  async function deleteImages(paths: string[]): Promise<void> {
    let firstError: unknown;
    for (const path of paths) {
      try {
        await deleteImage(config.imageDir, path);
      } catch (e) {
        firstError ??= e;
      }
    }
    if (firstError) throw firstError;
  }

  /** 検証済み画像を保存し、相対パスの一覧を返す。途中失敗時は保存済み分を消す */
  async function saveImages(images: UploadedImage[]): Promise<string[]> {
    const paths: string[] = [];
    try {
      for (const image of images) {
        paths.push(await saveImage(config.imageDir, image.bytes, image.type));
      }
    } catch (e) {
      await deleteImages(paths).catch(() => undefined);
      throw e;
    }
    return paths;
  }

  /**
   * 公開 GET 用: ETag + Cache-Control と If-None-Match → 304。
   * Authorization 付きの一覧は reacted が個人ごとに変わるため、共有キャッシュに載せない。
   */
  function setCacheHeaders(c: unknown, payloadJson: string, personalized = false): boolean {
    const req = asReq(c).req;
    if (personalized) {
      const res = c as { header(name: string, value: string): void };
      res.header("Cache-Control", "private, no-store");
      res.header("Vary", "Authorization");
      return false;
    }
    const etag = `"${contentHash(payloadJson)}"`;
    const res = c as { header(name: string, value: string): void };
    res.header("Cache-Control", `public, max-age=${config.cacheMaxAgeSeconds}`);
    res.header("ETag", etag);
    const inm = req.header("if-none-match");
    if (inm !== undefined && inm.split(",").map((s) => s.trim()).includes(etag)) {
      return true; // caller returns 304
    }
    return false;
  }

  // --- routes ---

  app.get("/healthz", async (c) => {
    try {
      await repo.ping();
      return c.json({ status: "ok", db: "ok" });
    } catch (e) {
      logger.error({ err: e }, "healthz db check failed");
      return c.json(errorBody("INTERNAL_ERROR", "db unavailable"), 503);
    }
  });

  // 紹介LP (公開・静的・外部リソース無し)。レビュー閲覧自体は拡張からのみ
  app.get("/", (c) => c.html(LANDING_HTML));

  // プライバシーポリシー (公開・静的・外部リソース無し)
  app.get("/privacy", (c) => c.html(PRIVACY_HTML));

  // --- Discord OAuth ログイン ---

  app.get("/auth/discord/start", async (c) => {
    if (!discordConfigured) {
      throw Errors.serviceUnavailable(
        "Discord ログインが未設定です (DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET)",
      );
    }
    const redirectUri = asReq(c).req.query("redirect_uri") ?? "";
    const extensionState = asReq(c).req.query("state") ?? "";
    if (!isAllowedExtensionRedirect(redirectUri)) {
      throw Errors.validation("redirect_uri must be an https://*.chromiumapp.org URL");
    }
    if (extensionState.length === 0 || extensionState.length > 512) {
      throw Errors.validation("state is required");
    }
    const serverState = randomToken();
    await repo.createOAuthState({
      stateHash: sha256Hex(serverState),
      redirectUri,
      extensionState,
      expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
    });
    const authorize = new URL(DISCORD_AUTHORIZE_URL);
    authorize.searchParams.set("client_id", config.discord.clientId);
    authorize.searchParams.set("redirect_uri", config.discord.redirectUri);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("scope", "identify");
    authorize.searchParams.set("state", serverState);
    return c.redirect(authorize.toString(), 302);
  });

  app.get("/auth/discord/callback", async (c) => {
    const state = asReq(c).req.query("state") ?? "";
    const stored = state ? await repo.consumeOAuthState(sha256Hex(state)) : null;
    if (!stored) {
      // 戻し先が分からないため、リダイレクトせずエラーを返す
      return c.json(
        errorBody("VALIDATION_ERROR", "ログインの有効期限が切れています。もう一度お試しください"),
        400,
      );
    }
    const back = (params: Record<string, string>) => {
      const u = new URL(stored.redirectUri);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      u.searchParams.set("state", stored.extensionState);
      return c.redirect(u.toString(), 302);
    };
    const discordError = asReq(c).req.query("error");
    if (discordError) return back({ error: discordError });
    const code = asReq(c).req.query("code") ?? "";
    if (!code) return back({ error: "missing_code" });
    if (!discordConfigured) return back({ error: "discord_not_configured" });

    let profile;
    try {
      profile = await discordClient.fetchProfile(code);
    } catch (e) {
      logger.warn(
        { err: e instanceof Error ? e.message : String(e) },
        "discord oauth callback failed",
      );
      return back({
        error: e instanceof DiscordAuthError ? "discord_auth_failed" : "discord_unavailable",
      });
    }
    const user = await repo.upsertUser(profile);
    const loginCode = randomToken();
    await repo.createLoginCode({
      codeHash: sha256Hex(loginCode),
      userId: user.id,
      expiresAt: new Date(Date.now() + LOGIN_CODE_TTL_MS),
    });
    return back({ code: loginCode });
  });

  app.post("/v1/auth/exchange", async (c) => {
    limitOrThrow(ipBucketKey("auth", c), config.rateLimits.minePerIpPerMinute, MINUTE_MS);
    const { code } = parseWith(
      z.object({ code: z.string().min(1).max(512) }),
      await readJson(c),
    );
    const userId = await repo.consumeLoginCode(sha256Hex(code));
    if (userId === null) throw Errors.unauthorized("invalid or expired login code");
    const user = await repo.getUser(userId);
    if (!user) throw Errors.unauthorized("invalid or expired login code");
    const token = randomToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await repo.createSession({ tokenHash: sha256Hex(token), userId: user.id, expiresAt });
    return c.json({ token, expiresAt: expiresAt.toISOString(), user: toUserJson(user) });
  });

  app.post("/v1/auth/logout", async (c) => {
    const { tokenHash } = await requireUser(c);
    await repo.deleteSession(tokenHash);
    return c.json({ ok: true });
  });

  app.get("/v1/me", async (c) => {
    const { user } = await requireUser(c);
    const stats = await repo.getUserStats(user.id);
    return c.json({ user: toUserJson(user), stats });
  });

  // 表示名の変更。空文字・null でカスタム表示名を解除し、Discord 表示名に戻す
  app.patch("/v1/me", async (c) => {
    const { user } = await requireUser(c);
    const json = await readJson(c);
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      throw Errors.validation("request body must be an object");
    }
    const obj = json as Record<string, unknown>;
    if (!("displayName" in obj)) {
      throw Errors.validation("displayName is required");
    }
    const value = obj.displayName;
    let customDisplayName: string | null;
    if (value === null) {
      customDisplayName = null;
    } else if (typeof value === "string") {
      const cleaned = sanitizeBody(value);
      if (cleaned === "") {
        customDisplayName = null;
      } else if ([...cleaned].length > 32) {
        throw Errors.validation("displayName must be at most 32 characters");
      } else {
        customDisplayName = cleaned;
      }
    } else {
      throw Errors.validation("displayName must be a string or null");
    }
    const updated = await repo.setCustomDisplayName(user.id, customDisplayName);
    if (!updated) throw Errors.unauthorized("login required");
    return c.json({ user: toUserJson(updated) });
  });

  app.get("/v1/me/reviews", async (c) => {
    const { user } = await requireUser(c);
    const { page, perPage } = pageParams(c);
    const { items, total } = await repo.listUserReviews(user.id, page, perPage);
    const reviews = await toPublicList(items, user.id);
    return c.json({
      reviews: items.map((r, i) => ({
        ...reviews[i]!,
        itemId: r.itemId,
        shop: r.shop ?? null,
        status: r.status,
      })),
      page,
      perPage,
      total,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    });
  });

  // --- 公開レビュー (未ログイン可) ---

  app.get("/v1/items/:itemId/reviews", async (c) => {
    limitOrThrow(ipBucketKey("list", c), config.rateLimits.listPerIpPerMinute, MINUTE_MS);
    const itemId = await numericParam(c, "itemId");
    const { page, perPage } = pageParams(c);
    const sort = sortParam(c);
    const viewer = await optionalUser(c);
    // ログイン中は自分の公開レビューを myReview として別枠で返し、
    // reviews / total からは除く (ページングを崩さないため。どのページでも返す)。
    // 未ログイン・無効トークン・自分のレビューが無い/非公開/削除済みなら myReview は null。
    const mine = viewer ? await repo.findReviewByUser(itemId, viewer.id) : null;
    const myReviewRecord = mine && mine.status === "published" ? mine : null;
    const { items, total } = await repo.listPublishedReviews(
      itemId,
      page,
      perPage,
      sort,
      myReviewRecord && viewer ? viewer.id : null,
    );
    const publicItems = await toPublicList(
      myReviewRecord ? [...items, myReviewRecord] : items,
      viewer?.id ?? null,
    );
    const payload = {
      reviews: publicItems.slice(0, items.length),
      myReview: myReviewRecord ? publicItems[items.length]! : null,
      page,
      perPage,
      total,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    };
    const json = JSON.stringify(payload);
    const personalized = asReq(c).req.header("authorization") !== undefined;
    if (setCacheHeaders(c, json, personalized)) return c.body(null, 304);
    return c.json(payload);
  });

  app.get("/v1/items/ratings", async (c) => {
    // 一覧ページのカード評価表示用の一括取得。1 リクエストあたり最大 50 件。
    limitOrThrow(ipBucketKey("list", c), config.rateLimits.listPerIpPerMinute, MINUTE_MS);
    const idsRaw = asReq(c).req.query("ids") ?? "";
    const ids = Array.from(
      new Set(
        idsRaw
          .split(",")
          .filter((s) => s.trim() !== "")
          .map((s) => parseWith(itemIdSchema, s)),
      ),
    ).slice(0, 50);
    if (ids.length === 0) throw Errors.validation("ids query required");
    const summaryList = await repo.listSummaries(ids);
    const ratings: Record<string, { count: number; average: number | null }> = {};
    for (const s of summaryList) {
      // レビュー 0 件の商品は値を返さない (フロント側は「未取得=レビューなし」として扱う)
      if (s.reviewCount === 0) continue;
      ratings[String(s.itemId)] = {
        count: s.reviewCount,
        average: Number((s.ratingSum / s.reviewCount).toFixed(2)),
      };
    }
    const payload = { ratings };
    const json = JSON.stringify(payload);
    if (setCacheHeaders(c, json)) return c.body(null, 304);
    return c.json(payload);
  });

  app.get("/v1/items/:itemId/summary", async (c) => {
    limitOrThrow(ipBucketKey("list", c), config.rateLimits.listPerIpPerMinute, MINUTE_MS);
    const itemId = await numericParam(c, "itemId");
    const { reviewCount, ratingSum } = await repo.getSummary(itemId);
    const payload = {
      count: reviewCount,
      average: reviewCount === 0 ? null : Number((ratingSum / reviewCount).toFixed(2)),
    };
    const json = JSON.stringify(payload);
    if (setCacheHeaders(c, json)) return c.body(null, 304);
    return c.json(payload);
  });

  // --- ショップ集計 (投稿時に記録したサブドメイン単位) ---

  app.get("/v1/shops/:shop/summary", async (c) => {
    limitOrThrow(ipBucketKey("list", c), config.rateLimits.listPerIpPerMinute, MINUTE_MS);
    const shop = parseWith(shopSchema, asReq(c).req.param("shop"));
    const { reviewCount, ratingSum } = await repo.getShopSummary(shop);
    const payload = {
      count: reviewCount,
      average: reviewCount === 0 ? null : Number((ratingSum / reviewCount).toFixed(2)),
    };
    const json = JSON.stringify(payload);
    if (setCacheHeaders(c, json)) return c.body(null, 304);
    return c.json(payload);
  });

  app.get("/v1/shops/:shop/reviews", async (c) => {
    limitOrThrow(ipBucketKey("list", c), config.rateLimits.listPerIpPerMinute, MINUTE_MS);
    const shop = parseWith(shopSchema, asReq(c).req.param("shop"));
    const { page, perPage } = pageParams(c);
    const sort = sortParam(c);
    const viewer = await optionalUser(c);
    const { items, total } = await repo.listShopReviews(shop, page, perPage, sort);
    const reviews = await toPublicList(items, viewer?.id ?? null);
    const payload = {
      // ショップ一覧では元商品へのリンクのために itemId を追加する
      reviews: items.map((r, i) => ({ ...reviews[i]!, itemId: r.itemId })),
      page,
      perPage,
      total,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    };
    const json = JSON.stringify(payload);
    const personalized = asReq(c).req.header("authorization") !== undefined;
    if (setCacheHeaders(c, json, personalized)) return c.body(null, 304);
    return c.json(payload);
  });

  // --- ログイン必須 (投稿・編集・削除・通報) ---

  app.get("/v1/items/:itemId/mine", async (c) => {
    limitOrThrow(ipBucketKey("mine", c), config.rateLimits.minePerIpPerMinute, MINUTE_MS);
    const { user } = await requireUser(c);
    const itemId = await numericParam(c, "itemId");
    const review = await repo.findReviewByUser(itemId, user.id);
    // 削除済み (deleted) は「自分のレビューが無い」扱い (再投稿できる)
    return c.json({
      review:
        review && review.status !== "deleted" ? await toPublicOne(review, user.id) : null,
    });
  });

  app.post("/v1/items/:itemId/reviews", async (c) => {
    const { user } = await requireUser(c);
    const itemId = await numericParam(c, "itemId");
    const input = await parseReviewInput(c, "post");
    // BAN 照合 (投稿禁止のユーザーは新規投稿/更新ともに 403)
    await assertNotBanned(user.id);

    // 自分のレビューの書き直し (upsert の更新経路) は連投制限の対象外
    const existing = await repo.findReviewByUser(itemId, user.id);
    if (!existing) {
      limitOrThrow(`post:user:${user.id}`, config.rateLimits.postPerUserPerHour, HOUR_MS);
      // バースト対策: 直近5分に同一IPから新規投稿ばかり来るのを止める
      limitOrThrow(ipBucketKey("post5", c), config.rateLimits.postPerIpPer5Min, FIVE_MIN_MS);
      limitOrThrow(ipBucketKey("post", c), config.rateLimits.postPerIpPerHour, HOUR_MS);
      repostGuard.assertNotRepost(String(user.id), input.body!);
    }

    // 本文の機械的スパム判定 (URL 数上限) は更新時も適用する
    assertBodyAllowed(input.body!);

    // 画像は検証と制限を通った後で保存する。失敗したら新しいファイルを残さない。
    // 画像の指定が無い再投稿では既存画像をそのまま残し、指定があれば全て差し替える
    const newImagePaths =
      input.images.length > 0 ? await saveImages(input.images) : undefined;
    let result: Awaited<ReturnType<typeof repo.upsertReview>>;
    try {
      result = await repo.upsertReview({
        itemId,
        userId: user.id,
        rating: input.rating!,
        body: input.body!,
        shop: input.shop,
        imagePaths: newImagePaths,
      });
    } catch (e) {
      if (newImagePaths) await deleteImages(newImagePaths).catch(() => undefined);
      throw e;
    }
    // 差し替えで使われなくなった旧ファイルを消す
    await deleteImages(result.removedImagePaths);
    // 連投判定の記録は新規投稿のみ (編集で記録すると次の新規投稿を誤って止める)
    if (result.created) repostGuard.record(String(user.id), result.review.body);
    return c.json(
      { review: await toPublicOne(result.review, user.id), created: result.created },
      result.created ? 201 : 200,
    );
  });

  app.patch("/v1/reviews/:id", async (c) => {
    const { user } = await requireUser(c);
    const id = await numericParam(c, "id");
    // BAN 照合 (書き込みはすべて禁止。自分のレビューの削除のみ DELETE で可能にしてある)
    await assertNotBanned(user.id);
    const input = await parseReviewInput(c, "patch");
    // 編集に連投制限はかけない (URL数などのスパム判定のみ)
    if (input.body !== undefined) {
      assertBodyAllowed(input.body);
    }
    // 画像を保存する前に所有権を確認し、他人のレビュー向けにファイルを残さない
    const existing = await repo.getReview(id);
    if (!existing) throw Errors.notFound();
    if (existing.userId !== user.id) throw Errors.forbidden();

    // 画像編集の検証はファイルを保存する前に済ませる。
    // keepImageIds が無ければ既存を全て保持し、新規画像を後ろに追加する
    let keepImageIds: number[] | undefined;
    if (input.keepImageIds !== undefined || input.images.length > 0) {
      keepImageIds = input.keepImageIds ?? existing.images.map((image) => image.id);
      const existingIds = new Set(existing.images.map((image) => image.id));
      if (keepImageIds.some((imageId) => !existingIds.has(imageId))) {
        throw Errors.validation("keepImageIds must reference images of this review");
      }
      if (keepImageIds.length + input.images.length > MAX_REVIEW_IMAGES) {
        throw Errors.validation(`images must be at most ${MAX_REVIEW_IMAGES}`);
      }
    }
    const newImagePaths = await saveImages(input.images);
    let res: Awaited<ReturnType<typeof repo.updateOwnReview>>;
    try {
      res = await repo.updateOwnReview(id, user.id, {
        rating: input.rating,
        body: input.body,
        shop: input.shop,
        images:
          keepImageIds === undefined
            ? undefined
            : { keepImageIds, newImagePaths },
      });
    } catch (e) {
      await deleteImages(newImagePaths).catch(() => undefined);
      throw e;
    }
    if (!res.found || !res.owned) {
      await deleteImages(newImagePaths).catch(() => undefined);
      if (!res.found) throw Errors.notFound();
      throw Errors.forbidden();
    }
    // 保持対象から外れた画像ファイルを消す
    await deleteImages(res.removedImagePaths);
    return c.json({
      review: res.review ? await toPublicOne(res.review, user.id) : null,
    });
  });

  app.delete("/v1/reviews/:id", async (c) => {
    const { user } = await requireUser(c);
    const id = await numericParam(c, "id");
    const res = await repo.deleteOwnReview(id, user.id);
    if (!res.found) throw Errors.notFound();
    if (!res.owned) throw Errors.forbidden();
    // 削除したレビューの画像ファイルも全て消す (DB側の行は削除時に消えている)
    await deleteImages(res.imagePaths);
    return c.json({ ok: true });
  });

  app.post("/v1/reviews/:id/report", async (c) => {
    const { user } = await requireUser(c);
    const id = await numericParam(c, "id");
    limitOrThrow(ipBucketKey("report", c), config.rateLimits.reportPerIpPerHour, HOUR_MS);
    // BAN 照合 (禁止されたユーザーの通報は自動hiddenの閾値に影響させない)
    await assertNotBanned(user.id);
    limitOrThrow(`report:user:${user.id}`, config.rateLimits.reportPerUserPerHour, HOUR_MS);

    const review = await repo.getReview(id);
    if (!review || review.status === "deleted") throw Errors.notFound();
    if (review.userId === user.id) {
      throw Errors.forbidden("自分のレビューは通報できません");
    }
    if (review.status !== "published") {
      throw Errors.validation("this review is not open for reports");
    }
    const { added } = await repo.addReport(id, user.id);
    if (!added) throw Errors.alreadyReported();
    const reportCount = await repo.countReports(id);
    if (reportCount >= config.reportAutoHideThreshold && review.status === "published") {
      await repo.setStatus(id, "hidden", "auto_report");
      logger.warn({ reviewId: id, reportCount }, "review auto-hidden by reports");
    }
    return c.json({ ok: true });
  });

  // 絵文字リアクション。同じ絵文字をもう一度送ると外れる
  app.post("/v1/reviews/:id/reactions", async (c) => {
    const { user } = await requireUser(c);
    const id = await numericParam(c, "id");
    limitOrThrow(ipBucketKey("reaction", c), config.rateLimits.listPerIpPerMinute, MINUTE_MS);
    // BAN 照合 (投稿と同じ扱いで、禁止中はリアクションも付けられない)
    await assertNotBanned(user.id);
    const { emoji } = parseWith(
      z.object({ emoji: z.enum(REACTION_EMOJIS) }),
      await readJson(c),
    );
    const review = await repo.getReview(id);
    if (!review || review.status !== "published") throw Errors.notFound();
    await repo.toggleReaction(id, user.id, emoji as ReactionEmoji);
    const reactions = await repo.getReactions([id], user.id);
    return c.json({ reactions: reactions[id] ?? [] });
  });

  // レビュー画像の配信。公開中レビューの画像だけを返す
  app.get("/v1/images/:imageId", async (c) => {
    limitOrThrow(ipBucketKey("list", c), config.rateLimits.listPerIpPerMinute, MINUTE_MS);
    const imageId = parseWith(itemIdSchema, asReq(c).req.param("imageId"));
    const image = await repo.getReviewImage(imageId);
    if (!image || image.reviewStatus !== "published") {
      throw Errors.notFound("image not found");
    }
    const fullPath = resolveImagePath(config.imageDir, image.path);
    if (!fullPath) throw Errors.notFound("image not found");
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(fullPath);
    } catch {
      throw Errors.notFound("image not found");
    }
    const type = detectImageType(bytes);
    if (!type) throw Errors.notFound("image not found");
    const etag = `"${contentHash(image.path)}"`;
    c.header("Content-Type", IMAGE_CONTENT_TYPE[type]);
    c.header("Cache-Control", `public, max-age=${config.cacheMaxAgeSeconds}`);
    c.header("ETag", etag);
    c.header("X-Content-Type-Options", "nosniff");
    const inm = asReq(c).req.header("if-none-match");
    if (inm !== undefined && inm.split(",").map((v) => v.trim()).includes(etag)) {
      return c.body(null, 304);
    }
    return c.body(new Uint8Array(bytes));
  });

  // --- 管理用 (ADMIN_TOKEN) ---

  app.use("/v1/admin/*", async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    if (!safeCompare(auth, `Bearer ${config.adminToken}`)) {
      // 総当たり対策: 認証失敗だけを IP 単位で数え、上限を超えたら 429
      const r = limiter.hit(
        `admin-auth-fail:${clientIp(c) ?? "unknown"}`,
        config.rateLimits.adminAuthFailPerIpPerMinute,
        MINUTE_MS,
      );
      if (!r.allowed) throw Errors.rateLimited(r.retryAfterSeconds);
      throw Errors.unauthorized("admin token required");
    }
    await next();
  });

  // --- 管理ダッシュボード ---

  // HTML シェル (データは Bearer 認証付きで /v1/admin/stats から取得するため、シェル自体は公開で可)
  app.get("/admin/dashboard", (c) => c.html(DASHBOARD_HTML));

  // ディスク使用率 (失敗時は null → UI で「取得不可」表示)
  async function diskUsage(): Promise<{ totalBytes: number; freeBytes: number } | null> {
    try {
      const s = await fsp.statfs("/");
      return {
        totalBytes: Number(s.blocks) * Number(s.bsize),
        freeBytes: Number(s.bavail) * Number(s.bsize),
      };
    } catch {
      return null;
    }
  }

  // バックアップディレクトリの一覧 (read-only マウント前提。無い場合は空)
  async function listBackups(dir: string) {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const out = [];
      for (const e of entries) {
        if (!e.isFile()) continue;
        const st = await fsp.stat(`${dir}/${e.name}`);
        out.push({ file: e.name, bytes: st.size, modifiedAt: st.mtime.toISOString() });
      }
      out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
      return out;
    } catch {
      return [];
    }
  }

  app.get("/v1/admin/stats", async (c) => {
    limitOrThrow(`admin:${clientIp(c) ?? "unknown"}`, config.rateLimits.adminPerIpPerMinute, MINUTE_MS);
    const data = await repo.adminStats();
    const [disk, backups] = await Promise.all([diskUsage(), listBackups(config.backupDir)]);
    return c.json({
      ...data,
      // 旧匿名ハッシュ等の内部値は出さず、管理表示用の形に整える
      topReported: await toAdminList(data.topReported),
      disk,
      backups,
    });
  });

  app.get("/v1/admin/reviews", async (c) => {
    const statusParam = asReq(c).req.query("status");
    const status: ReviewStatus | undefined = statusParam
      ? parseWith(adminStatusSchema, statusParam)
      : undefined;
    const itemIdRaw = asReq(c).req.query("itemId");
    const itemId = itemIdRaw ? parseWith(itemIdSchema, itemIdRaw) : undefined;
    const queryRaw = asReq(c).req.query("query");
    const query = queryRaw ? parseWith(z.string().min(1).max(200), queryRaw) : undefined;
    // 作者検索: Discord username / 表示名 / Discord ID の部分一致
    const authorRaw = asReq(c).req.query("author");
    const authorQuery = authorRaw ? parseWith(z.string().min(1).max(200), authorRaw) : undefined;
    const orderRaw = asReq(c).req.query("order");
    const order = orderRaw ? parseWith(z.enum(["created", "reports"]), orderRaw) : undefined;
    const { page, perPage } = pageParams(c);
    const { items, total } = await repo.adminListReviews({
      status,
      itemId,
      query,
      authorQuery,
      order,
      page,
      perPage,
    });
    return c.json({
      reviews: await toAdminList(items),
      page,
      perPage,
      total,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    });
  });

  app.patch("/v1/admin/reviews/:id", async (c) => {
    const id = await numericParam(c, "id");
    const { status } = parseWith(z.object({ status: adminStatusSchema }), await readJson(c));
    const hiddenReason = status === "hidden" ? "admin" : null;
    const { ok, removedImagePaths } = await repo.setStatus(id, status, hiddenReason);
    if (!ok) throw Errors.notFound();
    // 削除で外れた画像ファイルを全て消す
    await deleteImages(removedImagePaths);
    const review = await repo.getReview(id);
    const reportCount = await repo.countReports(id);
    const reactions = review ? await repo.getReactions([id], null) : {};
    return c.json({
      review: review
        ? toAdminReview({ ...review, reportCount }, reactions[id] ?? [])
        : null,
    });
  });

  // --- 投稿禁止 (BAN) 管理 ---
  // ユーザー単位。追加/解除ともに「対象レビューの ID」経由でユーザーを参照する。
  // 旧匿名レビュー (user_id なし) は BAN できない。

  app.get("/v1/admin/blocks", async (c) => {
    limitOrThrow(`admin:${clientIp(c) ?? "unknown"}`, config.rateLimits.adminPerIpPerMinute, MINUTE_MS);
    const blocks = await repo.listAuthorBlocks();
    return c.json({
      blocks: blocks.map((b) => ({
        userId: b.userId,
        author: b.author,
        reason: b.reason,
        sampleReviewId: b.sampleReviewId,
        createdAt: b.createdAt.toISOString(),
      })),
      total: blocks.length,
    });
  });

  app.post("/v1/admin/blocks", async (c) => {
    limitOrThrow(`admin:${clientIp(c) ?? "unknown"}`, config.rateLimits.adminPerIpPerMinute, MINUTE_MS);
    const { reviewId } = parseWith(
      z.object({ reviewId: z.number().int().positive() }),
      await readJson(c),
    );
    const review = await repo.getReview(reviewId);
    if (!review) throw Errors.notFound(`review #${reviewId} not found`);
    if (review.userId === null) {
      throw Errors.validation("旧匿名レビューの投稿者はBANできません (ログイン制移行前のレビューです)");
    }
    const created = await repo.blockUser(review.userId, `review:${reviewId}`);
    if (created) {
      logger.warn({ reviewId, userId: review.userId }, "user blocked");
    }
    return c.json({
      ok: true,
      /** 新規登録なら true。すでに禁止済みなら false (冪等) */
      created,
      block: { userId: review.userId, author: review.author, reviewId },
    });
  });

  app.delete("/v1/admin/blocks/:id", async (c) => {
    limitOrThrow(`admin:${clientIp(c) ?? "unknown"}`, config.rateLimits.adminPerIpPerMinute, MINUTE_MS);
    const reviewId = await numericParam(c, "id");
    const review = await repo.getReview(reviewId);
    if (!review) throw Errors.notFound(`review #${reviewId} not found`);
    if (review.userId === null) {
      throw Errors.validation("旧匿名レビューの投稿者はBAN解除の対象ではありません");
    }
    const removed = await repo.unblockUser(review.userId);
    return c.json({ ok: true, removed });
  });

  return app;
}

/**
 * 管理ダッシュボード (HTMLシェル)。
 * - データは /v1/admin/stats を Bearer 付き fetch で取得する (シェル自体はデータを含まない)
 * - 外部スクリプト/CSS 不使用。本文は textContent で描画する (XSS 対策)
 */
const DASHBOARD_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BOOTHReview 管理ダッシュボード</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; background: #f5f6f8; color: #222; font-size: 14px; }
  header { background: #173a5e; color: #fff; padding: 14px 20px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  header h1 { font-size: 16px; margin: 0; }
  header .spacer { flex: 1; }
  main { max-width: 1080px; margin: 0 auto; padding: 16px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin-bottom: 16px; }
  .card { background: #fff; border: 1px solid #e2e5ea; border-radius: 10px; padding: 12px 14px; }
  .card .k { color: #6b7280; font-size: 12px; }
  .card .v { font-size: 22px; font-weight: 700; margin-top: 2px; }
  section { background: #fff; border: 1px solid #e2e5ea; border-radius: 10px; padding: 14px 16px; margin-bottom: 16px; }
  section h2 { font-size: 14px; margin: 0 0 10px; color: #173a5e; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eef0f3; vertical-align: top; }
  th { color: #6b7280; font-weight: 600; font-size: 12px; white-space: nowrap; }
  td .clip { max-width: 420px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .barwrap { display: flex; align-items: flex-end; gap: 3px; height: 90px; padding-top: 4px; }
  .barwrap .bar { flex: 1; background: #2f6fab; border-radius: 2px 2px 0 0; min-height: 1px; position: relative; }
  .barwrap .bar.zero { background: #e5e7eb; }
  .barwrap .bar span { display: none; }
  .barwrap .bar:hover span { display: block; position: absolute; bottom: 100%; left: 50%; transform: translateX(-50%); background: #173a5e; color: #fff; padding: 2px 6px; border-radius: 4px; font-size: 11px; white-space: nowrap; z-index: 2; }
  .hbar { display: flex; align-items: center; gap: 8px; margin: 3px 0; }
  .hbar .lab { width: 2em; text-align: right; color: #6b7280; font-size: 12px; }
  .hbar .track { flex: 1; max-width: 480px; background: #eef0f3; border-radius: 4px; height: 14px; overflow: hidden; }
  .hbar .fill { height: 100%; background: #e8a013; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 11px; font-weight: 600; }
  .badge.published { background: #e3f5e9; color: #1c7c3c; }
  .badge.hidden { background: #fdecea; color: #b3261e; }
  .badge.deleted { background: #ececec; color: #666; }
  .muted { color: #6b7280; }
  button { font: inherit; }
  #login, #error { max-width: 380px; margin: 12vh auto; text-align: center; background: #fff; border: 1px solid #e2e5ea; border-radius: 10px; padding: 22px; }
  #error { color: #b3261e; }
  input[type=password] { width: 100%; padding: 8px; border: 1px solid #cbd2da; border-radius: 6px; font: inherit; box-sizing: border-box; }
  input[type=text] { padding: 8px; border: 1px solid #cbd2da; border-radius: 6px; font: inherit; box-sizing: border-box; }
  .searchrow { display: flex; gap: 8px; }
  .searchrow input[type=text] { flex: 1; }
  .filterrow { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .filterrow select { padding: 6px 8px; border: 1px solid #cbd2da; border-radius: 6px; font: inherit; background: #fff; }
  .filterrow input[type=text] { flex: 1; min-width: 150px; }
  .pager { display: flex; gap: 10px; align-items: center; margin-top: 10px; font-size: 12px; color: #6b7280; }
  .pager .muted { font-size: 12px; }
  tbody tr:hover { background: #f8fafc; }
  .shopname { color: #6b7280; font-size: 12px; white-space: nowrap; }
  .author { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .btn { background: #0074c8; color: #fff; border: none; border-radius: 6px; padding: 8px 16px; cursor: pointer; }
  .btn:disabled { opacity: .5; cursor: default; }
  .ghost { background: #eef0f3; color: #333; border: none; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
  a { color: #0074c8; }
</style>
</head>
<body>
<div id="login" hidden>
  <h2>BOOTHReview 管理ダッシュボード</h2>
  <p class="muted">ADMIN_TOKEN を入力してください</p>
  <p><input id="token" type="password" placeholder="ADMIN_TOKEN" autofocus></p>
  <p><button id="loginBtn" class="btn" type="button">ログイン</button></p>
</div>
<div id="error" hidden></div>
<div id="app" hidden style="display:none">
  <header>
    <h1>BOOTHReview 管理ダッシュボード</h1>
    <span class="spacer"></span>
    <button id="reload" class="ghost" type="button">更新</button>
    <span id="at" class="muted" style="font-size:12px"></span>
  </header>
  <main>
    <div id="cards" class="cards"></div>
    <section><h2>星評価の分布 (公開レビュー)</h2><div id="dist"></div></section>
    <section><h2>投稿の推移 (直近30日・全ステータス)</h2><div id="trend" class="barwrap"></div></section>
    <section><h2>通報の多いレビュー</h2><div id="reported"></div></section>
    <section><h2>レビュー一覧</h2>
      <div class="filterrow">
        <select id="fstatus">
          <option value="">すべての状態</option>
          <option value="published">公開のみ</option>
          <option value="hidden">非表示のみ</option>
          <option value="deleted">削除済みのみ</option>
        </select>
        <select id="forder">
          <option value="created">新しい順</option>
          <option value="reports">通報が多い順</option>
        </select>
        <input id="sq" type="text" placeholder="本文の部分一致 (任意)">
        <input id="sauthor" type="text" placeholder="作者 (Discord名 / 任意)">
        <button id="sbtn" class="btn" type="button">一覧を取得</button>
        <button id="sreset" class="ghost" type="button">条件をクリア</button>
      </div>
      <div id="smsg" class="muted" style="margin-top:6px; font-size:12px">条件を絞らずに取得すると、全レビューを新しい順に表示します。作者は表示名（カスタム含む）・Discordユーザー名・IDで検索できます。</div>
      <div id="spager" class="pager"></div>
      <div id="sresults" style="margin-top:10px"></div>
    </section>
    <section><h2>投稿禁止 (BAN) リスト</h2><div id="blocks"></div></section>
    <section><h2>レビューの多いアイテム (公開)</h2><div id="items"></div></section>
    <section><h2>サーバー容量</h2><div id="server"></div></section>
  </main>
</div>
<script>
(function () {
  "use strict";
  var KEY = "br-admin-token";
  var $ = function (id) { return document.getElementById(id); };
  function mb(n) { return (n / 1024 / 1024).toFixed(1) + " MB"; }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function authorLabel(a) {
    if (!a) return "―";
    if (!a.username) return a.displayName;
    return a.displayName + " (@" + a.username + (a.discordId ? " / " + a.discordId : "") + ")";
  }
  function statusName(status) {
    return { published: "公開", hidden: "非表示", deleted: "削除" }[status] || status;
  }
  function fmtBytes(n) { return n === null || n === undefined ? "―" : mb(n); }

  function renderCards(d) {
    var c = d.counts;
    var cards = [
      ["レビュー (合計)", c.total],
      ["公開", c.published],
      ["非表示", c.hidden],
      ["削除", c.deleted],
      ["平均評価 (公開)", d.avgRating === null ? "―" : d.avgRating.toFixed(2)],
      ["通報 (合計)", d.reportTotal]
    ];
    var wrap = $("cards"); wrap.textContent = "";
    for (var i = 0; i < cards.length; i++) {
      var card = el("div", "card");
      card.append(el("div", "k", cards[i][0]), el("div", "v", String(cards[i][1])));
      wrap.append(card);
    }
    if (d.disk) {
      var diskCard = el("div", "card");
      var used = d.disk.totalBytes - d.disk.freeBytes;
      diskCard.append(el("div", "k", "ディスク使用率"));
      diskCard.append(el("div", "v", Math.round(used / d.disk.totalBytes * 100) + "%"));
      wrap.appendChild(diskCard);
    }
  }

  function renderDist(d) {
    var wrap = $("dist"); wrap.textContent = "";
    var max = Math.max.apply(null, d.ratingDistribution.concat([1]));
    for (var r = 5; r >= 1; r--) {
      var row = el("div", "hbar");
      row.append(el("span", "lab", r + "★"));
      var track = el("div", "track");
      var fill = el("div", "fill");
      fill.style.width = Math.round(d.ratingDistribution[r - 1] / max * 100) + "%";
      track.appendChild(fill);
      row.append(track, el("span", "muted", String(d.ratingDistribution[r - 1])));
      wrap.appendChild(row);
    }
  }

  function renderTrend(d) {
    var wrap = $("trend"); wrap.textContent = "";
    var max = Math.max.apply(null, d.trend.map(function (t) { return t.count; }).concat([1]));
    for (var i = 0; i < d.trend.length; i++) {
      var bar = el("div", "bar" + (d.trend[i].count === 0 ? " zero" : ""));
      bar.style.height = Math.max(2, Math.round(d.trend[i].count / max * 84)) + "px";
      var tip = el("span", "", d.trend[i].day + " : " + d.trend[i].count + "件");
      bar.appendChild(tip);
      wrap.appendChild(bar);
    }
  }

  function selTable(rows, head) {
    var t = el("table");
    var tr = el("tr");
    for (var i = 0; i < head.length; i++) tr.append(el("th", "", head[i]));
    t.appendChild(tr);
    return t;
  }

  function td(v, cls) { return el("td", cls, v); }

  function sMsg(text, isError) {
    var m = $("smsg");
    m.textContent = text;
    m.style.color = isError ? "#b3261e" : "";
  }

  var SEARCH_HEAD = ["ID", "商品", "ショップ", "評価", "作者", "状態", "通報", "本文", "日時", "操作"];

  function renderSearch(d) {
    var wrap = $("sresults");
    wrap.textContent = "";
    if (!d.reviews || d.reviews.length === 0) {
      wrap.append(el("div", "muted", "該当するレビューはありません"));
      return;
    }
    wrap.append(el("div", "muted", d.total + " 件中 " + d.reviews.length + " 件を表示"));
    var t = el("table");
    var tr = el("tr");
    for (var i = 0; i < SEARCH_HEAD.length; i++) tr.append(el("th", "", SEARCH_HEAD[i]));
    t.appendChild(tr);
    for (var k = 0; k < d.reviews.length; k++) {
      var r = d.reviews[k];
      var row = el("tr");
      var st = el("span", "badge " + r.status, statusName(r.status));
      var stTd = td("");
      stTd.appendChild(st);
      // 操作: 削除 (公開/非表示→削除) / 復活 (削除→公開) / 非表示
      var act = el("td");
      if (r.status !== "deleted") {
        var del = el("button", "ghost", "削除");
        del.addEventListener("click", adminPatch(r.id, "deleted"));
        act.appendChild(del);
        var hide = el("button", "ghost", r.status === "hidden" ? "公開に戻す" : "非表示");
        hide.style.marginLeft = "4px";
        hide.addEventListener("click", adminPatch(r.id, r.status === "hidden" ? "published" : "hidden"));
        act.appendChild(hide);
      } else {
        var restore = el("button", "ghost", "公開に戻す");
        restore.addEventListener("click", adminPatch(r.id, "published"));
        act.appendChild(restore);
      }
      // このユーザー自体を投稿禁止にする (解除は下の BAN リストから)。旧匿名レビューは対象外
      if (r.userId !== null && r.userId !== undefined) {
        var ban = el("button", "ghost", "禁止");
        ban.style.marginLeft = "4px";
        ban.addEventListener("click", adminBan(r.id, authorLabel(r.author)));
        act.appendChild(ban);
      }
      var link = el("a", "", String(r.itemId));
      link.href = "https://booth.pm/ja/items/" + r.itemId;
      link.target = "_blank";
      link.rel = "noopener";
      var itemTd = td("");
      itemTd.appendChild(link);
      var bodyTd = td(r.body, "clip");
      (r.imageUrls || []).forEach(function (url, idx) {
        var imgLink = el("a", "", " [画像" + (idx + 1) + "]");
        imgLink.href = url;
        imgLink.target = "_blank";
        imgLink.rel = "noopener";
        bodyTd.appendChild(imgLink);
      });
      row.append(
        td(String(r.id)),
        itemTd,
        td(r.shop === null || r.shop === undefined ? "―" : r.shop, "shopname"),
        td("★".repeat(r.rating)),
        td(authorLabel(r.author)),
        stTd,
        td(String(r.reportCount)),
        bodyTd,
        td(r.updatedAt.slice(0, 16).replace("T", " ")),
        act
      );
      t.appendChild(row);
    }
    wrap.appendChild(t);
  }

  function adminPatch(id, status) {
    return function () {
      if (!confirm("レビュー #" + id + " を「" + statusName(status) + "」にしますか?")) return;
      fetch("/v1/admin/reviews/" + id, {
        method: "PATCH",
        headers: { authorization: "Bearer " + sessionStorage.getItem(KEY), "content-type": "application/json" },
        body: JSON.stringify({ status: status })
      })
        .then(function (res) {
          if (res.status === 401) throw new Error("トークンが違います");
          if (!res.ok) throw new Error("HTTP " + res.status);
          sMsg("レビュー #" + id + " を " + statusName(status) + " にしました");
          runList(listPage, true);
        })
        .catch(function (e) { sMsg("更新に失敗: " + e.message, true); });
    };
  }

  // レビュー行の「禁止」: そのユーザーを投稿禁止に登録する
  function adminBan(id, author) {
    return function () {
      if (!confirm(author + " を投稿禁止にしますか?\\n(このユーザーからの投稿・編集・通報がすべて 403 になります)")) return;
      fetch("/v1/admin/blocks", {
        method: "POST",
        headers: { authorization: "Bearer " + sessionStorage.getItem(KEY), "content-type": "application/json" },
        body: JSON.stringify({ reviewId: id })
      })
        .then(function (res) {
          if (res.status === 401) throw new Error("トークンが違います");
          if (!res.ok) throw new Error("HTTP " + res.status);
          sMsg(author + " を投稿禁止にしました (レビュー #" + id + " 経由)");
          return loadBlocks();
        })
        .catch(function (e) { sMsg("禁止に失敗: " + e.message, true); });
    };
  }

  function loadBlocks() {
    var t = sessionStorage.getItem(KEY);
    if (!t) return Promise.resolve();
    return fetch("/v1/admin/blocks", { headers: { authorization: "Bearer " + t } })
      .then(function (res) {
        if (res.status === 401) throw new Error("トークンが違います");
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(renderBlocks)
      .catch(function (e) {
        var wrap = $("blocks");
        wrap.textContent = "";
        wrap.append(el("div", "muted", "BAN リストの取得に失敗: " + e.message));
      });
  }

  function renderBlocks(d) {
    var wrap = $("blocks");
    wrap.textContent = "";
    if (d.total === 0) { wrap.append(el("div", "muted", "投稿禁止はありません")); return; }
    var t = el("table");
    var tr = el("tr");
    ["ユーザー", "理由", "登録日時", "操作"].forEach(function (h) { tr.append(el("th", "", h)); });
    t.appendChild(tr);
    d.blocks.forEach(function (b) {
      var row = el("tr");
      var act = el("td");
      if (b.sampleReviewId !== null) {
        var un = el("button", "ghost", "解除");
        un.addEventListener("click", function () {
          if (!confirm(authorLabel(b.author) + " の投稿禁止を解除しますか?")) return;
          fetch("/v1/admin/blocks/" + b.sampleReviewId, {
            method: "DELETE",
            headers: { authorization: "Bearer " + sessionStorage.getItem(KEY) }
          })
            .then(function (res) {
              if (res.status === 401) throw new Error("トークンが違います");
              if (!res.ok) throw new Error("HTTP " + res.status);
              sMsg(authorLabel(b.author) + " の投稿禁止を解除しました");
              return loadBlocks();
            })
            .catch(function (e) { sMsg("解除に失敗: " + e.message, true); });
        });
        act.appendChild(un);
      } else {
        act.append(el("span", "muted", "解除不可 (レビューが無い)"));
      }
      row.append(
        td(authorLabel(b.author)),
        td(b.reason === null ? "―" : b.reason),
        td(b.createdAt.slice(0, 16).replace("T", " ")),
        act
      );
      t.appendChild(row);
    });
    wrap.appendChild(t);
  }

  // レビュー一覧 (全件・時間順)。条件はすべて任意で、空なら全レビューを新しい順に返す
  var listPage = 1;
  var LIST_PER_PAGE = 20;

  function renderPager(totalPages, page) {
    var wrap = $("spager");
    wrap.textContent = "";
    var prev = el("button", "ghost", "前へ");
    prev.disabled = page <= 1;
    prev.addEventListener("click", function () { runList(page - 1, true); });
    var next = el("button", "ghost", "次へ");
    next.disabled = page >= totalPages;
    next.addEventListener("click", function () { runList(page + 1, true); });
    wrap.append(prev, el("span", "muted", page + " / " + totalPages + " ページ"), next);
  }

  function runList(page, silent) {
    var t = sessionStorage.getItem(KEY);
    if (!t) { showLogin(); return; }
    var p = page || 1;
    var qs = ["page=" + p, "perPage=" + LIST_PER_PAGE];
    var st = $("fstatus").value;
    var od = $("forder").value;
    if (st) qs.push("status=" + encodeURIComponent(st));
    if (od) qs.push("order=" + encodeURIComponent(od));
    var q = $("sq").value.trim();
    var authorQ = $("sauthor").value.trim();
    if (q) qs.push("query=" + encodeURIComponent(q));
    if (authorQ) qs.push("author=" + encodeURIComponent(authorQ));
    if (!silent) sMsg("読み込み中…");
    fetch("/v1/admin/reviews?" + qs.join("&"), { headers: { authorization: "Bearer " + t } })
      .then(function (res) {
        if (res.status === 401) throw new Error("トークンが違います (ADMIN_TOKEN)");
        if (!res.ok) {
          return res.json().then(function (j) {
            throw new Error(j && j.error ? j.error.message : "HTTP " + res.status);
          });
        }
        return res.json();
      })
      .then(function (d) {
        listPage = p;
        sMsg(d.total + " 件のレビュー (" + (od === "reports" ? "通報が多い順" : "新しい順") + ")");
        renderPager(d.totalPages, p);
        renderSearch(d);
      })
      .catch(function (e) { sMsg("一覧の取得に失敗: " + e.message, true); });
  }

  function resetListFilters() {
    $("fstatus").value = "";
    $("forder").value = "created";
    $("sq").value = "";
    $("sauthor").value = "";
    runList(1, true);
  }

  $("sbtn").addEventListener("click", function () { runList(1); });
  $("sreset").addEventListener("click", resetListFilters);
  $("fstatus").addEventListener("change", function () { runList(1, true); });
  $("forder").addEventListener("change", function () { runList(1, true); });
  $("sauthor").addEventListener("keydown", function (e) { if (e.key === "Enter") runList(1); });
  $("sq").addEventListener("keydown", function (e) { if (e.key === "Enter") runList(1); });

  function renderReported(d) {
    var wrap = $("reported"); wrap.textContent = "";
    if (d.topReported.length === 0) { wrap.append(el("div", "muted", "通報はありません")); return; }
    var t = selTable(d.topReported, ["ID", "商品", "評価", "本文", "状態", "通報", "日時"]);
    for (var i = 0; i < d.topReported.length; i++) {
      var r = d.topReported[i];
      var tr = el("tr");
      var st = el("span", "badge " + r.status, statusName(r.status));
      tr.append(
        td(String(r.id)),
        td(String(r.itemId)),
        td("★".repeat(r.rating)),
        td(r.body, "clip"),
        (function () { var x = td(""); x.appendChild(st); return x; })(),
        td(String(r.reportCount)),
        td(r.createdAt.slice(0, 16).replace("T", " "))
      );
      t.appendChild(tr);
    }
    wrap.appendChild(t);
  }

  function renderItems(d) {
    var wrap = $("items"); wrap.textContent = "";
    if (d.topItems.length === 0) { wrap.append(el("div", "muted", "公開レビューがありません")); return; }
    var t = selTable([], ["アイテムID", "レビュー数"]);
    for (var i = 0; i < d.topItems.length; i++) {
      var item = d.topItems[i];
      var tr = el("tr");
      var a = el("a", "", String(item.itemId));
      a.href = "https://booth.pm/ja/items/" + item.itemId;
      a.target = "_blank";
      a.rel = "noopener";
      var ac = td(""); ac.appendChild(a); tr.append(ac, td(String(item.count)));
      t.appendChild(tr);
    }
    wrap.appendChild(t);
  }

  function renderServer(d) {
    var wrap = $("server"); wrap.textContent = "";
    var t = selTable([], ["項目", "値"]);
    var rows = [];
    rows.push(["DB サイズ", fmtBytes(d.dbSizeBytes)]);
    for (var i = 0; i < d.tableSizes.length; i++) rows.push(["テーブル " + d.tableSizes[i].table, fmtBytes(d.tableSizes[i].bytes)]);
    if (d.disk) rows.push(["ディスク合計", fmtBytes(d.disk.totalBytes)], ["ディスク空き", fmtBytes(d.disk.freeBytes)]);
    else rows.push(["ディスク合計", "取得不可"]);
    for (var b = 0; b < d.backups.length && b < 10; b++) rows.push(["バックアップ " + d.backups[b].file, fmtBytes(d.backups[b].bytes)]);
    if (d.backups.length === 0) rows.push(["バックアップ", "まだありません"]);
    for (var k = 0; k < rows.length; k++) {
      var tr = el("tr"); tr.append(td(rows[k][0]), td(rows[k][1])); t.appendChild(tr);
    }
    wrap.appendChild(t);
  }

  function render(d) {
    renderCards(d); renderDist(d); renderTrend(d); renderReported(d); renderItems(d); renderServer(d);
    loadBlocks();
    runList(1, true);
    $("at").textContent = new Date().toLocaleString() + " 取得";
  }

  function load(token) {
    return fetch("/v1/admin/stats", { headers: { authorization: "Bearer " + token } })
      .then(function (res) {
        if (res.status === 401) throw new Error("トークンが違います (ADMIN_TOKEN)");
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      });
  }

  function showLogin(msg) {
    $("app").style.display = "none";
    $("error").hidden = true;
    $("login").hidden = false;
    if (msg) $("login").querySelector("p.muted").textContent = msg;
  }

  function boot(token, msg) {
    $("login").hidden = true;
    $("app").hidden = false;
    $("app").style.display = "";
    load(token)
      .then(function (d) {
        sessionStorage.setItem(KEY, token);
        render(d);
      })
      .catch(function (e) {
        showLogin(e.message);
      });
  }

  $("loginBtn").addEventListener("click", function () { boot($("token").value); });
  $("token").addEventListener("keydown", function (e) { if (e.key === "Enter") boot($("token").value); });
  $("reload").addEventListener("click", function () {
    var t = sessionStorage.getItem(KEY);
    if (t) load(t).then(render).catch(function (e) { showLogin(e.message); });
  });

  var saved = sessionStorage.getItem(KEY);
  if (saved) boot(saved); else showLogin();
})();
</script>
</body>
</html>`;

/**
 * 紹介LP (公開静的ページ)。レビュー閲覧自体は拡張からのみで、ここは案内だけ。
 * - 外部スクリプト/字体/画像なし・インラインCSSのみ・JSなし。本文は全て静的固定文字列
 */
const LANDING_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BOOTHReview — BOOTH商品ページに星評価とレビューを表示するChrome拡張</title>
<meta name="description" content="BOOTHReviewは、BOOTHの商品ページと一覧カードに利用者の星評価とレビューを表示するChrome拡張です。BOOTHとは無関係の個人運営・第三者レビューです。">
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f1e7;
    --surface: #fffdf8;
    --ink: #22302a;
    --ink-2: #3d4a43;
    --muted: #5d6a61;
    --heading: #173d2c;
    --green: #173d2c;
    --green-2: #1e5a40;
    --green-hover: #17452f;
    --on-green: #f6f1e7;
    --on-green-2: #cfdccf;
    --accent: #e8a013;
    --accent-ink: #8a5a00;
    --rule: #d8cfba;
    --rule-soft: #e6ddcb;
    --thumb-bg: #e3e8d8;
    --thumb-ink: #3d5a46;
    --badge-bg: #f3e3bd;
    --badge-ink: #6e4a00;
    --shadow: 0 24px 48px rgba(23, 61, 44, .22);
    --serif: "Hiragino Mincho ProN", "Hiragino Mincho Pro", "Yu Mincho", "YuMincho", "Noto Serif JP", serif;
    --sans: "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Noto Sans JP", system-ui, -apple-system, "Segoe UI", sans-serif;
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #121713;
      --surface: #1b231d;
      --ink: #ece7da;
      --ink-2: #d3d8cf;
      --muted: #a9b3a8;
      --heading: #b7d3bf;
      --green: #0e2a1e;
      --green-2: #24704e;
      --green-hover: #2b8260;
      --on-green: #f2ecdd;
      --on-green-2: #b9cbb9;
      --accent-ink: #f0bc4e;
      --rule: #39463c;
      --rule-soft: #2a352d;
      --thumb-bg: #26332a;
      --thumb-ink: #b7d3bf;
      --badge-bg: #4a3a14;
      --badge-ink: #f3d489;
      --shadow: 0 24px 48px rgba(0, 0, 0, .45);
    }
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0; background: var(--bg); color: var(--ink);
    font-family: var(--sans); font-size: 16px; line-height: 1.8;
    -webkit-font-smoothing: antialiased;
  }
  ::selection { background: var(--accent); color: #173d2c; }
  a { color: var(--green-2); text-underline-offset: 3px; }
  @media (prefers-color-scheme: dark) { a { color: #8fc7a5; } }
  a:focus-visible, summary:focus-visible {
    outline: 3px solid var(--accent); outline-offset: 3px; border-radius: 4px;
  }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 0 24px; }
  section { scroll-margin-top: 88px; }

  /* ヘッダー: 深緑の帯 */
  header { background: var(--green); color: var(--on-green); position: sticky; top: 0; z-index: 10; }
  .header-in { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-top: 8px; padding-bottom: 8px; }
  .logo { font-family: var(--serif); font-size: 20px; font-weight: 700; letter-spacing: .03em; white-space: nowrap; color: var(--on-green); text-decoration: none; display: inline-flex; align-items: center; min-height: 44px; }
  .logo .star { color: var(--accent); font-size: 15px; margin-right: 8px; }
  .logo em { font-style: normal; color: var(--accent); }
  header nav { display: flex; gap: 4px; font-size: 14px; }
  header nav a {
    color: var(--on-green); text-decoration: none; border-radius: 6px;
    display: inline-flex; align-items: center; min-height: 44px; padding: 0 12px;
    transition: background-color .18s ease;
  }
  header nav a:active { background: rgba(246, 241, 231, .16); }

  /* ヒーロー: 深緑の地に、星評価そのものを主役として置く */
  .hero { background: var(--green); color: var(--on-green); padding: 72px 0 88px; overflow: hidden; }
  .hero-grid { display: grid; grid-template-columns: minmax(0, 1.08fr) minmax(0, .92fr); gap: 56px; align-items: center; }
  .unofficial { margin: 0 0 24px; font-size: 13.5px; font-weight: 700; letter-spacing: .04em; color: var(--on-green-2); }
  .unofficial .star { color: var(--accent); margin-right: 8px; }
  h1 {
    font-family: var(--serif); font-weight: 600; color: var(--on-green);
    font-size: clamp(23px, 7.2vw, 44px); line-height: 1.42; letter-spacing: .02em;
    margin: 0 0 24px; text-wrap: balance;
  }
  .phrase { white-space: nowrap; }
  .hero-stars { font-size: 30px; letter-spacing: 6px; color: var(--accent); line-height: 1; margin: 0 0 24px; }
  .lead { font-size: 17px; line-height: 1.9; margin: 0 0 32px; color: var(--on-green); max-width: 32em; }
  .cta {
    display: inline-flex; align-items: center; justify-content: center; min-height: 56px;
    background: var(--on-green); color: var(--green); font-weight: 700; text-decoration: none;
    border-radius: 8px; padding: 14px 32px; font-size: 16px; white-space: nowrap;
    box-shadow: 0 12px 28px rgba(0, 0, 0, .28);
    transition: background-color .18s ease, transform .14s var(--ease-out), box-shadow .18s ease;
  }
  .cta:active { transform: scale(.97); box-shadow: 0 4px 12px rgba(0, 0, 0, .3); }
  .cta-note { font-size: 13.5px; color: var(--on-green-2); margin: 16px 0 0; max-width: 34em; }

  /* 商品ページモック */
  .mock-wrap { position: relative; }
  .mock { background: var(--surface); color: var(--ink); border-radius: 12px; box-shadow: var(--shadow); overflow: hidden; }
  .mock-bar { display: flex; align-items: center; gap: 8px; border-bottom: 1px solid var(--rule-soft); padding: 12px 16px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--rule); flex: none; }
  .mock-url {
    border: 1px solid var(--rule-soft); border-radius: 999px; margin-left: 6px;
    font-size: 12px; color: var(--muted); padding: 1px 12px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .mock-body { padding: 24px; }
  .mock-item { display: flex; gap: 16px; padding-bottom: 20px; border-bottom: 1px solid var(--rule-soft); }
  .mock-thumb {
    flex: none; width: 88px; height: 88px; border-radius: 8px;
    background-color: var(--thumb-bg);
    background-image: radial-gradient(circle, var(--rule) 1.4px, transparent 1.6px);
    background-size: 9px 9px;
    color: var(--thumb-ink); font-size: 12px; font-weight: 700;
    display: flex; align-items: center; justify-content: center; text-align: center;
  }
  .mock-name { font-family: var(--serif); font-size: 18px; font-weight: 700; color: var(--heading); margin: 2px 0 4px; }
  .mock-sub { font-size: 13px; color: var(--muted); margin: 0; line-height: 1.7; }
  .panel { margin-top: 20px; }
  .panel-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .panel-title { font-size: 13px; font-weight: 700; letter-spacing: .08em; color: var(--heading); }
  .badge { font-size: 11px; font-weight: 700; color: var(--badge-ink); background: var(--badge-bg); border-radius: 999px; padding: 2px 10px; white-space: nowrap; }
  .stars { color: var(--accent); font-size: 22px; letter-spacing: 3px; }
  .avg { font-size: 13px; color: var(--muted); margin-left: 10px; }
  .review { border-top: 1px solid var(--rule-soft); padding: 12px 0 2px; margin-top: 12px; }
  .review-who { font-size: 13px; font-weight: 700; }
  .review-stars { color: var(--accent); font-size: 14px; letter-spacing: 1px; margin-left: 8px; }
  .review p { font-size: 14px; margin: 3px 0 8px; line-height: 1.75; }
  .chips { font-size: 13px; }
  .chips span { border: 1px solid var(--rule-soft); border-radius: 999px; padding: 1px 10px; margin-right: 6px; }
  .mock-badge {
    position: absolute; top: -16px; right: 24px; z-index: 1;
    background: var(--accent); color: #173d2c; font-weight: 700; font-size: 14px;
    border-radius: 999px; padding: 6px 16px; box-shadow: 0 8px 20px rgba(0, 0, 0, .25);
    white-space: nowrap; margin: 0;
  }

  /* セクション共通 */
  section.block { padding: 88px 0; }
  section.block.alt { background: var(--surface); border-top: 1px solid var(--rule-soft); border-bottom: 1px solid var(--rule-soft); }
  h2 {
    font-family: var(--serif); font-size: clamp(24px, 4.6vw, 36px); font-weight: 600;
    line-height: 1.45; letter-spacing: .02em; color: var(--heading); margin: 0 0 16px;
    text-wrap: balance;
  }
  .section-lead { color: var(--ink-2); margin: 0 0 48px; max-width: 38em; word-break: auto-phrase; }

  /* 使い方: 線でつないだ3手順 */
  .steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 40px; position: relative; }
  .steps::before {
    content: ""; position: absolute; top: 13px; left: 4%; right: 4%;
    border-top: 2px solid var(--rule);
  }
  .step { position: relative; padding-top: 44px; }
  .step::before {
    content: "★"; position: absolute; top: 0; left: 0;
    width: 28px; height: 28px; border-radius: 50%;
    background: var(--accent); color: #173d2c; font-size: 14px;
    display: flex; align-items: center; justify-content: center;
  }
  .step h3 { font-size: 18px; margin: 0 0 8px; color: var(--heading); }
  .step p { margin: 0; color: var(--ink-2); font-size: 15px; word-break: auto-phrase; }

  /* できること: 主役の帯 + 定義リスト */
  .feature-hero {
    background: var(--green); color: var(--on-green); border-radius: 12px;
    padding: 40px; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 32px; align-items: center;
    margin-bottom: 16px;
  }
  .feature-hero h3 { font-family: var(--serif); font-size: 26px; margin: 0 0 8px; color: var(--on-green); }
  .feature-hero p { margin: 0; color: var(--on-green-2); max-width: 30em; word-break: auto-phrase; }
  .feature-hero .big-stars { font-size: 44px; letter-spacing: 6px; color: var(--accent); line-height: 1; white-space: nowrap; margin: 0; }
  .feature-list { margin: 0; }
  .feature-row {
    display: grid; grid-template-columns: 48px minmax(0, 240px) minmax(0, 1fr);
    gap: 8px 24px; align-items: baseline;
    padding: 24px 8px; border-bottom: 1px solid var(--rule-soft);
  }
  .feature-icon { color: var(--green-2); align-self: center; }
  @media (prefers-color-scheme: dark) { .feature-icon { color: #8fc7a5; } }
  .feature-icon svg { width: 26px; height: 26px; display: block; }
  .feature-row dt { font-weight: 700; font-size: 16.5px; color: var(--heading); word-break: auto-phrase; }
  .feature-row dd { margin: 0; color: var(--ink-2); font-size: 15px; word-break: auto-phrase; }

  /* 一覧カードの見本 */
  .list-demo { margin-top: 56px; }
  .list-demo h3 { font-size: 18px; color: var(--heading); margin: 0 0 8px; }
  .list-demo p { margin: 0 0 24px; color: var(--ink-2); font-size: 15px; word-break: auto-phrase; }
  .cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; }
  .card { background: var(--bg); border: 1px solid var(--rule-soft); border-radius: 12px; overflow: hidden; }
  .card-thumb {
    height: 110px; background-color: var(--thumb-bg);
    background-image: radial-gradient(circle, var(--rule) 1.4px, transparent 1.6px);
    background-size: 10px 10px;
    display: flex; align-items: center; justify-content: center;
    color: var(--thumb-ink); font-size: 12px; font-weight: 700;
  }
  .card-body { padding: 16px; }
  .card-name { font-weight: 700; font-size: 14.5px; margin: 0 0 6px; }
  .card-stars { color: var(--accent); font-size: 15px; letter-spacing: 2px; }
  .card-none { color: var(--muted); font-size: 13px; }

  /* 安心材料: 深緑の帯 */
  .safety-band { background: var(--green); color: var(--on-green); padding: 88px 0; }
  .safety-band h2 { color: var(--on-green); }
  .safety-band .section-lead { color: var(--on-green-2); }
  .safety-band a { color: var(--accent); }
  .safety { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 56px; }
  .safety li {
    display: flex; gap: 14px; padding: 20px 0;
    border-top: 1px solid rgba(246, 241, 231, .22);
    font-size: 15.5px; line-height: 1.85; word-break: auto-phrase;
  }
  .safety svg { flex: none; width: 22px; height: 22px; margin-top: 4px; color: var(--accent); }

  /* FAQ: 見出し列 + 開閉列 */
  .faq-grid { display: grid; grid-template-columns: minmax(0, 320px) minmax(0, 1fr); gap: 64px; align-items: start; }
  .faq-side { position: sticky; top: 104px; }
  .faq-side p { color: var(--ink-2); margin: 0; word-break: auto-phrase; }
  .faq details { border-bottom: 1px solid var(--rule-soft); }
  .faq details:first-child { border-top: 1px solid var(--rule-soft); }
  .faq summary {
    list-style: none; cursor: pointer; position: relative;
    font-weight: 700; font-size: 16.5px; color: var(--heading);
    min-height: 56px; display: flex; align-items: center;
    padding: 14px 44px 14px 4px; transition: color .18s ease;
  }
  .faq summary::-webkit-details-marker { display: none; }
  .faq summary::after {
    content: ""; position: absolute; right: 10px; top: 50%;
    width: 10px; height: 10px; margin-top: -8px;
    border-right: 2px solid var(--accent-ink); border-bottom: 2px solid var(--accent-ink);
    transform: rotate(45deg); transition: transform .2s var(--ease-out);
  }
  .faq details[open] summary::after { transform: rotate(225deg); margin-top: -3px; }
  .faq details p { margin: 0; padding: 0 44px 24px 4px; color: var(--ink-2); font-size: 15px; word-break: auto-phrase; }

  /* 下部CTA: 星のオレンジ */
  .bottom-cta { background: var(--accent); color: #173d2c; padding: 88px 0; text-align: center; }
  .bottom-cta .stars-row { font-size: 26px; letter-spacing: 8px; color: #173d2c; margin: 0 0 24px; line-height: 1; }
  .bottom-cta h2 { color: #173d2c; margin-bottom: 16px; }
  .bottom-cta p { margin: 0 auto 32px; max-width: 34em; font-size: 15.5px; word-break: auto-phrase; }
  .bottom-cta .cta { background: var(--green); color: var(--on-green); box-shadow: 0 12px 28px rgba(23, 61, 44, .35); }
  .bottom-cta .cta-note { color: #3d3410; margin-left: auto; margin-right: auto; }

  footer { background: var(--green); color: var(--on-green-2); padding: 48px 0 56px; font-size: 13.5px; }
  footer nav { display: flex; flex-wrap: wrap; gap: 4px 8px; margin-bottom: 20px; }
  footer nav a {
    color: var(--on-green); text-decoration: none; border-radius: 6px;
    display: inline-flex; align-items: center; min-height: 44px; padding: 0 10px;
    transition: background-color .18s ease; white-space: nowrap;
  }
  footer nav a:active { background: rgba(246, 241, 231, .16); }
  footer p { margin: 0; padding: 0 10px; max-width: 44em; }

  @media (hover: hover) and (pointer: fine) {
    header nav a:hover, footer nav a:hover { background: rgba(246, 241, 231, .12); }
    .cta:hover { transform: translateY(-1px); box-shadow: 0 16px 32px rgba(0, 0, 0, .32); }
    .bottom-cta .cta:hover { background: var(--green-hover); }
    .faq summary:hover { color: var(--green-2); }
  }
  @media (max-width: 900px) {
    .hero { padding: 56px 0 72px; }
    .hero-grid { grid-template-columns: minmax(0, 1fr); gap: 48px; }
    .faq-grid { grid-template-columns: minmax(0, 1fr); gap: 32px; }
    .faq-side { position: static; }
    .feature-hero { grid-template-columns: minmax(0, 1fr); gap: 20px; }
  }
  /* スマホ専用レイアウト (375px前後を基準に設計) */
  @media (max-width: 600px) {
    .wrap { padding: 0 18px; }
    .logo { font-size: 17px; }
    header nav { gap: 2px; font-size: 13px; }
    header nav a { padding: 0 9px; }
    .nav-faq { display: none; }
    .hero { padding: 40px 0 56px; }
    .hero-grid { gap: 40px; }
    .unofficial { font-size: 12.5px; margin-bottom: 20px; }
    h1 { line-height: 1.5; margin-bottom: 20px; }
    .hero-stars { font-size: 24px; letter-spacing: 5px; margin-bottom: 20px; }
    .lead { font-size: 16px; margin-bottom: 28px; }
    .cta { display: flex; width: 100%; min-height: 56px; padding: 14px 16px; }
    .mock-badge { top: -14px; right: 14px; font-size: 13px; padding: 5px 14px; }
    .mock-body { padding: 18px; }
    .mock-thumb { width: 64px; height: 64px; font-size: 11px; }
    .review-extra { display: none; }
    section.block, .safety-band, .bottom-cta { padding: 56px 0; }
    .section-lead { margin-bottom: 36px; }
    .steps { grid-template-columns: minmax(0, 1fr); gap: 0; }
    .steps::before { top: 4%; bottom: 4%; left: 13px; right: auto; border-top: none; border-left: 2px solid var(--rule); }
    .step { padding: 0 0 32px 48px; }
    .step:last-child { padding-bottom: 0; }
    .step h3 { margin-bottom: 4px; }
    .feature-hero { padding: 28px 24px; }
    .feature-hero h3 { font-size: 22px; }
    .feature-hero .big-stars { font-size: 34px; letter-spacing: 4px; }
    .feature-row { grid-template-columns: 40px minmax(0, 1fr); padding: 20px 4px; }
    .feature-row dd { grid-column: 2; }
    .cards { grid-template-columns: minmax(0, 1fr); gap: 14px; }
    .card { display: grid; grid-template-columns: 104px minmax(0, 1fr); }
    .card-thumb { height: auto; min-height: 96px; }
    .safety { grid-template-columns: minmax(0, 1fr); }
    .safety li { font-size: 15px; padding: 18px 0; }
    .faq summary { font-size: 15.5px; min-height: 54px; }
    .faq details p { padding-right: 4px; font-size: 14.5px; }
    footer nav a { padding: 0 8px; }
  }
  @media (prefers-reduced-motion: reduce) {
    html { scroll-behavior: auto; }
    a, .cta, .faq summary, .faq summary::after { transition: none; }
    .cta:hover, .cta:active { transform: none; }
  }
</style>
</head>
<body>
<header>
  <div class="wrap header-in">
    <a class="logo" href="/"><span class="star" aria-hidden="true">★</span>BOOTH<em>Review</em></a>
    <nav aria-label="ページ内リンク">
      <a href="#how">使い方</a>
      <a href="#faq" class="nav-faq">FAQ</a>
      <a href="/privacy">プライバシー</a>
    </nav>
  </div>
</header>

<div class="hero">
  <div class="wrap hero-grid">
    <div>
      <p class="unofficial"><span class="star" aria-hidden="true">★</span>BOOTHとは無関係の個人運営・第三者レビュー</p>
      <h1><span class="phrase">BOOTHの商品ページで、</span><br><span class="phrase">星評価とレビューが</span><br><span class="phrase">見える。</span></h1>
      <p class="hero-stars" aria-hidden="true">★★★★★</p>
      <p class="lead">BOOTHReviewはChrome拡張です。商品ページと一覧カードに、利用者の星評価とレビューを表示します。買う前に、使った人の声を確認できます。</p>
      <!-- ストア公開後にリンク先と文言を差し替える -->
      <a class="cta" href="https://chromewebstore.google.com/detail/plojdmedadikcmblfobdojambndigklc">Chromeウェブストアで追加する</a>
      <p class="cta-note">ストアからそのまま追加できます。ソースコードはGitHubで公開しています。</p>
    </div>
    <div class="mock-wrap">
      <p class="mock-badge" aria-hidden="true">★ レビュー表示中</p>
      <div class="mock" role="img" aria-label="商品ページの下に星評価とレビューのパネルが表示される様子の表示イメージ">
        <div class="mock-bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="mock-url">booth.pm/items/…</span></div>
        <div class="mock-body">
          <div class="mock-item">
            <div class="mock-thumb">商品画像</div>
            <div>
              <p class="mock-name">サンプル商品（架空）</p>
              <p class="mock-sub">商品ページを開くと、下にレビューが表示されます。</p>
            </div>
          </div>
          <div class="panel">
            <div class="panel-head"><span class="panel-title">BOOTHReview レビュー</span><span class="badge">表示イメージ</span></div>
            <p style="margin:8px 0 0"><span class="stars">★★★★★</span><span class="avg">平均評価</span></p>
            <div class="review">
              <span class="review-who">表示例A</span><span class="review-stars">★★★★☆</span>
              <p>ここにレビュー本文が表示されます。</p>
              <p class="chips"><span>👍</span><span>❤️</span></p>
            </div>
            <div class="review review-extra">
              <span class="review-who">表示例B</span><span class="review-stars">★★★★★</span>
              <p>スクリーンショットを付けて投稿することもできます。</p>
              <p class="chips"><span>🎉</span></p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>

<section class="block" id="how">
  <div class="wrap">
    <h2>使い方は、入れて開くだけ</h2>
    <p class="section-lead">設定は要りません。拡張を入れたら、いつもの商品ページにレビューが付きます。</p>
    <div class="steps">
      <div class="step">
        <h3>拡張を入れる</h3>
        <p>ChromeウェブストアからBOOTHReviewを追加します。</p>
      </div>
      <div class="step">
        <h3>BOOTHの商品ページを開く</h3>
        <p>商品ページにレビューパネルが、一覧カードに星バッジが表示されます。</p>
      </div>
      <div class="step">
        <h3>レビューを読む／書く</h3>
        <p>読むだけならログイン不要です。書くときはDiscordでログインします。</p>
      </div>
    </div>
  </div>
</section>

<section class="block alt" id="features">
  <div class="wrap">
    <h2>できること</h2>
    <p class="section-lead">レビューはこのサービスのサーバーに保存され、拡張の中だけで表示されます。</p>
    <div class="feature-hero">
      <div>
        <h3>星1〜5の評価</h3>
        <p>平均評価と件数を、オレンジの星5つで表示します。商品ページでも一覧でも、評価の有無が先に分かります。</p>
      </div>
      <p class="big-stars" aria-hidden="true">★★★★★</p>
    </div>
    <dl class="feature-list">
      <div class="feature-row">
        <span class="feature-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h7l9 9-7 7-9-9z"/><circle cx="8.5" cy="8.5" r="1.6"/></svg></span>
        <dt>一覧カードの星バッジ</dt>
        <dd>商品一覧でも、評価のある商品がひと目で分かります。</dd>
      </div>
      <div class="feature-row">
        <span class="feature-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M21 16l-5-5-9 9"/></svg></span>
        <dt>スクショ最大3枚</dt>
        <dd>レビューに画像を付けられます。送信前に自動で圧縮します。</dd>
      </div>
      <div class="feature-row">
        <span class="feature-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8"/><circle cx="9" cy="9.5" r=".6" fill="currentColor"/><circle cx="15" cy="9.5" r=".6" fill="currentColor"/></svg></span>
        <dt>絵文字リアクション</dt>
        <dd>👍 ❤️ 😂 など、レビューに気持ちを付けられます。</dd>
      </div>
      <div class="feature-row">
        <span class="feature-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="11" r="2"/><path d="M5.5 17c.6-1.4 1.7-2 3-2s2.4.6 3 2M14.5 9.5h4M14.5 13h4"/></svg></span>
        <dt>表示名の変更</dt>
        <dd>公開される名前は自分で決められます。いつでも変更・解除できます。</dd>
      </div>
      <div class="feature-row">
        <span class="feature-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></span>
        <dt>自分のレビューを管理</dt>
        <dd>自分のレビューは最上部に固定され、編集と削除ができます。</dd>
      </div>
      <div class="feature-row">
        <span class="feature-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h10M4 12h7M4 18h4"/><path d="M17 4v13M13.5 13.5L17 17l3.5-3.5"/></svg></span>
        <dt>評価順ソート</dt>
        <dd>新しい順と評価順を切り替えて読めます。</dd>
      </div>
      <div class="feature-row">
        <span class="feature-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg></span>
        <dt>未ログインでも閲覧可</dt>
        <dd>読むだけならアカウントは要りません。</dd>
      </div>
    </dl>

    <div class="list-demo">
      <h3>一覧でも、星が先に見える</h3>
      <p>商品一覧のカードに星バッジが付くので、開く前に評価の有無が分かります。下は表示イメージです。</p>
      <div class="cards" role="img" aria-label="一覧カードに星バッジが付く様子の表示イメージ">
        <div class="card">
          <div class="card-thumb">商品画像</div>
          <div class="card-body"><p class="card-name">サンプル商品A（架空）</p><span class="card-stars">★★★★★</span></div>
        </div>
        <div class="card">
          <div class="card-thumb">商品画像</div>
          <div class="card-body"><p class="card-name">サンプル商品B（架空）</p><span class="card-stars">★★★★☆</span></div>
        </div>
        <div class="card">
          <div class="card-thumb">商品画像</div>
          <div class="card-body"><p class="card-name">サンプル商品C（架空）</p><span class="card-none">まだ評価はありません</span></div>
        </div>
      </div>
    </div>
  </div>
</section>

<section class="safety-band" id="privacy-note">
  <div class="wrap">
    <h2>扱う情報は、最小限に</h2>
    <p class="section-lead">詳しくは<a href="/privacy">プライバシーポリシー</a>に書いています。要点はこの6つです。</p>
    <ul class="safety">
      <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg><span>投稿はDiscordログイン制です。取得するのはプロフィール（identify）のみで、メールアドレスは取得しません。</span></li>
      <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg><span>公開画面に出るのは表示名とアイコンだけです。Discordのユーザー名とIDは公開しません。</span></li>
      <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg><span>BOOTHのログイン情報や注文履歴には触りません。扱うのは商品IDとショップのサブドメインだけです。</span></li>
      <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg><span>レビューはこのサービスのサーバーにのみ保存し、BOOTH本体へは送信しません。</span></li>
      <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg><span>不適切なレビューは通報でき、通報が一定数に達すると自動で非表示になります。</span></li>
      <li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg><span>サーバーと拡張のソースコードはGitHubで公開しています。</span></li>
    </ul>
  </div>
</section>

<section class="block" id="faq">
  <div class="wrap faq-grid">
    <div class="faq-side">
      <h2>よくある質問</h2>
      <p>分からないことは、<a href="https://github.com/LUXDUM/BoothReview/issues">GitHub Issues</a>でも聞けます。</p>
    </div>
    <div class="faq">
      <details>
        <summary>BOOTHの公式機能ですか？</summary>
        <p>いいえ。BOOTHとは無関係の、個人が運営する第三者レビューです。BOOTH本体とは通信せず、レビューがBOOTH側に表示されることもありません。</p>
      </details>
      <details>
        <summary>無料で使えますか？</summary>
        <p>現在、利用料を取る仕組みはありません。個人運営のため、将来の扱いまで保証するものではありません。</p>
      </details>
      <details>
        <summary>ログインは必須ですか？</summary>
        <p>レビューを読むだけなら不要です。投稿・リアクション・通報にはDiscordアカウントでのログインが必要です。</p>
      </details>
      <details>
        <summary>どのブラウザで使えますか？</summary>
        <p>Chrome向けの拡張機能（Manifest V3）です。Chromeウェブストアで公開中です。他のブラウザでの動作は保証していません。</p>
      </details>
      <details>
        <summary>書いたレビューは消せますか？</summary>
        <p>消せます。ログインした状態で、拡張内からいつでも編集・削除できます。削除すると添付画像もサーバーから消えます。</p>
      </details>
      <details>
        <summary>問い合わせ先はどこですか？</summary>
        <p>GitHub Issues（<a href="https://github.com/LUXDUM/BoothReview/issues">LUXDUM/BoothReview</a>）へどうぞ。不具合の報告や要望もこちらで受け付けます。</p>
      </details>
    </div>
  </div>
</section>

<div class="bottom-cta">
  <div class="wrap">
    <p class="stars-row" aria-hidden="true">★★★★★</p>
    <h2>買う前に、使った人の声を。</h2>
    <p>BOOTHReviewはChromeウェブストアで公開中です。ソースコードはGitHubで公開しています。</p>
    <a class="cta" href="https://chromewebstore.google.com/detail/plojdmedadikcmblfobdojambndigklc">Chromeウェブストアで追加する</a>
    <p class="cta-note">リンク先は拡張のGitHubリポジトリです。</p>
  </div>
</div>

<footer>
  <div class="wrap">
    <nav aria-label="フッター">
      <a href="/privacy">プライバシーポリシー</a>
      <a href="https://github.com/LUXDUM/BoothReview">GitHub（サーバー）</a>
      <a href="https://github.com/LUXDUM/BoothReviewExtension">GitHub（拡張）</a>
    </nav>
    <p>BOOTHReviewはBOOTHとは無関係の個人運営・第三者レビューです。BOOTHの公式サービスではありません。</p>
  </div>
</footer>
</body>
</html>`;

/**
 * プライバシーポリシー (公開静的ページ)。
 * - 外部スクリプト/字体/画像なし・リンクのみ。XSS 要素は持たない (本文は全て静的固定文字列)
 */
const PRIVACY_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BOOTHReview プライバシーポリシー</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; background: #f5f6f8; color: #222; font-size: 14px; line-height: 1.7; }
  header { background: #173a5e; color: #fff; padding: 14px 20px; }
  header h1 { font-size: 16px; margin: 0; }
  main { max-width: 760px; margin: 0 auto; padding: 20px 16px 48px; }
  section { background: #fff; border: 1px solid #e2e5ea; border-radius: 10px; padding: 14px 18px; margin-bottom: 14px; }
  h2 { font-size: 14px; margin: 0 0 8px; color: #173a5e; }
  ul, p { margin: 6px 0; }
  li { margin: 2px 0; }
  code { background: #eef0f3; border-radius: 4px; padding: 0 4px; font-size: 12.5px; }
  .muted { color: #6b7280; font-size: 12px; }
  a { color: #0074c8; }
</style>
</head>
<body>
<header><h1>BOOTHReview プライバシーポリシー</h1></header>
<main>
  <p>本ページは、BOOTH (booth.pm) の商品ページ上に第三者レビューを表示・投稿できるブラウザ拡張「BOOTHReview」が通信するバックエンド (<code>reviews.luxdum.win</code>) の取扱いを説明します。</p>

  <section><h2>1. 扱う情報の範囲</h2>
    <ul>
      <li>本サービスは BOOTH とは無関係な、個人が運営する第三者レビューです。BOOTH 本体 (booth.pm) とは一切通信せず、BOOTH の商品情報を取得・保存しません (扱うのは商品/ショップの ID・サブドメインだけ)。</li>
      <li>レビュー本文・評価・添付画像は、本拡張のサーバー (<code>reviews.luxdum.win</code>) にのみ保存され、BOOTH へ送信されることはありません。</li>
      <li>投稿には Discord アカウントでのログインが必要です (閲覧は未ログインでも可能)。Discord から取得するのはユーザーID・ユーザー名・表示名・アバターのみで、メールアドレスは取得しません。</li>
    </ul>
  </section>

  <section><h2>2. 保存する情報</h2>
    <ul>
      <li><strong>Discord アカウント情報</strong>: ユーザーID・ユーザー名・表示名・アバターURL。レビューの作者表示に使います。投稿したレビューには表示名とアイコン (アバター) が表示されます。公開画面に出すのは表示名とアイコンだけで、Discord のユーザー名とユーザーIDは公開しません (管理画面でのみ確認します)。</li>
      <li><strong>カスタム表示名</strong>: 本人が設定した場合、その表示名を保存して公開画面の作者表示に使います。いつでも変更・解除でき、解除すると Discord の表示名に戻ります。</li>
      <li><strong>セッション</strong>: ログイン状態を保つトークンのハッシュ値と有効期限 (トークン自体は保存しません)。有効期限は発行から30日で、ログアウトすると失効します。</li>
      <li><strong>レビュー内容</strong>: 5段階評価 (1〜5)・本文。投稿日時 (UTC)。</li>
      <li><strong>スクリーンショット画像</strong>: レビューに画像を付けた場合、その画像ファイル (1件につき最大3枚、png / jpeg / webp、各5MBまで) をサーバーに保存し、公開中レビューの画像として配信します。画像は拡張側で自動的に圧縮してからサーバーへ送信します。個人が特定できる内容や、公開したくないものは付けないでください。</li>
      <li><strong>リアクション</strong>: レビューに付けた絵文字リアクションと、付けたユーザー。件数の表示と、付け外しの判定に使います。</li>
      <li><strong>ショップのサブドメイン</strong>: 投稿元 URL から採取した <code>xxx.booth.pm</code> のサブドメイン (ショップ単位の集計に使用)。</li>
      <li><strong>通報の記録</strong>: 通報されたレビューと通報したユーザー (重複通報の判定のみに使用)。</li>
      <li>ログイン制移行前の匿名レビューは、作者を「匿名ユーザー（旧）」として保持しています。</li>
    </ul>
  </section>

  <section><h2>3. 取得・保存しないもの</h2>
    <ul>
      <li><strong>IPアドレス</strong>: 悪用防止 (レート制限) のためにメモリ上で一時的に参照するのみで、データベースやログには保存しません。</li>
      <li>Discord のパスワードやメールアドレス、BOOTH のログイン情報や Cookie。</li>
      <li>デバッグ用ログにも IP やレビュー本文は出力しません (メソッド・パス・ステータス・処理時間のみ)。</li>
    </ul>
  </section>

  <section><h2>4. 外部サービス</h2>
    <ul>
      <li>ログイン時に Discord の OAuth 認証画面へ遷移します。認可はプロフィール取得 (identify) のみで、Discord 側の取扱いは Discord のプライバシーポリシーをご参照ください。</li>
      <li>本サービスへの通信は Cloudflare (Tunnel / CDN) 経由で受けています。Cloudflare 側ではこれらの技術情報の処理が行われます (詳細は Cloudflare のプライバシーポリシーをご参照ください)。</li>
    </ul>
  </section>

  <section><h2>5. 投稿のルール</h2>
    <ul>
      <li>有料アセットの中身 (テクスチャ・モデル・音声・同梱ファイルなど) を転載する投稿は禁止です。スクリーンショットに有料アセットの中身が写り込むものも含みます。</li>
      <li>他人への誹謗中傷、スパム、なりすまし、権利侵害、法令に違反する内容の投稿も禁止です。</li>
      <li>違反が確認されたレビューや、他の利用者からの通報が多いレビューは、自動または管理者の判断で非表示・削除することがあります。繰り返し違反する場合は投稿禁止 (BAN) の対象になります。</li>
    </ul>
  </section>

  <section><h2>6. 削除・非表示・投稿禁止</h2>
    <ul>
      <li>自分のレビューは、ログインした状態でいつでも拡張内から削除できます。レビューを削除すると、添付画像もあわせてサーバーから削除します。編集で画像だけを外すこともでき、外した画像はサーバーから削除します。</li>
      <li>表示名は拡張内からいつでも変更・解除できます。ログアウトするとセッションは失効します。保存されているアカウント情報自体の削除を希望する場合は、下記のお問い合わせ先へご連絡ください。</li>
      <li>レビューが非表示になっている間は、添付画像も配信されません。管理者が削除したレビューの画像も削除します。</li>
      <li>他の利用者からの通報が一定数に達したレビューは自動で非表示になり、管理者が確認します。</li>
      <li>悪質な投稿者に対しては、ユーザー単位で「投稿禁止 (BAN)」を登録することがあります (新規投稿・編集・通報・リアクションができなくなります)。解除の問い合わせは下記の連絡先へ。</li>
      <li>削除済みのレビューは論理削除のためデータベースと日次バックアップ内に一定期間残ります。</li>
    </ul>
  </section>

  <section><h2>7. お問い合わせ</h2>
    <ul>
      <li>GitHub Issues: <a href="https://github.com/LUXDUM/BoothReview/issues" rel="noopener">https://github.com/LUXDUM/BoothReview/issues</a></li>
      <li>ソースコードは公開しています (サーバー: <a href="https://github.com/LUXDUM/BoothReview" rel="noopener">LUXDUM/BoothReview</a> / 拡張: <a href="https://github.com/LUXDUM/BoothReviewExtension" rel="noopener">LUXDUM/BoothReviewExtension</a>)。</li>
    </ul>
  </section>

  <p class="muted">最終更新: 2026-12-22</p>
</main>
</body>
</html>`;
