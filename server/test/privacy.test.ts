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
    DATABASE_URL: "postgres://localhost:5432/test",
    ADMIN_TOKEN: "unit-test-admin-token-0123456789",
  });
  const deps: AppDeps = {
    config,
    repo: createMemoryRepository(),
    limiter: createRateLimiter(),
    logger: silentLogger,
  };
  app = createApp(deps);
});

describe("GET /privacy", () => {
  it("returns the privacy policy page (200, ja, no external resources)", async () => {
    const res = await app.request("/privacy");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<title>BOOTHReview プライバシーポリシー</title>");
    expect(html).toContain("IPアドレス");
    expect(html).toContain("Discord");
    // 外部スクリプト・トラッカー無し
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/https?:\/\/[^"]*track|analytics/i);
  });

  it("covers posting rules, images, reactions, login scope and deletion", async () => {
    const html = await (await app.request("/privacy")).text();
    // 投稿禁止事項と自動非表示
    expect(html).toContain("有料アセットの中身");
    expect(html).toContain("誹謗中傷");
    expect(html).toContain("スパム");
    expect(html).toContain("通報が多いレビューは、自動または管理者の判断で非表示");
    // BOOTH へ送信されず、当サーバーにのみ保存
    expect(html).toContain("本拡張のサーバー");
    expect(html).toContain("BOOTH へ送信されることはありません");
    // 表示名とアイコンが表示され、Discord ID・ユーザー名は公開されない。表示名変更
    expect(html).toContain("表示名とアイコン (アバター) が表示されます");
    expect(html).toContain("Discord のユーザー名とユーザーIDは公開しません");
    expect(html).toContain("カスタム表示名");
    // スクリーンショット最大3枚・サーバー保存・自動圧縮・削除時に消去
    expect(html).toContain("最大3枚");
    expect(html).toContain("拡張側で自動的に圧縮してからサーバーへ送信します");
    expect(html).toContain("レビューを削除すると、添付画像もあわせてサーバーから削除します");
    // リアクション保存、identify のみ・メール取得なし、セッション、通報・BAN
    expect(html).toContain("絵文字リアクション");
    expect(html).toContain("プロフィール取得 (identify) のみ");
    expect(html).toContain("メールアドレスは取得しません");
    expect(html).toContain("セッション");
    expect(html).toContain("通報");
    expect(html).toContain("投稿禁止 (BAN)");
  });

  it("does not require auth and is not a JSON error body", async () => {
    const res = await app.request("/privacy");
    expect(res.status).toBe(200);
    const type = res.headers.get("content-type") ?? "";
    expect(type).not.toContain("application/json");
  });
});
