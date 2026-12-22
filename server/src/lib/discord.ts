/**
 * Discord OAuth2 (scope=identify) のクライアント。
 * テストでは AppDeps.discordClient で差し替えるため、通信はこの型の裏に閉じ込める。
 */
import type { DiscordProfileInput } from "./repo.js";

export type DiscordClient = {
  /** 認可コードをアクセストークンに交換し、プロフィールを取得する */
  fetchProfile(code: string): Promise<DiscordProfileInput>;
};

export type DiscordConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

const TOKEN_URL = "https://discord.com/api/oauth2/token";
const ME_URL = "https://discord.com/api/users/@me";
export const DISCORD_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";

/** Discord 通信の失敗 (認可コード不正・Discord 側エラー等) */
export class DiscordAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscordAuthError";
  }
}

type DiscordUserResponse = {
  id?: unknown;
  username?: unknown;
  global_name?: unknown;
  avatar?: unknown;
};

/** アバターURL。未設定なら Discord のデフォルトアバターを指す */
function avatarUrlOf(userId: string, avatar: unknown): string {
  if (typeof avatar === "string" && avatar.length > 0) {
    return `https://cdn.discordapp.com/avatars/${userId}/${avatar}.png`;
  }
  // デフォルトアバターはユーザーIDから決まる (Discord 公式の算出式)
  let index = 0;
  try {
    index = Number((BigInt(userId) >> 22n) % 6n);
  } catch {
    index = 0;
  }
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

export function createDiscordClient(
  config: DiscordConfig,
  fetchFn: typeof fetch = fetch,
): DiscordClient {
  return {
    async fetchProfile(code: string): Promise<DiscordProfileInput> {
      const tokenRes = await fetchFn(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "authorization_code",
          code,
          redirect_uri: config.redirectUri,
        }).toString(),
      });
      if (!tokenRes.ok) {
        throw new DiscordAuthError(`discord token exchange failed (HTTP ${tokenRes.status})`);
      }
      const tokenJson = (await tokenRes.json().catch(() => null)) as
        | { access_token?: unknown }
        | null;
      const accessToken = tokenJson?.access_token;
      if (typeof accessToken !== "string" || accessToken.length === 0) {
        throw new DiscordAuthError("discord token response has no access_token");
      }

      const meRes = await fetchFn(ME_URL, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (!meRes.ok) {
        throw new DiscordAuthError(`discord profile fetch failed (HTTP ${meRes.status})`);
      }
      const me = (await meRes.json().catch(() => null)) as DiscordUserResponse | null;
      if (!me || typeof me.id !== "string" || typeof me.username !== "string") {
        throw new DiscordAuthError("discord profile response is malformed");
      }
      const displayName =
        typeof me.global_name === "string" && me.global_name.length > 0
          ? me.global_name
          : me.username;
      return {
        discordId: me.id,
        username: me.username,
        displayName,
        avatarUrl: avatarUrlOf(me.id, me.avatar),
      };
    },
  };
}
