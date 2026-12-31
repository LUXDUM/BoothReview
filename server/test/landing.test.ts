import { beforeAll, describe, expect, it } from "vitest";
import { createApp, type AppDeps } from "../src/routes/http.js";
import { parseConfig } from "../src/config.js";
import { createMemoryRepository } from "./helpers/memory-repo.js";
import { createRateLimiter } from "../src/lib/rate-limit.js";
import { silentLogger } from "./helpers/logger.js";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  const config = parseConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://test:test@localhost:5432/test",
    ADMIN_TOKEN: "test-admin-token-0123456789abcdef",
  });
  const deps: AppDeps = {
    config,
    repo: createMemoryRepository(),
    limiter: createRateLimiter(),
    logger: silentLogger,
  };
  app = createApp(deps);
});

describe("GET /", () => {
  it("returns the landing page (200, ja, no external resources)", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain(
      "<title>BOOTHReview — BOOTH商品ページに星評価とレビューを表示するChrome拡張</title>",
    );
    // 見出しは改行位置制御のため phrase span で分割されている
    expect(html.replace(/<[^>]+>/g, "")).toContain(
      "BOOTHの商品ページで、星評価とレビューが見える。",
    );
    // 外部スクリプト・外部フォント・外部画像・トラッカー無し (リンクのみ可)
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/@import|url\(\s*https?:/i);
    expect(html).not.toMatch(/https?:\/\/[^"]*track|analytics/i);
  });

  it("states it is unofficial and personally operated", async () => {
    const html = await (await app.request("/")).text();
    expect(html).toContain("BOOTHとは無関係の個人運営・第三者レビュー");
    expect(html).toContain("BOOTHの公式サービスではありません");
    // モックは表示イメージと分かる形で、実在のレビューに見せない
    expect(html).toContain("表示イメージ");
    expect(html).toContain("サンプル商品（架空）");
  });

  it("has the store-pending CTA, how-to, features, safety and FAQ", async () => {
    const html = await (await app.request("/")).text();
    // 審査通過済みのためCTAはストア掲載ページへリンクする
    expect(html).toContain("Chromeウェブストアで追加する");
    expect(html).toContain("https://chromewebstore.google.com/detail/plojdmedadikcmblfobdojambndigklc");
    expect(html).not.toContain("審査中");
    expect(html).not.toContain("申請中");
    expect(html).toContain("https://github.com/LUXDUM/BoothReviewExtension");
    // 機能アイコンはインラインSVG、ダークモード対応
    expect(html).toContain("<svg");
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("prefers-reduced-motion: reduce");
    // 使い方3手順
    expect(html).toContain("拡張を入れる");
    expect(html).toContain("BOOTHの商品ページを開く");
    expect(html).toContain("レビューを読む／書く");
    // 機能
    expect(html).toContain("星1〜5の評価");
    expect(html).toContain("一覧カードの星バッジ");
    expect(html).toContain("スクショ最大3枚");
    expect(html).toContain("絵文字リアクション");
    expect(html).toContain("未ログインでも閲覧可");
    // 安心材料とプライバシーへのリンク
    expect(html).toContain("メールアドレスは取得しません");
    expect(html).toContain("Discordのユーザー名とIDは公開しません");
    expect(html).toContain("BOOTH本体へは送信しません");
    expect(html).toContain('href="/privacy"');
    // FAQ (details) と問い合わせ先
    expect(html).toContain("<details>");
    expect(html).toContain("BOOTHの公式機能ですか？");
    expect(html).toContain("https://github.com/LUXDUM/BoothReview/issues");
  });

  it("does not require auth and is not a JSON error body", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const type = res.headers.get("content-type") ?? "";
    expect(type).not.toContain("application/json");
  });
});
