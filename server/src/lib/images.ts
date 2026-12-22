import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";

/** レビュー画像1枚の上限 (5MB) */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** レビュー1件に添付できる画像の上限枚数 */
export const MAX_REVIEW_IMAGES = 3;

export type ImageType = "png" | "jpeg" | "webp";

const EXTENSION: Record<ImageType, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
};

export const IMAGE_CONTENT_TYPE: Record<ImageType, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/**
 * 画像形式をマジックバイトで判定する。
 * 申告された Content-Type やファイル名は信用しない。
 */
export function detectImageType(bytes: Uint8Array): ImageType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return "webp";
  }
  return null;
}

/**
 * DB に保存された相対パスを保存先ディレクトリ内の絶対パスへ解決する。
 * ファイル名だけを許可し、パストラバーサルになる値は null を返す。
 */
export function resolveImagePath(imageDir: string, relativePath: string): string | null {
  if (!relativePath || relativePath.includes("/") || relativePath.includes("\\")) return null;
  if (relativePath === "." || relativePath === "..") return null;
  const root = path.resolve(imageDir);
  const resolved = path.resolve(root, relativePath);
  if (path.dirname(resolved) !== root) return null;
  return resolved;
}

/** 推測困難なランダム名で保存し、DB に入れる相対パス (ファイル名) を返す */
export async function saveImage(
  imageDir: string,
  bytes: Uint8Array,
  type: ImageType,
): Promise<string> {
  await fsp.mkdir(imageDir, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    const name = `${randomBytes(24).toString("hex")}.${EXTENSION[type]}`;
    const fullPath = resolveImagePath(imageDir, name);
    if (!fullPath) continue;
    try {
      await fsp.writeFile(fullPath, bytes, { flag: "wx" });
      return name;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
  }
  throw new Error("failed to allocate image filename");
}

/** 画像ファイルを消す。既に無い場合や不正なパスは無視する */
export async function deleteImage(
  imageDir: string,
  relativePath: string | null | undefined,
): Promise<void> {
  if (!relativePath) return;
  const fullPath = resolveImagePath(imageDir, relativePath);
  if (!fullPath) return;
  try {
    await fsp.unlink(fullPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
