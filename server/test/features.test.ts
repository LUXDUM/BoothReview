import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createRateLimiter } from "../src/lib/rate-limit.js";
import { createApp } from "../src/routes/http.js";
import { loginAs, postReview, setupApp, TEST_ENV } from "./helpers/auth.js";
import { silentLogger } from "./helpers/logger.js";
import { createMemoryRepository } from "./helpers/memory-repo.js";

const ADMIN = { authorization: `Bearer ${TEST_ENV.ADMIN_TOKEN}` };

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50,
]);

let ctx: ReturnType<typeof setupApp>;
let app: ReturnType<typeof setupApp>["app"];
let imageDir: string;
let A: Awaited<ReturnType<typeof loginAs>>;
let B: Awaited<ReturnType<typeof loginAs>>;
let C: Awaited<ReturnType<typeof loginAs>>;

beforeEach(async () => {
  imageDir = await fsp.mkdtemp(path.join(os.tmpdir(), "boothreview-images-"));
  ctx = setupApp({
    IMAGE_DIR: imageDir,
    RATE_LIMIT_POST_PER_IP_PER_HOUR: "100",
    RATE_LIMIT_POST_PER_IP_PER_5MIN: "100",
    RATE_LIMIT_POST_PER_USER_PER_HOUR: "100",
    RATE_LIMIT_LIST_PER_IP_PER_MINUTE: "1000",
    RATE_LIMIT_MINE_PER_IP_PER_MINUTE: "1000",
    RATE_LIMIT_REPORT_PER_IP_PER_HOUR: "100",
    RATE_LIMIT_REPORT_PER_USER_PER_HOUR: "100",
  });
  app = ctx.app;
  A = await loginAs(ctx.repo, "1001", "alice");
  B = await loginAs(ctx.repo, "1002", "bob");
  C = await loginAs(ctx.repo, "1003", "carol");
});

afterEach(async () => {
  await fsp.rm(imageDir, { recursive: true, force: true });
});

async function imageFiles(): Promise<string[]> {
  try {
    return (await fsp.readdir(imageDir)).sort();
  } catch {
    return [];
  }
}

type TestImage = { bytes: Uint8Array; name: string; type: string };

function multipart(
  fields: Record<string, string>,
  image?: TestImage | TestImage[],
): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const images = image === undefined ? [] : Array.isArray(image) ? image : [image];
  for (const img of images) {
    form.append("image", new Blob([img.bytes as BlobPart], { type: img.type }), img.name);
  }
  return form;
}

describe("表示名の変更 (PATCH /v1/me)", () => {
  it("設定・解除ができ、公開表示にも反映される", async () => {
    const posted = await postReview(app, A.headers, 100, {
      rating: 5,
      body: "とても良い商品でした",
    });
    expect(posted.status).toBe(201);

    const set = await app.request("/v1/me", {
      method: "PATCH",
      headers: { "content-type": "application/json", ...A.headers },
      body: JSON.stringify({ displayName: "  新しい名前  " }),
    });
    expect(set.status).toBe(200);
    const setData = await set.json();
    expect(setData.user).toEqual({
      id: A.user.id,
      displayName: "新しい名前",
      avatarUrl: null,
      customDisplayName: "新しい名前",
    });

    const list = await (await app.request("/v1/items/100/reviews")).json();
    expect(list.reviews[0].author).toEqual({ displayName: "新しい名前", avatarUrl: null });

    // Discord 側の表示名が変わっても、カスタム表示名は上書きされない
    await ctx.repo.upsertUser({
      discordId: "1001",
      username: "alice2",
      displayName: "Discordの新しい名前",
      avatarUrl: null,
    });
    const me = await (await app.request("/v1/me", { headers: A.headers })).json();
    expect(me.user.displayName).toBe("新しい名前");
    expect(me.user.customDisplayName).toBe("新しい名前");

    // 空文字で解除すると Discord 表示名に戻る
    const cleared = await app.request("/v1/me", {
      method: "PATCH",
      headers: { "content-type": "application/json", ...A.headers },
      body: JSON.stringify({ displayName: "   " }),
    });
    expect((await cleared.json()).user).toMatchObject({
      displayName: "Discordの新しい名前",
      customDisplayName: null,
    });

    // null でも解除できる
    await app.request("/v1/me", {
      method: "PATCH",
      headers: { "content-type": "application/json", ...A.headers },
      body: JSON.stringify({ displayName: "一時的な名前" }),
    });
    const clearedByNull = await app.request("/v1/me", {
      method: "PATCH",
      headers: { "content-type": "application/json", ...A.headers },
      body: JSON.stringify({ displayName: null }),
    });
    expect((await clearedByNull.json()).user.customDisplayName).toBeNull();
  });

  it("32文字超・型違い・未指定は400、未認証は401", async () => {
    const patch = (body: unknown, headers: Record<string, string> = A.headers) =>
      app.request("/v1/me", {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    expect((await patch({ displayName: "あ".repeat(32) })).status).toBe(200);
    expect((await patch({ displayName: "あ".repeat(33) })).status).toBe(400);
    expect((await patch({ displayName: 123 })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ displayName: "名前" }, {})).status).toBe(401);
  });

  it("公開APIと本人向けuserにusername・discordIdが出ず、管理APIには出る", async () => {
    const posted = await postReview(app, A.headers, 101, {
      rating: 4,
      body: "秘匿確認用のレビューです",
    });
    const postedText = await posted.text();
    expect(postedText).not.toContain('"username"');
    expect(postedText).not.toContain('"discordId"');
    expect(postedText).not.toContain("1001");

    const meText = await (await app.request("/v1/me", { headers: A.headers })).text();
    expect(meText).not.toContain('"username"');
    expect(meText).not.toContain('"discordId"');

    const admin = await (
      await app.request("/v1/admin/reviews", { headers: ADMIN })
    ).json();
    expect(admin.reviews[0].author.username).toBe("alice");
    expect(admin.reviews[0].author.discordId).toBe("1001");
  });
});

describe("1文字投稿", () => {
  it("既定値が1で、1文字の本文を投稿できる", async () => {
    expect(parseConfig({ ...TEST_ENV }).minBodyLen).toBe(1);
    expect(parseConfig({ ...TEST_ENV }).imageDir).toBe("./data/images");
    const res = await postReview(app, A.headers, 200, { rating: 5, body: "良" });
    expect(res.status).toBe(201);
    expect((await res.json()).review.body).toBe("良");
    const empty = await postReview(app, B.headers, 200, { rating: 5, body: "   " });
    expect(empty.status).toBe(400);
  });
});

describe("評価ソート", () => {
  it("newest / rating_desc / rating_asc で並び、同評価内は新しい順", async () => {
    const D = await loginAs(ctx.repo, "1004", "dave");
    const ids: number[] = [];
    for (const [user, rating, body] of [
      [A, 3, "評価ソート確認その1です"],
      [B, 5, "評価ソート確認その2です"],
      [C, 5, "評価ソート確認その3です"],
      [D, 1, "評価ソート確認その4です"],
    ] as const) {
      const res = await postReview(app, user.headers, 300, {
        rating,
        body,
        shop: "sortshop",
      });
      ids.push((await res.json()).review.id);
    }
    const [a, b, c, d] = ids;
    const listIds = async (url: string) =>
      ((await (await app.request(url)).json()).reviews as Array<{ id: number }>).map(
        (r) => r.id,
      );

    expect(await listIds("/v1/items/300/reviews")).toEqual([d, c, b, a]);
    expect(await listIds("/v1/items/300/reviews?sort=newest")).toEqual([d, c, b, a]);
    expect(await listIds("/v1/items/300/reviews?sort=rating_desc")).toEqual([c, b, a, d]);
    expect(await listIds("/v1/items/300/reviews?sort=rating_asc")).toEqual([d, a, c, b]);
    expect(await listIds("/v1/shops/sortshop/reviews?sort=rating_desc")).toEqual([
      c,
      b,
      a,
      d,
    ]);
    expect(await listIds("/v1/shops/sortshop/reviews?sort=rating_asc")).toEqual([
      d,
      a,
      c,
      b,
    ]);
    expect((await app.request("/v1/items/300/reviews?sort=oldest")).status).toBe(400);
    expect((await app.request("/v1/shops/sortshop/reviews?sort=oldest")).status).toBe(400);
  });
});

describe("絵文字リアクション", () => {
  it("トグル・複数絵文字・任意認証のreacted判定が動く", async () => {
    const posted = await postReview(app, A.headers, 400, {
      rating: 5,
      body: "リアクション確認用の本文です",
      shop: "reactshop",
    });
    const reviewId = (await posted.json()).review.id as number;
    const react = (headers: Record<string, string>, emoji: string) =>
      app.request(`/v1/reviews/${reviewId}/reactions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ emoji }),
      });

    expect((await react({}, "👍")).status).toBe(401);
    expect((await react(B.headers, "🔥")).status).toBe(400);
    expect((await react(B.headers, "👍")).status).toBe(200);
    await react(C.headers, "👍");
    const both = await (await react(C.headers, "🎉")).json();
    // 許可セット順 (👍 が 🎉 より先) で、count>0 のものだけ返る
    expect(both.reactions).toEqual([
      { emoji: "👍", count: 2, reacted: true },
      { emoji: "🎉", count: 1, reacted: true },
    ]);

    // 未認証・無効トークンでも一覧は200で reacted=false
    const anon = await (await app.request("/v1/items/400/reviews")).json();
    expect(anon.reviews[0].reactions).toEqual([
      { emoji: "👍", count: 2, reacted: false },
      { emoji: "🎉", count: 1, reacted: false },
    ]);
    const invalid = await app.request("/v1/items/400/reviews", {
      headers: { authorization: "Bearer invalid-token" },
    });
    expect(invalid.status).toBe(200);
    expect((await invalid.json()).reviews[0].reactions[0].reacted).toBe(false);
    expect(invalid.headers.get("cache-control")).toContain("private");

    // 有効トークンでは自分の reacted が立つ
    const asB = await (
      await app.request("/v1/items/400/reviews", { headers: B.headers })
    ).json();
    expect(asB.reviews[0].reactions).toEqual([
      { emoji: "👍", count: 2, reacted: true },
      { emoji: "🎉", count: 1, reacted: false },
    ]);

    // mine / me/reviews / ショップ一覧にも reactions が付く
    const mine = await (
      await app.request("/v1/items/400/mine", { headers: A.headers })
    ).json();
    expect(mine.review.reactions).toHaveLength(2);
    const meReviews = await (
      await app.request("/v1/me/reviews", { headers: A.headers })
    ).json();
    expect(meReviews.reviews[0].reactions).toHaveLength(2);
    const shop = await (await app.request("/v1/shops/reactshop/reviews")).json();
    expect(shop.reviews[0].reactions).toHaveLength(2);

    // 同じ絵文字をもう一度送ると外れる
    const toggledOff = await (await react(B.headers, "👍")).json();
    expect(toggledOff.reactions).toEqual([
      { emoji: "👍", count: 1, reacted: false },
      { emoji: "🎉", count: 1, reacted: false },
    ]);
  });

  it("存在しない・非公開レビューは404、BAN中は403", async () => {
    const posted = await postReview(app, A.headers, 401, {
      rating: 5,
      body: "リアクション対象のレビューです",
    });
    const reviewId = (await posted.json()).review.id as number;
    const react = (id: number, headers: Record<string, string>) =>
      app.request(`/v1/reviews/${id}/reactions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ emoji: "❤️" }),
      });

    expect((await react(999999, B.headers)).status).toBe(404);

    await app.request(`/v1/admin/reviews/${reviewId}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "hidden" }),
    });
    expect((await react(reviewId, B.headers)).status).toBe(404);
    await app.request(`/v1/admin/reviews/${reviewId}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "published" }),
    });

    // B を BAN する (B 自身のレビュー経由)
    const bPosted = await postReview(app, B.headers, 402, {
      rating: 1,
      body: "BAN対象になるレビューです",
    });
    const bReviewId = (await bPosted.json()).review.id as number;
    await app.request("/v1/admin/blocks", {
      method: "POST",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ reviewId: bReviewId }),
    });
    expect((await react(reviewId, B.headers)).status).toBe(403);
    // BAN されていないユーザーは付けられる
    expect((await react(reviewId, C.headers)).status).toBe(200);
  });
});

describe("スクリーンショット", () => {
  it("multipart投稿・配信・追加・個別削除・全削除でファイルが残らない", async () => {
    // Content-Type の申告が違ってもマジックバイトで判定する
    const posted = await app.request("/v1/items/500/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart(
        { rating: "5", body: "画像付きレビューです", shop: "imgshop" },
        { bytes: PNG, name: "shot.txt", type: "text/plain" },
      ),
    });
    expect(posted.status).toBe(201);
    const review = (await posted.json()).review;
    expect(review.images).toHaveLength(1);
    expect(review.images[0].url).toMatch(/^\/v1\/images\/\d+$/);
    expect(review.imageUrls).toEqual([review.images[0].url]);
    expect(review).not.toHaveProperty("imageUrl");
    expect(review.reactions).toEqual([]);
    expect(await imageFiles()).toHaveLength(1);
    const pngUrl = review.imageUrls[0] as string;

    const image = await app.request(pngUrl);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toContain("public");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);
    const etag = image.headers.get("etag");
    expect(etag).toBeTruthy();
    const cached = await app.request(pngUrl, {
      headers: { "if-none-match": etag! },
    });
    expect(cached.status).toBe(304);

    // 他人は追加できず、ファイルも増えない
    const forbidden = await app.request(`/v1/reviews/${review.id}`, {
      method: "PATCH",
      headers: B.headers,
      body: multipart({}, { bytes: JPEG, name: "x.jpg", type: "image/jpeg" }),
    });
    expect(forbidden.status).toBe(403);
    expect(await imageFiles()).toHaveLength(1);

    // keepImageIds 無しで画像を送ると、既存を保持したまま後ろに追加される
    const appended = await app.request(`/v1/reviews/${review.id}`, {
      method: "PATCH",
      headers: A.headers,
      body: multipart({}, { bytes: JPEG, name: "x.jpg", type: "image/jpeg" }),
    });
    expect(appended.status).toBe(200);
    const appendedReview = (await appended.json()).review;
    expect(appendedReview.images.map((i: { id: number }) => i.id)).toEqual([
      review.images[0].id,
      expect.any(Number),
    ]);
    expect(await imageFiles()).toHaveLength(2);
    const jpegUrl = appendedReview.imageUrls[1] as string;
    expect((await app.request(jpegUrl)).headers.get("content-type")).toBe("image/jpeg");

    // keepImageIds で1枚だけ残すと、外れた画像のファイルが消えて配信も止まる
    const kept = await app.request(`/v1/reviews/${review.id}`, {
      method: "PATCH",
      headers: A.headers,
      body: multipart({ keepImageIds: String(review.images[0].id) }),
    });
    expect(kept.status).toBe(200);
    expect((await kept.json()).review.imageUrls).toEqual([pngUrl]);
    expect(await imageFiles()).toHaveLength(1);
    expect((await app.request(jpegUrl)).status).toBe(404);
    expect((await app.request(pngUrl)).status).toBe(200);

    // keepImageIds が空文字なら全削除
    const cleared = await app.request(`/v1/reviews/${review.id}`, {
      method: "PATCH",
      headers: A.headers,
      body: multipart({ keepImageIds: "" }),
    });
    expect(cleared.status).toBe(200);
    const clearedReview = (await cleared.json()).review;
    expect(clearedReview.images).toEqual([]);
    expect(clearedReview.imageUrls).toEqual([]);
    expect(await imageFiles()).toHaveLength(0);
    expect((await app.request(pngUrl)).status).toBe(404);

    // 旧 removeImage は廃止。JSON PATCH では画像を変更できない
    const legacy = await app.request(`/v1/reviews/${review.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...A.headers },
      body: JSON.stringify({ removeImage: true }),
    });
    expect(legacy.status).toBe(400);

    // 再投稿 (更新経路) で画像を付け、画像指定の無い再投稿では維持され、
    // 画像付き再投稿では既存が全て差し替わる
    const repost = await app.request("/v1/items/500/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart(
        { rating: "4", body: "再投稿で画像を付け直しました" },
        { bytes: WEBP, name: "x.webp", type: "image/webp" },
      ),
    });
    expect(repost.status).toBe(200);
    const repostReview = (await repost.json()).review;
    expect(repostReview.images).toHaveLength(1);
    const webpUrl = repostReview.imageUrls[0] as string;
    expect((await app.request(webpUrl)).headers.get("content-type")).toBe("image/webp");

    const jsonRepost = await postReview(app, A.headers, 500, {
      rating: 4,
      body: "JSON再投稿でも画像は残ります",
    });
    expect((await jsonRepost.json()).review.imageUrls).toEqual([webpUrl]);
    expect(await imageFiles()).toHaveLength(1);

    const multipartRepost = await app.request("/v1/items/500/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart({ rating: "4", body: "画像なしmultipart再投稿でも残ります" }),
    });
    expect((await multipartRepost.json()).review.imageUrls).toEqual([webpUrl]);
    expect(await imageFiles()).toHaveLength(1);

    const replaced = await app.request("/v1/items/500/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart({ rating: "4", body: "再投稿で画像を差し替えました" }, [
        { bytes: PNG, name: "a.png", type: "image/png" },
        { bytes: JPEG, name: "b.jpg", type: "image/jpeg" },
      ]),
    });
    const replacedReview = (await replaced.json()).review;
    expect(replacedReview.images).toHaveLength(2);
    expect(replacedReview.imageUrls).not.toContain(webpUrl);
    expect(await imageFiles()).toHaveLength(2);
    expect((await app.request(webpUrl)).status).toBe(404);
  });

  it("形式・サイズ・枚数違反を弾き、ファイルを残さない", async () => {
    const bad = await app.request("/v1/items/501/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart(
        { rating: "5", body: "画像形式が違うレビューです" },
        { bytes: new Uint8Array([1, 2, 3, 4]), name: "x.png", type: "image/png" },
      ),
    });
    expect(bad.status).toBe(400);
    expect(await imageFiles()).toHaveLength(0);

    // 複数枚のうち1枚でも形式違反なら全体を弾く
    const badAmongMany = await app.request("/v1/items/501/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart({ rating: "5", body: "混ざった画像形式のレビューです" }, [
        { bytes: PNG, name: "a.png", type: "image/png" },
        { bytes: new Uint8Array([1, 2, 3, 4]), name: "b.png", type: "image/png" },
      ]),
    });
    expect(badAmongMany.status).toBe(400);
    expect(await imageFiles()).toHaveLength(0);

    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    const tooBig = await app.request("/v1/items/501/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart(
        { rating: "5", body: "画像が大きすぎるレビューです" },
        { bytes: big, name: "big.png", type: "image/png" },
      ),
    });
    expect(tooBig.status).toBe(413);
    expect(await imageFiles()).toHaveLength(0);

    // 4枚は400
    const four = await app.request("/v1/items/501/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart(
        { rating: "5", body: "画像が多すぎるレビューです" },
        [PNG, JPEG, WEBP, PNG].map((bytes, i) => ({
          bytes,
          name: `x${i}.png`,
          type: "image/png",
        })),
      ),
    });
    expect(four.status).toBe(400);
    expect(await imageFiles()).toHaveLength(0);
  });

  it("非公開では配信されず、本人削除・管理削除で全ファイルが消える", async () => {
    const posted = await app.request("/v1/items/502/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart({ rating: "5", body: "非公開確認用の画像レビューです" }, [
        { bytes: PNG, name: "a.png", type: "image/png" },
        { bytes: JPEG, name: "b.jpg", type: "image/jpeg" },
      ]),
    });
    const review = (await posted.json()).review;
    expect(review.imageUrls).toHaveLength(2);

    await app.request(`/v1/admin/reviews/${review.id}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "hidden" }),
    });
    for (const url of review.imageUrls) {
      expect((await app.request(url)).status).toBe(404);
    }
    expect(await imageFiles()).toHaveLength(2);
    await app.request(`/v1/admin/reviews/${review.id}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "published" }),
    });
    for (const url of review.imageUrls) {
      expect((await app.request(url)).status).toBe(200);
    }

    // 本人削除でファイルも全て消える
    const deleted = await app.request(`/v1/reviews/${review.id}`, {
      method: "DELETE",
      headers: A.headers,
    });
    expect(deleted.status).toBe(200);
    expect(await imageFiles()).toHaveLength(0);
    for (const url of review.imageUrls) {
      expect((await app.request(url)).status).toBe(404);
    }

    // 管理削除でもファイルが全て消える
    const postedB = await app.request("/v1/items/503/reviews", {
      method: "POST",
      headers: B.headers,
      body: multipart({ rating: "2", body: "管理削除確認用の画像レビューです" }, [
        { bytes: PNG, name: "a.png", type: "image/png" },
        { bytes: PNG, name: "b.png", type: "image/png" },
        { bytes: PNG, name: "c.png", type: "image/png" },
      ]),
    });
    const reviewB = (await postedB.json()).review;
    expect(await imageFiles()).toHaveLength(3);
    const adminDeleted = await app.request(`/v1/admin/reviews/${reviewB.id}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "deleted" }),
    });
    const adminDeletedReview = (await adminDeleted.json()).review;
    expect(adminDeletedReview.images).toEqual([]);
    expect(adminDeletedReview.imageUrls).toEqual([]);
    expect(await imageFiles()).toHaveLength(0);
    for (const url of reviewB.imageUrls) {
      expect((await app.request(url)).status).toBe(404);
    }
  });

  it("画像が無いレビューは images / imageUrls が空で、存在しない画像は404", async () => {
    const posted = await postReview(app, A.headers, 504, {
      rating: 3,
      body: "画像なしのレビューです",
    });
    const review = (await posted.json()).review;
    expect(review.images).toEqual([]);
    expect(review.imageUrls).toEqual([]);
    expect((await app.request("/v1/images/999999")).status).toBe(404);
    expect((await app.request("/v1/images/abc")).status).toBe(400);
  });
});

describe("画像3枚まで", () => {
  it("3枚投稿でき、順序と形式が保たれる", async () => {
    const posted = await app.request("/v1/items/510/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart({ rating: "5", body: "画像3枚のレビューです" }, [
        { bytes: PNG, name: "a.png", type: "image/png" },
        { bytes: JPEG, name: "b.jpg", type: "image/jpeg" },
        { bytes: WEBP, name: "c.webp", type: "image/webp" },
      ]),
    });
    expect(posted.status).toBe(201);
    const review = (await posted.json()).review;
    expect(review.images).toHaveLength(3);
    expect(new Set(review.imageUrls).size).toBe(3);
    expect(review.imageUrls).toEqual(
      review.images.map((i: { url: string }) => i.url),
    );
    const types = await Promise.all(
      review.imageUrls.map(
        async (url: string) => (await app.request(url)).headers.get("content-type"),
      ),
    );
    expect(types).toEqual(["image/png", "image/jpeg", "image/webp"]);
    expect(await imageFiles()).toHaveLength(3);

    // 一覧・mine・me/reviews でも同じ形で返る
    const list = await (await app.request("/v1/items/510/reviews")).json();
    expect(list.reviews[0].images).toEqual(review.images);
    const mine = await (
      await app.request("/v1/items/510/mine", { headers: A.headers })
    ).json();
    expect(mine.review.imageUrls).toEqual(review.imageUrls);
  });

  it("編集で保持＋新規が3枚を超えると400、keepImageIdsの検証も効く", async () => {
    const posted = await app.request("/v1/items/511/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart({ rating: "5", body: "編集上限確認用のレビューです" }, [
        { bytes: PNG, name: "a.png", type: "image/png" },
        { bytes: PNG, name: "b.png", type: "image/png" },
        { bytes: PNG, name: "c.png", type: "image/png" },
      ]),
    });
    const review = (await posted.json()).review;
    const [id1, id2, id3] = review.images.map((i: { id: number }) => i.id) as number[];
    const patch = (fields: Record<string, string>, withImage = false) =>
      app.request(`/v1/reviews/${review.id}`, {
        method: "PATCH",
        headers: A.headers,
        body: multipart(
          fields,
          withImage
            ? { bytes: JPEG, name: "new.jpg", type: "image/jpeg" }
            : undefined,
        ),
      });

    // 保持3枚＋新規1枚は400で、ファイルも増えない
    expect((await patch({ keepImageIds: `${id1},${id2},${id3}` }, true)).status).toBe(400);
    // keepImageIds 無し (全保持) ＋新規1枚も400
    expect((await patch({}, true)).status).toBe(400);
    expect(await imageFiles()).toHaveLength(3);

    // 他のレビューの画像ID・存在しないID・形式違いは400
    expect((await patch({ keepImageIds: "999999" })).status).toBe(400);
    expect((await patch({ keepImageIds: "abc" })).status).toBe(400);
    expect((await patch({ keepImageIds: `${id1},,${id2}` })).status).toBe(400);
    expect(await imageFiles()).toHaveLength(3);

    // 保持2枚＋新規1枚は通り、新規は末尾に付く。
    // keepImageIds の並びが逆でも、保持分は元の表示順を保つ
    const ok = await patch({ keepImageIds: `${id3},${id1}` }, true);
    expect(ok.status).toBe(200);
    const okReview = (await ok.json()).review;
    expect(okReview.images).toHaveLength(3);
    expect(okReview.images[0].id).toBe(id1);
    expect(okReview.images[1].id).toBe(id3);
    expect(okReview.images[2].id).not.toBe(id2);
    expect(await imageFiles()).toHaveLength(3);
    // 外れた id2 のURLは404
    expect((await app.request(`/v1/images/${id2}`)).status).toBe(404);
  });
});

describe("自分のレビューの先頭固定 (myReview)", () => {
  it("ログイン中は myReview に分離され、reviews / total から除かれる", async () => {
    const postedA = await app.request("/v1/items/600/reviews", {
      method: "POST",
      headers: A.headers,
      body: multipart(
        { rating: "5", body: "自分のレビューです" },
        { bytes: PNG, name: "a.png", type: "image/png" },
      ),
    });
    const aId = (await postedA.json()).review.id as number;
    const bId = (
      await (await postReview(app, B.headers, 600, { rating: 1, body: "他人のレビューその1です" })).json()
    ).review.id as number;
    const cId = (
      await (await postReview(app, C.headers, 600, { rating: 3, body: "他人のレビューその2です" })).json()
    ).review.id as number;
    const D = await loginAs(ctx.repo, "1004", "dave");

    // 未ログイン・無効トークン・自分のレビューが無いユーザーは myReview: null で全件返る
    for (const headers of [{}, { authorization: "Bearer invalid-token" }, D.headers]) {
      const res = await app.request("/v1/items/600/reviews", { headers });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.myReview).toBeNull();
      expect(data.reviews.map((r: { id: number }) => r.id)).toEqual([cId, bId, aId]);
      expect(data.total).toBe(3);
    }

    // ログイン中は自分の分が除かれ、どのページでも myReview が返る
    const page1 = await (
      await app.request("/v1/items/600/reviews?perPage=1&page=1", { headers: A.headers })
    ).json();
    expect(page1.myReview.id).toBe(aId);
    expect(page1.myReview.images).toHaveLength(1);
    expect(page1.reviews.map((r: { id: number }) => r.id)).toEqual([cId]);
    expect(page1.total).toBe(2);
    expect(page1.totalPages).toBe(2);

    const page2 = await (
      await app.request("/v1/items/600/reviews?perPage=1&page=2", { headers: A.headers })
    ).json();
    expect(page2.myReview.id).toBe(aId);
    expect(page2.reviews.map((r: { id: number }) => r.id)).toEqual([bId]);
    expect(page2.total).toBe(2);

    const page3 = await (
      await app.request("/v1/items/600/reviews?perPage=1&page=3", { headers: A.headers })
    ).json();
    expect(page3.myReview.id).toBe(aId);
    expect(page3.reviews).toEqual([]);
    expect(page3.total).toBe(2);

    // 評価ソートでも自分の分だけが除かれる
    const sorted = await (
      await app.request("/v1/items/600/reviews?sort=rating_desc", { headers: B.headers })
    ).json();
    expect(sorted.myReview.id).toBe(bId);
    expect(sorted.reviews.map((r: { id: number }) => r.id)).toEqual([aId, cId]);
    expect(sorted.total).toBe(2);

    // 自分のレビューが非表示なら myReview は null (一覧にも出ない)
    await app.request(`/v1/admin/reviews/${aId}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "hidden" }),
    });
    const hidden = await (
      await app.request("/v1/items/600/reviews", { headers: A.headers })
    ).json();
    expect(hidden.myReview).toBeNull();
    expect(hidden.reviews.map((r: { id: number }) => r.id)).toEqual([cId, bId]);
    expect(hidden.total).toBe(2);
    await app.request(`/v1/admin/reviews/${aId}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "published" }),
    });

    // 自分のレビューを削除したら myReview は null
    await app.request(`/v1/reviews/${bId}`, { method: "DELETE", headers: B.headers });
    const deleted = await (
      await app.request("/v1/items/600/reviews", { headers: B.headers })
    ).json();
    expect(deleted.myReview).toBeNull();
    expect(deleted.reviews.map((r: { id: number }) => r.id)).toEqual([cId, aId]);
    expect(deleted.total).toBe(2);
  });

  it("ショップ別一覧は従来どおりで、自分のレビューも一覧に含まれる", async () => {
    const aId = (
      await (
        await postReview(app, A.headers, 601, {
          rating: 5,
          body: "ショップ一覧の自分のレビューです",
          shop: "myshop",
        })
      ).json()
    ).review.id as number;
    await postReview(app, B.headers, 602, {
      rating: 4,
      body: "ショップ一覧の他人のレビューです",
      shop: "myshop",
    });
    const data = await (
      await app.request("/v1/shops/myshop/reviews", { headers: A.headers })
    ).json();
    expect(data).not.toHaveProperty("myReview");
    expect(data.reviews.map((r: { id: number }) => r.id)).toContain(aId);
    expect(data.total).toBe(2);
  });

  it("旧匿名レビューは除外されずに一覧へ残る", async () => {
    const repo = createMemoryRepository({
      reviews: [
        {
          id: 1,
          itemId: 700,
          shop: null,
          userId: null,
          authorHash: "a".repeat(64),
          rating: 4,
          body: "旧匿名レビューです",
          status: "published",
          hiddenReason: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    });
    const app2 = createApp({
      config: parseConfig({ ...TEST_ENV, IMAGE_DIR: imageDir }),
      repo,
      limiter: createRateLimiter(),
      logger: silentLogger,
    });
    const me = await loginAs(repo, "2001", "me");
    const mine = await repo.upsertReview({
      itemId: 700,
      userId: me.user.id,
      rating: 5,
      body: "自分のレビューです",
    });
    const data = await (
      await app2.request("/v1/items/700/reviews", { headers: me.headers })
    ).json();
    expect(data.myReview.id).toBe(mine.review.id);
    expect(data.reviews.map((r: { id: number }) => r.id)).toEqual([1]);
    expect(data.reviews[0].author.displayName).toBe("匿名ユーザー（旧）");
    expect(data.total).toBe(1);
  });
});
