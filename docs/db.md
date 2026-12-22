# DB 設計

PostgreSQL 16。マイグレーションは drizzle-kit (`server/drizzle/`) で管理し、API 起動時に自動適用される。
`0004_discord_oauth_login.sql` で匿名投稿から Discord ログイン制へ移行した (手書きマイグレーション)。

## テーブル

### `users`

Discord OAuth (scope=identify) でログインしたユーザー。メールアドレスは取得しない。

| カラム | 型 | 説明 |
|---|---|---|
| id | bigserial PK | |
| discord_id | text NOT NULL UNIQUE | Discord ユーザーID |
| username | text NOT NULL | Discord ユーザー名 |
| display_name | text NOT NULL | Discord 表示名 (global_name、無ければ username) |
| avatar_url | text NULL | アバター画像URL |
| created_at / updated_at / last_login_at | timestamptz | ログインのたびにプロフィールと last_login_at を更新 |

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
| body | text NOT NULL | CHECK (長さ 1..20000)。実運用上の上限は .env (`MIN_/MAX_BODY_LEN`) |
| status | text NOT NULL DEFAULT 'published' | CHECK (`published` / `hidden` / `deleted`)。**物理削除はしない** |
| hidden_reason | text NULL | `admin` / `auto_report` / NULL |
| created_at / updated_at | timestamptz | |

制約・インデックス:
- `UNIQUE (item_id, user_id) WHERE user_id IS NOT NULL` — 1つの商品につき 1ユーザーが投稿できるレビューは1件
- `UNIQUE (item_id, author_hash)` — 旧匿名レビュー用に残置
- `INDEX (item_id, status, created_at)` — 一覧クエリ用
- `INDEX (user_id, created_at)` — 自分のレビュー一覧用
- `INDEX (shop, status, created_at)` — ショップ一覧用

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

## 将来の画像添付 (今回未実装)

`reviews` 側に画像の列を持たせず、後から次のようなテーブルを追加するだけで拡張できる構造にしてある:

```sql
CREATE TABLE review_assets (
  id bigserial PRIMARY KEY,
  review_id bigint NOT NULL REFERENCES reviews(id),
  -- 後日決める (URL/フォーマット/サイズ など)
  created_at timestamptz NOT NULL DEFAULT now()
);
```

## マイグレーション

- スキーマ変更は `server/src/db/schema.ts` を編集 → `npm run db:generate`(server/ 内)で SQL を生成
- トリガー・CHECK・部分ユニークなど drizzle-kit が出力しないものは手書き SQL を追加している (`0001_review_checks_and_stats_trigger.sql`、`0004_discord_oauth_login.sql`)。手書き分は `meta/_journal.json` への登録が必要で、snapshot は持たない
- 適用は API コンテナ起動時 (drizzle `migrate()`)

## 保持方針 (個人情報)

- Discord から取得・保存するのはユーザーID・ユーザー名・表示名・アバターURLのみ。メールアドレスは取得しない
- セッショントークン・ログインコード・OAuth state はハッシュのみ保存する
- IP: 永続保存しない (レート制限のメモリカウンタのみ)
- 旧匿名レビューは作者を「匿名ユーザー（旧）」として保持する。旧ハッシュはAPIレスポンスに出さない
