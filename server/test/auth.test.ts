import { describe, expect, it } from "vitest";
import { loginAs, postReview, setupApp } from "./helpers/auth.js";
import { DiscordAuthError, type DiscordClient } from "../src/lib/discord.js";
import { isAllowedExtensionRedirect } from "../src/routes/http.js";

const EXT_REDIRECT = "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/callback";

const fakeDiscord: DiscordClient = {
  async fetchProfile(code: string) {
    if (code !== "good-code") throw new DiscordAuthError("bad code");
    return {
      discordId: "123456789012345678",
      username: "takadan",
      displayName: "たかだん",
      avatarUrl: "https://cdn.discordapp.com/avatars/123456789012345678/abc.png",
    };
  },
};

function setupDiscordApp() {
  return setupApp(
    { DISCORD_CLIENT_ID: "client-id-123", DISCORD_CLIENT_SECRET: "client-secret-xyz" },
    fakeDiscord,
  );
}

/** start → callback まで進めてログインコードを取り出す */
async function loginCodeOf(app: ReturnType<typeof setupApp>["app"]): Promise<string> {
  const start = await app.request(
    `/auth/discord/start?redirect_uri=${encodeURIComponent(EXT_REDIRECT)}&state=ext-state-1`,
  );
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("location")!);
  const serverState = authorize.searchParams.get("state")!;
  const callback = await app.request(
    `/auth/discord/callback?code=good-code&state=${encodeURIComponent(serverState)}`,
  );
  expect(callback.status).toBe(302);
  const back = new URL(callback.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(EXT_REDIRECT);
  expect(back.searchParams.get("state")).toBe("ext-state-1");
  return back.searchParams.get("code")!;
}

describe("GET /auth/discord/start", () => {
  it("Discord未設定なら503で、サーバー自体は起動できる", async () => {
    const { app } = setupApp();
    const res = await app.request(
      `/auth/discord/start?redirect_uri=${encodeURIComponent(EXT_REDIRECT)}&state=s`,
    );
    expect(res.status).toBe(503);
    expect((await res.json()).error.message).toContain("DISCORD_CLIENT_ID");
    // 公開GETは未設定でも動く
    expect((await app.request("/v1/items/1/summary")).status).toBe(200);
  });

  it("Discord authorizeへ302し、scope=identifyのみ", async () => {
    const { app } = setupDiscordApp();
    const res = await app.request(
      `/auth/discord/start?redirect_uri=${encodeURIComponent(EXT_REDIRECT)}&state=ext-state-1`,
    );
    expect(res.status).toBe(302);
    const u = new URL(res.headers.get("location")!);
    expect(u.origin + u.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(u.searchParams.get("client_id")).toBe("client-id-123");
    expect(u.searchParams.get("scope")).toBe("identify");
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("redirect_uri")).toBe(
      "https://reviews.luxdum.win/auth/discord/callback",
    );
    expect(u.searchParams.get("state")).toBeTruthy();
    expect(u.searchParams.get("state")).not.toBe("ext-state-1");
  });

  it("chromiumapp.org以外のredirect_uriを拒否する", async () => {
    const { app } = setupDiscordApp();
    for (const bad of [
      "https://evil.example.com/callback",
      "http://abc.chromiumapp.org/callback",
      "https://user:pass@abc.chromiumapp.org/callback",
      "https://abc.chromiumapp.org:8443/callback",
      "https://chromiumapp.org/callback",
      "not-a-url",
    ]) {
      const res = await app.request(
        `/auth/discord/start?redirect_uri=${encodeURIComponent(bad)}&state=s`,
      );
      expect(res.status, bad).toBe(400);
    }
    expect(isAllowedExtensionRedirect(EXT_REDIRECT)).toBe(true);
  });

  it("stateなしは400", async () => {
    const { app } = setupDiscordApp();
    const res = await app.request(
      `/auth/discord/start?redirect_uri=${encodeURIComponent(EXT_REDIRECT)}`,
    );
    expect(res.status).toBe(400);
  });
});

describe("GET /auth/discord/callback + POST /v1/auth/exchange", () => {
  it("一連の流れでセッショントークンとユーザーが返る", async () => {
    const { app } = setupDiscordApp();
    const code = await loginCodeOf(app);
    const res = await app.request("/v1/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.token).toBeTruthy();
    expect(new Date(data.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(data.user).toEqual({
      id: expect.any(Number),
      discordId: "123456789012345678",
      username: "takadan",
      displayName: "たかだん",
      avatarUrl: "https://cdn.discordapp.com/avatars/123456789012345678/abc.png",
    });

    // コードは一回限り
    const again = await app.request("/v1/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(again.status).toBe(401);

    // トークンで /v1/me が引ける
    const me = await app.request("/v1/me", {
      headers: { authorization: `Bearer ${data.token}` },
    });
    expect(me.status).toBe(200);
    const meData = await me.json();
    expect(meData.user.username).toBe("takadan");
    expect(meData.stats).toEqual({ reviewCount: 0, averageRating: null });
  });

  it("state不正は400でリダイレクトしない", async () => {
    const { app } = setupDiscordApp();
    const res = await app.request("/auth/discord/callback?code=good-code&state=bogus");
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("stateは一回限り", async () => {
    const { app } = setupDiscordApp();
    const start = await app.request(
      `/auth/discord/start?redirect_uri=${encodeURIComponent(EXT_REDIRECT)}&state=ext-state-1`,
    );
    const serverState = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const first = await app.request(
      `/auth/discord/callback?code=good-code&state=${encodeURIComponent(serverState)}`,
    );
    expect(first.status).toBe(302);
    const second = await app.request(
      `/auth/discord/callback?code=good-code&state=${encodeURIComponent(serverState)}`,
    );
    expect(second.status).toBe(400);
  });

  it("Discord側エラーは拡張へerror付きで戻す", async () => {
    const { app } = setupDiscordApp();
    const start = await app.request(
      `/auth/discord/start?redirect_uri=${encodeURIComponent(EXT_REDIRECT)}&state=ext-state-1`,
    );
    const serverState = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const res = await app.request(
      `/auth/discord/callback?error=access_denied&state=${encodeURIComponent(serverState)}`,
    );
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("ext-state-1");
  });

  it("認可コード不正も拡張へerror付きで戻す", async () => {
    const { app } = setupDiscordApp();
    const start = await app.request(
      `/auth/discord/start?redirect_uri=${encodeURIComponent(EXT_REDIRECT)}&state=ext-state-1`,
    );
    const serverState = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const res = await app.request(
      `/auth/discord/callback?code=bad-code&state=${encodeURIComponent(serverState)}`,
    );
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe(
      "discord_auth_failed",
    );
  });

  it("再ログインでユーザーが重複しない", async () => {
    const { app } = setupDiscordApp();
    const exchange = async () => {
      const code = await loginCodeOf(app);
      const res = await app.request("/v1/auth/exchange", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      return (await res.json()).user.id as number;
    };
    expect(await exchange()).toBe(await exchange());
  });
});

describe("未ログインは閲覧のみ", () => {
  it("公開GETは未認証で可、投稿・編集・削除・通報・mine・meは401", async () => {
    const { app, repo } = setupApp();
    const a = await loginAs(repo, "1001", "alice");
    const posted = await postReview(app, a.headers, 100, {
      rating: 5,
      body: "とても良い商品でした",
    });
    const reviewId = (await posted.json()).review.id;

    expect((await app.request("/v1/items/100/reviews")).status).toBe(200);
    expect((await app.request("/v1/items/100/summary")).status).toBe(200);
    expect((await app.request("/v1/items/ratings?ids=100")).status).toBe(200);

    const post = await app.request("/v1/items/100/reviews", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rating: 1, body: "匿名で書きたいレビューです" }),
    });
    expect(post.status).toBe(401);
    expect(
      (
        await app.request(`/v1/reviews/${reviewId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ rating: 1 }),
        })
      ).status,
    ).toBe(401);
    expect(
      (await app.request(`/v1/reviews/${reviewId}`, { method: "DELETE" })).status,
    ).toBe(401);
    expect(
      (await app.request(`/v1/reviews/${reviewId}/report`, { method: "POST" })).status,
    ).toBe(401);
    expect((await app.request("/v1/items/100/mine")).status).toBe(401);
    expect((await app.request("/v1/me")).status).toBe(401);
    expect((await app.request("/v1/me/reviews")).status).toBe(401);
    // 旧匿名方式のヘッダでは通らない
    expect(
      (
        await app.request("/v1/items/100/mine", {
          headers: { "x-anon-id": "c9bf9e57-1685-4c89-bafb-ffb5c70f1f2d" },
        })
      ).status,
    ).toBe(401);
  });
});

describe("GET /v1/me, /v1/me/reviews, POST /v1/auth/logout", () => {
  it("プロフィール集計と自分のレビュー一覧を返す", async () => {
    const { app, repo } = setupApp();
    const a = await loginAs(repo, "1001", "alice");
    await postReview(app, a.headers, 100, { rating: 5, body: "とても良い商品でした", shop: "shopa" });
    await postReview(app, a.headers, 200, { rating: 3, body: "まあまあの商品でした" });

    const me = await (await app.request("/v1/me", { headers: a.headers })).json();
    expect(me.user.username).toBe("alice");
    expect(me.stats).toEqual({ reviewCount: 2, averageRating: 4 });

    const list = await (await app.request("/v1/me/reviews", { headers: a.headers })).json();
    expect(list.total).toBe(2);
    expect(list.reviews[0]).toMatchObject({ itemId: 200, status: "published" });
    expect(list.reviews[1]).toMatchObject({ itemId: 100, shop: "shopa", status: "published" });
  });

  it("ログアウトでセッションが失効する", async () => {
    const { app, repo } = setupApp();
    const a = await loginAs(repo, "1001", "alice");
    expect((await app.request("/v1/me", { headers: a.headers })).status).toBe(200);
    const out = await app.request("/v1/auth/logout", { method: "POST", headers: a.headers });
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ ok: true });
    expect((await app.request("/v1/me", { headers: a.headers })).status).toBe(401);
    // 未認証ログアウトも401
    expect((await app.request("/v1/auth/logout", { method: "POST" })).status).toBe(401);
  });
});

describe("旧匿名レビュー", () => {
  it("BANできず理由が返る", async () => {
    const { createMemoryRepository } = await import("./helpers/memory-repo.js");
    const { createApp } = await import("../src/routes/http.js");
    const ctx = setupApp();
    ctx.deps.repo = createMemoryRepository({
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
    const app = createApp(ctx.deps);
    const res = await app.request("/v1/admin/blocks", {
      method: "POST",
      headers: {
        authorization: "Bearer unit-test-admin-token-0123456789",
        "content-type": "application/json",
      },
      body: JSON.stringify({ reviewId: 1 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("旧匿名レビュー");
  });

  it("期限切れのログインコードとセッションは使えない", async () => {
    const { app, repo } = setupApp();
    const user = await repo.upsertUser({
      discordId: "1001",
      username: "alice",
      displayName: "alice",
      avatarUrl: null,
    });
    const { sha256Hex } = await import("../src/lib/hash.js");
    await repo.createLoginCode({
      codeHash: sha256Hex("expired-code"),
      userId: user.id,
      expiresAt: new Date(Date.now() - 1000),
    });
    const exchange = await app.request("/v1/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "expired-code" }),
    });
    expect(exchange.status).toBe(401);

    await repo.createSession({
      tokenHash: sha256Hex("expired-token"),
      userId: user.id,
      expiresAt: new Date(Date.now() - 1000),
    });
    const me = await app.request("/v1/me", {
      headers: { authorization: "Bearer expired-token" },
    });
    expect(me.status).toBe(401);
  });
});
