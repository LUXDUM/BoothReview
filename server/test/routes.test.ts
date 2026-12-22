import { beforeEach, describe, expect, it } from "vitest";
import { loginAs, postReview, setupApp } from "./helpers/auth.js";

const ADMIN = { authorization: "Bearer unit-test-admin-token-0123456789" };

let ctx: ReturnType<typeof setupApp>;
let app: ReturnType<typeof setupApp>["app"];
let A: Awaited<ReturnType<typeof loginAs>>;
let B: Awaited<ReturnType<typeof loginAs>>;
let C: Awaited<ReturnType<typeof loginAs>>;

beforeEach(async () => {
  ctx = setupApp({
    MIN_BODY_LEN: "10",
    REPORT_AUTOHIDE_THRESHOLD: "3",
    RATE_LIMIT_POST_PER_IP_PER_HOUR: "50",
    RATE_LIMIT_POST_PER_USER_PER_HOUR: "50",
    RATE_LIMIT_POST_PER_IP_PER_5MIN: "50",
    RATE_LIMIT_LIST_PER_IP_PER_MINUTE: "50",
    RATE_LIMIT_MINE_PER_IP_PER_MINUTE: "50",
    RATE_LIMIT_REPORT_PER_IP_PER_HOUR: "50",
  });
  app = ctx.app;
  A = await loginAs(ctx.repo, "1001", "alice");
  B = await loginAs(ctx.repo, "1002", "bob");
  C = await loginAs(ctx.repo, "1003", "carol");
});

describe("POST /v1/items/:id/reviews", () => {
  it("creates a review and returns 201 with author info", async () => {
    const res = await postReview(app, A.headers, 12345, {
      rating: 4,
      body: "素晴らしい商品でした",
    });
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.created).toBe(true);
    expect(data.review).toEqual({
      id: expect.any(Number),
      author: { displayName: "alice", avatarUrl: null },
      rating: 4,
      body: "素晴らしい商品でした",
      images: [],
      imageUrls: [],
      reactions: [],
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(JSON.stringify(data)).not.toContain("authorHash");
  });

  it("updates when the same user posts again (created=false)", async () => {
    await postReview(app, A.headers, 12345, { rating: 3, body: "まあまあの出来でした" });
    const res = await postReview(app, A.headers, 12345, {
      rating: 5,
      body: "あらためて見たら良かった",
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.created).toBe(false);
    expect(data.review.rating).toBe(5);
    expect(data.review.body).toBe("あらためて見たら良かった");
    // 別ユーザーは別レビューになる
    const other = await postReview(app, B.headers, 12345, {
      rating: 2,
      body: "自分には合わなかったです",
    });
    expect((await other.json()).created).toBe(true);
  });

  it("rejects invalid rating and short body", async () => {
    expect(
      (await postReview(app, A.headers, 12345, { rating: 6, body: "0123456789abc" })).status,
    ).toBe(400);
    expect(
      (await postReview(app, A.headers, 12345, { rating: 3, body: "short" })).status,
    ).toBe(400);
  });

  it("rate-limits new posts per user, but edits are unlimited", async () => {
    const limited = setupApp({ RATE_LIMIT_POST_PER_USER_PER_HOUR: "2" });
    const u = await loginAs(limited.repo, "2001", "limited");
    const post = (itemId: number) =>
      postReview(limited.app, u.headers, itemId, {
        rating: 3,
        body: `0123456789abc-${itemId}`,
      });
    await post(12345);
    // 同じ商品への再投稿は編集扱いで、連投制限にかからない
    expect((await post(12345)).status).toBe(200);
    expect((await post(12345)).status).toBe(200);
    expect((await post(22222)).status).toBe(201);
    const third = await post(33333);
    expect(third.status).toBe(429);
    expect(await third.text()).toContain("RATE_LIMITED");
  });

  it("returns unified error shape for validation failures", async () => {
    const res = await postReview(app, A.headers, 12345, { rating: 3 });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error.code).toBe("VALIDATION_ERROR");
    expect(typeof data.error.message).toBe("string");
  });
});

describe("ownership: edit / delete", () => {
  let reviewId: number;

  beforeEach(async () => {
    const res = await postReview(app, A.headers, 99, {
      rating: 5,
      body: "とても満足しています",
    });
    reviewId = (await res.json()).review.id;
  });

  it("PATCH by owner updates the review", async () => {
    const res = await app.request(`/v1/reviews/${reviewId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...A.headers },
      body: JSON.stringify({ rating: 2, body: "やはり気に入らない部分があった" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).review.rating).toBe(2);
  });

  it("PATCH by another user is forbidden (403)", async () => {
    const res = await app.request(`/v1/reviews/${reviewId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...B.headers },
      body: JSON.stringify({ rating: 1, body: "他人が勝手に書き換える" }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("FORBIDDEN");
  });

  it("DELETE by another user is forbidden (403)", async () => {
    const res = await app.request(`/v1/reviews/${reviewId}`, {
      method: "DELETE",
      headers: B.headers,
    });
    expect(res.status).toBe(403);
    const list = await (await app.request("/v1/items/99/reviews")).json();
    expect(list.total).toBe(1);
  });

  it("DELETE by owner logically deletes the review", async () => {
    const res = await app.request(`/v1/reviews/${reviewId}`, {
      method: "DELETE",
      headers: A.headers,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const list = await (await app.request("/v1/items/99/reviews")).json();
    expect(list.total).toBe(0);
  });

  it("DELETE unknown id returns 404", async () => {
    const res = await app.request("/v1/reviews/999999", {
      method: "DELETE",
      headers: A.headers,
    });
    expect(res.status).toBe(404);
  });

  it("GET mine returns the owner's review and null for others", async () => {
    const mine = await (
      await app.request("/v1/items/99/mine", { headers: A.headers })
    ).json();
    expect(mine.review.id).toBe(reviewId);
    const other = await (
      await app.request("/v1/items/99/mine", { headers: B.headers })
    ).json();
    expect(other.review).toBeNull();
    const none = await app.request("/v1/items/99/mine");
    expect(none.status).toBe(401);
  });
});

describe("list / summary", () => {
  it("returns empty list and null average for unknown item", async () => {
    expect(await (await app.request("/v1/items/1/summary")).json()).toEqual({
      count: 0,
      average: null,
    });
    const data = await (await app.request("/v1/items/1/reviews")).json();
    expect(data.total).toBe(0);
    expect(data.reviews).toEqual([]);
  });

  it("excludes hidden/deleted reviews from list and summary", async () => {
    const ids: number[] = [];
    for (const [user, rating] of [
      [A, 5],
      [B, 1],
      [C, 4],
    ] as const) {
      const res = await postReview(app, user.headers, 7, {
        rating,
        body: `review-${user.user.username}-0123456789`,
      });
      ids.push((await res.json()).review.id);
    }
    await app.request(`/v1/admin/reviews/${ids[0]}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "hidden" }),
    });
    const summary = await (await app.request("/v1/items/7/summary")).json();
    expect(summary.count).toBe(2);
    const list = await (await app.request("/v1/items/7/reviews")).json();
    expect(list.total).toBe(2);
    expect(list.totalPages).toBeGreaterThanOrEqual(1);
  });

  it("supports ETag / If-None-Match 304", async () => {
    await postReview(app, A.headers, 8, { rating: 4, body: "0123456789abcdef" });
    const first = await app.request("/v1/items/8/reviews");
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(first.headers.get("cache-control")).toContain("max-age=");
    const second = await app.request("/v1/items/8/reviews", {
      headers: { "if-none-match": etag! },
    });
    expect(second.status).toBe(304);
    const notMatch = await app.request("/v1/items/8/reviews", {
      headers: { "if-none-match": '"deadbeef"' },
    });
    expect(notMatch.status).toBe(200);
  });

  it("旧匿名レビューは「匿名ユーザー（旧）」として表示される", async () => {
    const legacy = setupApp();
    // 旧データを直接仕込む代わりに、userId なしレビューを持つ repo で確認する
    const { createMemoryRepository } = await import("./helpers/memory-repo.js");
    const repo = createMemoryRepository({
      reviews: [
        {
          id: 1,
          itemId: 42,
          shop: null,
          userId: null,
          authorHash: "a".repeat(64),
          rating: 4,
          body: "旧匿名レビューの本文です",
          status: "published",
          hiddenReason: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    });
    legacy.deps.repo = repo;
    const { createApp } = await import("../src/routes/http.js");
    const legacyApp = createApp(legacy.deps);
    const list = await (await legacyApp.request("/v1/items/42/reviews")).json();
    expect(list.reviews[0].author).toEqual({
      displayName: "匿名ユーザー（旧）",
      avatarUrl: null,
    });
    expect(JSON.stringify(list)).not.toContain("a".repeat(64));
  });
});

describe("reports", () => {
  const makeReview = async () => {
    const res = await postReview(app, B.headers, 55, {
      rating: 1,
      body: "まともな商品ではなかった",
    });
    return (await res.json()).review.id as number;
  };

  it("auto-hides after threshold reports", async () => {
    const id = await makeReview();
    const d = await loginAs(ctx.repo, "1004", "dave");
    for (const reporter of [A, C, d]) {
      const res = await app.request(`/v1/reviews/${id}/report`, {
        method: "POST",
        headers: reporter.headers,
      });
      expect(res.status).toBe(200);
    }
    const list = await (await app.request("/v1/items/55/reviews")).json();
    expect(list.total).toBe(0);
  });

  it("rejects duplicate report from the same user", async () => {
    const id = await makeReview();
    expect(
      (await app.request(`/v1/reviews/${id}/report`, { method: "POST", headers: A.headers }))
        .status,
    ).toBe(200);
    const res2 = await app.request(`/v1/reviews/${id}/report`, {
      method: "POST",
      headers: A.headers,
    });
    expect(res2.status).toBe(409);
    expect((await res2.json()).error.code).toBe("ALREADY_REPORTED");
  });

  it("自分のレビューは通報できない", async () => {
    const id = await makeReview();
    const res = await app.request(`/v1/reviews/${id}/report`, {
      method: "POST",
      headers: B.headers,
    });
    expect(res.status).toBe(403);
  });

  it("returns 404 for unknown review", async () => {
    const res = await app.request("/v1/reviews/424242/report", {
      method: "POST",
      headers: A.headers,
    });
    expect(res.status).toBe(404);
  });
});

describe("admin API", () => {
  it("requires admin token", async () => {
    const res = await app.request("/v1/admin/reviews");
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("UNAUTHORIZED");
  });

  it("lists reviews with report counts and can hide/restore/delete", async () => {
    const create = await postReview(app, A.headers, 31, {
      rating: 2,
      body: "少し気になる点があった",
      shop: "testshop",
    });
    const id = (await create.json()).review.id as number;

    const list = await app.request("/v1/admin/reviews?status=published", { headers: ADMIN });
    const listData = await list.json();
    expect(list.status).toBe(200);
    expect(listData.total).toBeGreaterThanOrEqual(1);
    expect(listData.reviews[0].reportCount).toBe(0);
    expect(listData.reviews[0].author.username).toBe("alice");
    expect(listData.reviews[0].shop).toBe("testshop");

    const patch = (status: string) =>
      app.request(`/v1/admin/reviews/${id}`, {
        method: "PATCH",
        headers: { ...ADMIN, "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
    const hide = await patch("hidden");
    expect(hide.status).toBe(200);
    expect((await hide.json()).review.hiddenReason).toBe("admin");
    expect((await (await patch("published")).json()).review.status).toBe("published");
    expect((await (await patch("deleted")).json()).review.status).toBe("deleted");
  });

  it("lists all reviews in time order (newest first) without any filter", async () => {
    const created: number[] = [];
    const posts = [
      { itemId: 771, user: A, rating: 5, body: "とても素晴らしい商品でした", shop: "testshop" },
      { itemId: 772, user: B, rating: 1, body: "残念な点が目立った商品でした", shop: undefined },
      { itemId: 773, user: C, rating: 3, body: "まあまあの出来栄えでした", shop: undefined },
    ];
    for (const p of posts) {
      const res = await postReview(app, p.user.headers, p.itemId, {
        rating: p.rating,
        body: p.body,
        shop: p.shop,
      });
      expect(res.status).toBe(201);
      created.push((await res.json()).review.id as number);
    }
    const res = await app.request("/v1/admin/reviews?page=1&perPage=50", { headers: ADMIN });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(created.length);
    const times = (data.reviews as Array<{ createdAt: string }>).map((r) => r.createdAt);
    expect(times).toEqual([...times].sort().reverse());
    const mine = data.reviews.filter((r: { id: number }) => created.includes(r.id));
    expect(mine).toHaveLength(created.length);
    expect(mine.find((r: { id: number }) => r.id === created[0])?.shop).toBe("testshop");
  });

  it("supports pagination over the full list", async () => {
    for (const p of [
      { itemId: 881, user: A },
      { itemId: 882, user: B },
      { itemId: 883, user: C },
    ]) {
      const res = await postReview(app, p.user.headers, p.itemId, {
        rating: 4,
        body: "動作確認用のレビューです",
      });
      expect(res.status).toBe(201);
    }
    const data = await (
      await app.request("/v1/admin/reviews?page=1&perPage=2", { headers: ADMIN })
    ).json();
    expect(data.perPage).toBe(2);
    expect(data.reviews).toHaveLength(2);
    expect(data.totalPages).toBe(2);
    const data2 = await (
      await app.request("/v1/admin/reviews?page=2&perPage=2", { headers: ADMIN })
    ).json();
    expect(data2.reviews).toHaveLength(1);
    const ids1 = data.reviews.map((r: { id: number }) => r.id);
    expect(data2.reviews.some((r: { id: number }) => ids1.includes(r.id))).toBe(false);
  });

  it("rejects unknown status value", async () => {
    const create = await postReview(app, A.headers, 31, { rating: 2, body: "0123456789xyzw" });
    const id = (await create.json()).review.id as number;
    const res = await app.request(`/v1/admin/reviews/${id}`, {
      method: "PATCH",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ status: "mystery" }),
    });
    expect(res.status).toBe(400);
  });
});
