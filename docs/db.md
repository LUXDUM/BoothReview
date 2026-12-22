# DB 設計

PostgreSQL 16。マイグレーションは drizzle-kit (`server/drizzle/`) で管理し、API 起動時に自動適用される。
`0004_discord_oauth_login.sql` で匿名投稿から Discord ログイン制へ移行し、`0005_custom_name_reactions_images.sql` で表示名変更・絵文字リアクション・画像添付を追加し、`0006_review_images.sql` で添付画像を最大3枚にした (いずれも手書きマイグレーション)。

## テーブル

### `users`

Discord OAuth (scope=identify) でログインしたユーザー。メールアドレスは取得しない。

| カラム | 型 | 説明 |
|---|---|---|
| id | bigserial PK | |
| discord_id | text NOT NULL UNIQUE | Discord ユーザーID |
| username | text NOT NULL | Discord ユーザー名 |
| display_name | text NOT NULL | Discord 表示名 (global_name、無ければ username) |
| custom_display_name | text NULL | 本人が設定した表示名 (1〜32文字、CHECK付き)。NULL なら Discord 表示名を使う |
| avatar_url | text NULL | アバター画像URL |
| created_at / updated_at / last_login_at | timestamptz | ログインのたびに Discord プロフィールと last_login_at を更新。custom_display_name は上書きしない |

### `sessions`

拡張へ渡す不透明トークンのセッション。トークン自体は保存せず SHA-256 ハッシュのみ。

| カラム | 型 | 説明 |
|---|---|---|
| id | bigserial PK | |
| token_hash | char(64) NOT NULL UNIQUE | セッショントークンの SHA-256 hex |
| user_id | bigint FK → users.id (ON DELETE CASCADE) | |
| expires_at | timestamptz NOT NULL | 発行から30日 |
| created_at | timestamptz | |

### `oauth_states` / `login_codes`

認可フローの一時データ。どちらも値自体は保存せず SHA-256 ハッシュのみで、一回限り消費される。

- `oauth_states`: `state_hash` UNIQUE、`redirect_uri` (拡張の chromiumapp.org)、`extension_state`、`expires_at` (10分)
- `login_codes`: `code_hash` UNIQUE、`user_id` FK、`expires_at` (5分)

### `reviews`

| カラム | 型 | 説明 |
|---|---|---|
| id | bigserial PK | |
| item_id | bigint NOT NULL | BOOTH 商品ID |
| shop | text NULL | 投稿元URLのショップサブドメイン |
| user_id | bigint NULL FK → users.id | 投稿ユーザー。旧匿名レビューは NULL |
| author_hash | char(64) NULL | 旧匿名レビューの匿名IDハッシュ。新規投稿では NULL。APIには出さない |
| rating | smallint NOT NULL | CHECK (1..5) |
| body | text NOT NULL | CHECK (長さ 1..20000)。実運用上の範囲は .env (`MIN_/MAX_BODY_LEN`、初期 1 / 2000) |
| status | text NOT NULL DEFAULT 'published' | CHECK (`published` / `hidden` / `deleted`)。**物理削除はしない** |
| hidden_reason | text NULL | `admin` / `auto_report` / NULL |
| created_at / updated_at | timestamptz | |

制約・インデックス:
- `UNIQUE (item_id, user_id) WHERE user_id IS NOT NULL` — 1つの商品につき 1ユーザーが投稿できるレビューは1件
- `UNIQUE (item_id, author_hash)` — 旧匿名レビュー用に残置
- `INDEX (item_id, status, created_at)` — 一覧クエリ用
- `INDEX (user_id, created_at)` — 自分のレビュー一覧用
- `INDEX (shop, status, created_at)` — ショップ一覧用

### `review_images`

レビューの添付画像。1件につき最大3枚で、枚数上限はアプリ側で検証する。表示順は `sort_order` 昇順。

| カラム | 型 | 説明 |
|---|---|---|
| id | bigserial PK | APIの `images[].id` / 画像URL (`/v1/images/<id>`) になる |
| review_id | bigint NOT NULL FK → reviews.id (ON DELETE CASCADE) | |
| path | text NOT NULL | 画像ファイルの相対パス (ファイル名)。実ファイルは `IMAGE_DIR` 配下。APIには出さない |
| sort_order | integer NOT NULL DEFAULT 0 | 表示順 (CHECK `>= 0`) |
| created_at | timestamptz | |

- `INDEX (review_id, sort_order)`
- `0006` で旧 `reviews.image_path` のデータを `sort_order=0` で移行してからカラムを落とす。実ファイルはそのまま使う
- レビュー行自体は物理削除しないため、論理削除 (deleted) のときはアプリ側でこの行とファイルを全て消す。非表示 (hidden) の間は行とファイルを残し、配信だけ止める

### `reports`

| カラム | 型 | 説明 |
|---|---|---|
| id | bigserial PK | |
| review_id | bigint FK → reviews.id | |
| reporter_user_id | bigint NULL FK → users.id | 通報ユーザー。旧匿名通報は NULL |
| reporter_hash | char(64) NULL | 旧匿名通報のハッシュ。新規通報では NULL |
| created_at | timestamptz | |

制約・インデックス:
- `UNIQUE (review_id, reporter_user_id) WHERE reporter_user_id IS NOT NULL`
- `UNIQUE (review_id, reporter_hash)` — 旧匿名通報用に残置
- `INDEX (review_id)`

### `author_blocks` (投稿禁止 / BAN)

| カラム | 型 | 説明 |
|---|---|---|
| id | bigserial PK | |
| user_id | bigint NULL FK → users.id (ON DELETE CASCADE) | BAN対象ユーザー。旧匿名BANは NULL |
| author_hash | char(64) NULL | 旧匿名BANのハッシュ。新規BANでは NULL |
| reason | text NULL | 例: `review:<id>` |
| created_at | timestamptz | |

- `UNIQUE (user_id) WHERE user_id IS NOT NULL`、`UNIQUE (author_hash) WHERE author_hash IS NOT NULL`
- 旧匿名レビューはBANできない (管理APIが理由を返して 400)

### `review_reactions`

絵文字リアクション。使える絵文字は 👍 ❤️ 😂 😮 😢 🎉 のみ (アプリ側と CHECK 制約の両方で検証)。

| カラム | 型 | 説明 |
|---|---|---|
| review_id | bigint FK → reviews.id (ON DELETE CASCADE) | |
| user_id | bigint FK → users.id (ON DELETE CASCADE) | |
| emoji | text NOT NULL | CHECK (許可絵文字のみ) |
| created_at | timestamptz | |

- 複合主キー `(review_id, user_id, emoji)` — 同じユーザーが同じ絵文字を重ねて付けられない
- `INDEX (user_id)`

### `review_stats`(集計テーブル)

| カラム | 型 |
|---|---|
| item_id | bigint PK |
| review_count | integer |
| rating_sum | integer |
| updated_at | timestamptz |

`reviews` の INSERT/UPDATE(rating・status)/DELETE のトリガー (`review_stats_maintain`) がメンテナンスするため、
`GET /v1/items/{id}/summary` は行数が増えても O(1)。再計算が必要になった場合のマニュアル:

```sql
INSERT INTO review_stats (item_id, review_count, rating_sum, updated_at)
SELECT item_id, COUNT(*), COALESCE(SUM(rating),0), now()
FROM reviews WHERE status = 'published'
GROUP BY item_id
ON CONFLICT (item_id) DO UPDATE
  SET review_count = EXCLUDED.review_count,
      rating_sum = EXCLUDED.rating_sum,
      updated_at = now();
```

## 添付画像のファイル

- 実ファイルは DB ではなく `IMAGE_DIR` (docker-compose では名前付きボリューム `review-images` を `/data/images` にマウント) に置く。ファイル名は推測困難なランダム名で、DB (`review_images.path`) には相対パス (ファイル名) だけを保存する
- 形式は png / jpeg / webp のみ、マジックバイトで判定する。1件に最大3枚、1枚あたり上限5MB
- 再投稿での差し替え、編集で保持対象から外れた画像、レビュー削除 (本人 / 管理) では、対象ファイルと `review_images` の行を全て削除し、孤児を残さない。画像指定の無い再投稿では既存画像を維持する。非表示 (hidden) の間は配信だけ止め、ファイルは残す
- DB の日次バックアップには画像ファイルは含まれない。ボリューム側も別に保全すること (docs/ops.md)

## マイグレーション

- スキーマ変更は `server/src/db/schema.ts` を編集 → `npm run db:generate`(server/ 内)で SQL を生成
- トリガー・CHECK・部分ユニークなど drizzle-kit が出力しないものは手書き SQL を追加している (`0001_review_checks_and_stats_trigger.sql`、`0004_discord_oauth_login.sql`、`0005_custom_name_reactions_images.sql`、`0006_review_images.sql`)。手書き分は `meta/_journal.json` への登録が必要で、snapshot は持たない (0004 / 0005 / 0006 の snapshot は無い)。`_journal.json` の `when` は前エントリより大きい値にする (小さいと適用済み環境で飛ばされる)
- 適用は API コンテナ起動時 (drizzle `migrate()`)

## 保持方針 (個人情報)

- Discord から取得・保存するのはユーザーID・ユーザー名・表示名・アバターURLのみ。メールアドレスは取得しない。公開APIに出すのは表示名 (カスタム表示名があればそちら) とアバターだけで、ユーザー名・ユーザーIDは管理APIでのみ出す
- カスタム表示名・リアクション・添付画像 (最大3枚) も保存する。添付画像は公開中レビューのものだけ配信し、削除時に行とファイルも消す
- セッショントークン・ログインコード・OAuth state はハッシュのみ保存する
- IP: 永続保存しない (レート制限のメモリカウンタのみ)
- 旧匿名レビューは作者を「匿名ユーザー（旧）」として保持する。旧ハッシュはAPIレスポンスに出さない
