import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** ETag 用の内容ハッシュ (先頭16桁) */
export function contentHash(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}

/** トークン比較。タイミング攻撃を避けるため定数時間比較を使う */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // 長さが違う場合は不定値比較でも必ず false を返す
    timingSafeEqual(Buffer.alloc(16), Buffer.alloc(16));
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** セッショントークン・ログインコード・OAuth state の保存用ハッシュ */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** 不透明なランダム値 (base64url)。セッショントークン等に使う */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
