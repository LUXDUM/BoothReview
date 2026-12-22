import { randomToken, sha256Hex } from "../../src/lib/hash.js";
import type { ReviewRepository, UserRecord } from "../../src/lib/repo.js";

/** テスト用: ユーザーを作ってセッションを張り、Bearer ヘッダを返す */
export async function loginAs(
  repo: ReviewRepository,
  discordId: string,
  username = `user_${discordId}`,
): Promise<{ user: UserRecord; token: string; headers: Record<string, string> }> {
  const user = await repo.upsertUser({
    discordId,
    username,
    displayName: username,
    avatarUrl: null,
  });
  const token = randomToken();
  await repo.createSession({
    tokenHash: sha256Hex(token),
    userId: user.id,
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  });
  return { user, token, headers: { authorization: `Bearer ${token}` } };
}

export const TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://u:p@localhost:5432/test",
  ADMIN_TOKEN: "unit-test-admin-token-0123456789",
} as const;

import { parseConfig } from "../../src/config.js";
import { createApp, type AppDeps } from "../../src/routes/http.js";
import { createRateLimiter } from "../../src/lib/rate-limit.js";
import { createMemoryRepository } from "./memory-repo.js";
import { silentLogger } from "./logger.js";
import type { DiscordClient } from "../../src/lib/discord.js";

/** テスト用アプリ一式。env で設定を上書きできる */
export function setupApp(
  env: Record<string, string> = {},
  discordClient?: DiscordClient,
): { app: ReturnType<typeof createApp>; deps: AppDeps; repo: ReviewRepository } {
  const config = parseConfig({ ...TEST_ENV, ...env });
  const repo = createMemoryRepository();
  const deps: AppDeps = {
    config,
    repo,
    limiter: createRateLimiter(),
    logger: silentLogger,
    ...(discordClient ? { discordClient } : {}),
  };
  return { app: createApp(deps), deps, repo };
}

/** ログイン済みユーザーでレビューを投稿する */
export async function postReview(
  app: ReturnType<typeof createApp>,
  headers: Record<string, string>,
  itemId: number,
  body: Record<string, unknown>,
): Promise<Response> {
  return app.request(`/v1/items/${itemId}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
