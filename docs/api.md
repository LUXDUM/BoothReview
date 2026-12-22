# API 仕様

Base URL: Cloudflare Tunnel で公開した `https://<API_DOMAIN>` (docker-compose の `cloudflared` 経由)。

## 共通

- すべてのレスポンスは JSON (OAuth のリダイレクトと HTML ページを除く)。
- エラーは統一形式:
  ```json
  { "error": { "code": "VALIDATION_ERROR", "message": "..." } }
  ```
- ステータスコード:
  - `400 VALIDATION_ERROR` — 入力の型・範囲・文字数違反、不正JSON、本文過大(64KB超)
  - `401 UNAUTHORIZED` — 未ログイン・セッション失効、管理APIのトークン不正
  - `403 FORBIDDEN` — 他人のレビューへの編集/削除、自分のレビューの通報、BAN中ユーザーの投稿・編集・通報
  - `404 NOT_FOUND` — 存在しないレビュー/ルート
  - `409 CONFLICT` / `ALREADY_REPORTED` — 同一本文の連投、同一ユーザーの重複通報
  - `429 RATE_LIMITED` — レート制限超過(レスポンスヘッダに `Retry-After`)
  - `503 SERVICE_UNAVAILABLE` — Discord未設定時のログイン開始。`/healthz` のDB障害も503
- 公開GET (一覧・集計・ratings・ショップ) は未ログインで可。投稿・編集・削除・通報・mine・me はログイン必須。
- 一覧・集計は `ETag` と `Cache-Control: public, max-age=60` を返す。`If-None-Match` が一致すると `304`。
- 全リクエスト 64KB ボディ上限。

### 認証

投稿には Discord アカウントでのログインが必要。流れは次のとおり。

1. 拡張が `GET /auth/discord/start?redirect_uri=<https://<拡張ID>.chromiumapp.org/...>&state=<拡張側state>` を開く
2. サーバーが Discord の認可画面へリダイレクトする (scope は `identify` のみ)
3. Discord が `GET /auth/discord/callback` へ戻し、サーバーが一回限りログインコードを発行して拡張の `redirect_uri?code=<login_code>&state=<拡張側state>` へリダイレクトする
4. 拡張が `POST /v1/auth/exchange` でコードをセッショントークン (30日有効) に替える
5. 以降は `Authorization: Bearer <token>` を付ける

トークン・ログインコード・OAuth state はいずれも不透明なランダム値で、DBには SHA-256 ハッシュのみ保存する。ログインコードは5分、OAuth state は10分で失効し、どちらも一回限り。

レビューの作者表示は `author: { displayName, username, avatarUrl }` 形式。ログイン制移行前の旧匿名レビューは `displayName` が「匿名ユーザー（旧）」で、`username` / `avatarUrl` は `null`。

---

## GET `/healthz`

ヘルスチェック。DBの疎通を確認する。

```
200 { "status": "ok", "db": "ok" }
503 { "error": { "code": "INTERNAL_ERROR", ... } }
```

## GET `/auth/discord/start`

ログイン開始。Query: `redirect_uri` (必須。`https` かつホストが `.chromiumapp.org` で終わるもののみ許可。資格情報・ポート付きは拒否)、`state` (必須。拡張側で生成した値で、そのまま返す)。

- 成功: Discord 認可画面へ `302`
- `redirect_uri` / `state` 不正: `400`
- Discord未設定 (`DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` が空): `503` で理由を返す

## GET `/auth/discord/callback`

Discord からの戻り先。Query: `code` と `state` (サーバー生成分)。

- state 検証 (期限10分・一回限り) 後、Discord のトークン交換とプロフィール取得を行い、ユーザーを作成/更新する
- 成功: 拡張の `redirect_uri?code=<login_code>&state=<拡張側state>` へ `302`
- Discord側エラー・認可コード不正: 拡張の `redirect_uri?error=...&state=...` へ `302`
- state 不正・期限切れ: 戻し先が分からないため `400` JSON

## POST `/v1/auth/exchange`

ログインコードをセッショントークンに替える。Body: `{ "code": "<login_code>" }` (一回限り、期限5分)。

```json
{
  "token": "...",
  "expiresAt": "...",
  "user": { "id": 1, "discordId": "123...", "username": "takadan", "displayName": "たかだん", "avatarUrl": "https://..." }
}
```

コードが不正・期限切れ・使用済みなら `401`。

## POST `/v1/auth/logout`

Bearer 必須。セッションを失効させる。Response `{ "ok": true }`。

## GET `/v1/me`

Bearer 必須。自分のプロフィールと集計 (公開レビューのみ)。

```json
{ "user": { "id": 1, "discordId": "123...", "username": "takadan", "displayName": "たかだん", "avatarUrl": "https://..." },
  "stats": { "reviewCount": 12, "averageRating": 4.08 } }
```

レビュー0件のとき `averageRating` は `null`。未認証は `401`。

## GET `/v1/me/reviews`

Bearer 必須。自分のレビュー一覧 (全ステータス、新しい順)。Query: `page`、`perPage` (既定10 / 最大50)。

```json
{ "reviews": [{ "id": 1, "itemId": 123, "shop": "nico25", "status": "published",
                "author": { "displayName": "たかだん", "username": "takadan", "avatarUrl": "https://..." },
                "rating": 5, "body": "...", "createdAt": "...", "updatedAt": "..." }],
  "page": 1, "perPage": 10, "total": 1, "totalPages": 1 }
```

---

## GET `/v1/items/{itemId}/reviews`

公開中レビューの一覧(新しい順)。`status=published` のみ。未ログイン可。

Query:
- `page` — 1始まり (default 1)
- `perPage` — default 10 / max 50 (.env 変更可)

Response `200`:
```json
{
  "reviews": [
    { "id": 1, "author": { "displayName": "たかだん", "username": "takadan", "avatarUrl": "https://..." },
      "rating": 5, "body": "とても良かった", "createdAt": "...", "updatedAt": "..." }
  ],
  "page": 1, "perPage": 10, "total": 12, "totalPages": 2
}
```

## GET `/v1/items/ratings?ids=1,2,3`

一覧カード用の一括集計。最大50件。レビュー0件の商品は結果に含まれない。

```json
{ "ratings": { "1": { "count": 12, "average": 4.08 } } }
```

## GET `/v1/items/{itemId}/summary`

平均と件数。`review_stats` 集計テーブルから O(1)。

```json
{ "count": 12, "average": 4.08 }
```
レビュー0件のとき `{ "count": 0, "average": null }`。

## GET `/v1/shops/{shop}/summary`

ショップ集計 (例: `/v1/shops/nico25/summary`)。投稿時に URL から採取したサブドメイン付きの公開レビューのみ対象。

```json
{ "count": 2, "average": 4 }
```

> 旧データ (投稿時に shop を記録していないレビュー) は商品ページのみで扱い、ショップ集計には含まれない。

## GET `/v1/shops/{shop}/reviews`

ショップの公開レビュー一覧。`page` / `perPage` に対応。item 側の一覧と異なり、各レビューに元商品へのリンク用 `itemId` が付く。

## GET `/v1/items/{itemId}/mine`

自分のレビュー(非表示でも取得可能)。Bearer 必須 (未認証は `401`)。削除済みは `null` 扱い。

```json
{ "review": { "id": 1, "...": "..." } }
```

---

## POST `/v1/items/{itemId}/reviews`

投稿。Bearer 必須。同一 (item_id, ユーザー) が存在する場合は**更新**として扱う(JSON `created:false`、`200`)。新規は `201`。1商品1ユーザー1レビュー。

Body:
```json
{ "rating": 5, "body": "プレーンテキスト", "shop": "nico25" }
```

- `body`: 制御文字/ゼロ幅文字を除去した後、`MIN_BODY_LEN`(初期10)〜 `MAX_BODY_LEN`(初期2000)文字。URLは最大1個。同一本文の32分以内の連投は `409`
- `rating`: 1〜5 の整数
- `shop`: 任意。投稿元URLのショップサブドメイン (BOOTH ショップ集計用)。省略時は既存値を変更しない
- BAN中ユーザーは `403`

注意: 管理者/通報により非表示にされたレビューは再投稿で復活しない。削除済みからの再投稿は公開に戻る。

## PATCH `/v1/reviews/{id}`

編集。Bearer 必須で本人のみ。他人のレビュー → `403 FORBIDDEN`。存在しない → `404`。BAN中は `403`。

Body (どちらか最低1項目)：
```json
{ "rating": 3, "body": "...", "shop": "nico25" }
```

Response `{ "review": { ... } }`

## DELETE `/v1/reviews/{id}`

Bearer 必須で本人のみ。削除は `status='deleted'` への論理削除(物理削除はしない)。他人 → `403`。存在しない → `404`。BAN中でも削除は可能。

## POST `/v1/reviews/{id}/report`

通報。Bearer 必須。Body は不要。

- 自分のレビューへの通報 → `403`
- 同一ユーザーからの重複 → `409 ALREADY_REPORTED`
- 非表示中のレビュー → `400`、存在しない/削除済み → `404`
- BAN中ユーザーの通報 → `403`
- 通報数が `REPORT_AUTOHIDE_THRESHOLD`(初期5)に達すると、自動で `status='hidden'`(`hidden_reason='auto_report'`)

Response `{ "ok": true }`(通報数は応答しない)

---

## 管理用 API

すべて `Authorization: Bearer <ADMIN_TOKEN>` 必須。不足 → `401`。

### GET `/v1/admin/reviews`

Query: `status`(`published|hidden|deleted`)、`itemId`、`query`(本文部分一致, 最大200文字)、`author`(Discord username / 表示名 / Discord ID の部分一致)、`order`(`created`=既定 / `reports`=通報数の多い順)、`page`、`perPage`。

```json
{
  "reviews": [
    { "id": 1, "itemId": 123, "userId": 1,
      "author": { "displayName": "たかだん", "username": "takadan", "avatarUrl": "https://..." },
      "rating": 5, "body": "...", "status": "published", "hiddenReason": null, "shop": "nico25",
      "reportCount": 0, "createdAt": "...", "updatedAt": "..." }
  ],
  "page": 1, "perPage": 10, "total": 1, "totalPages": 1
}
```

旧匿名レビューは `userId` が `null` で、作者は「匿名ユーザー（旧）」になる。

### PATCH `/v1/admin/reviews/{id}`

非表示・復活・削除(物理削除はしない)。

Body:
```json
{ "status": "published" }
```
- `hidden` を付けると `hidden_reason='admin'`
- `published` に戻すと `hidden_reason=null`

Response: 更新後のレビュー(通報数を含む)。

### GET `/v1/admin/blocks`

投稿禁止 (BAN) リスト。ユーザー単位で、Discord名付き。

### POST `/v1/admin/blocks`

対象レビューの投稿者をBANする。Body: `{ "reviewId": 1 }`。冪等で、新規登録なら `created:true`。
旧匿名レビューはBANできず `400` で理由を返す。

### DELETE `/v1/admin/blocks/{reviewId}`

対象レビューの投稿者のBANを解除する。

### GET `/v1/admin/stats`

管理ダッシュボード用の集計 (JSON)。IP あたり `RATE_LIMIT_ADMIN_PER_IP_PER_MINUTE`(既定20回/分)。

- `counts`: レビュー件数 (total / published / hidden / deleted)
- `avgRating`: 公開レビューの平均評価 (null 許容)
- `ratingDistribution`: 星1〜5 の分布 (公開レビューのみ)
- `reportTotal` / `topReported`: 通報の総数と、通報が多いレビュー TOP10 (作者・本文・status・shop・通報数付き)
- `trend`: 直近30日の日次投稿数 (ゼロ埋め)
- `topItems`: 公開レビューの多いアイテム TOP10
- `dbSizeBytes` / `tableSizes`: DB キャパシティ (`pg_database_size` / テーブル別)
- `disk`: ディスク合計・空き (取得できない環境では `null`)
- `backups`: バックアップディレクトリのファイル一覧とサイズ (`BACKUPS_DIR`, read-only マウント)

### GET `/admin/dashboard`

管理ダッシュボードの HTML (ブラウザで開く)。このページ自体はデータを含まず、
ページ内で `ADMIN_TOKEN` を入力すると `GET /v1/admin/stats` を Bearer 認証付きで呼び出して描画する。
トークンは sessionStorage に保持され、タブを閉じると消える。

---

## レート制限(初期値、`.env` で調整)

| 区分 | 上限 |
|---|---|
| IP あたり新規POST | 10回/時間、2回/5分 |
| ユーザーあたり POST | 5回/時間 |
| IP あたり通報 | 20回/時間 |
| ユーザーあたり通報 | 10回/時間 |
| IP あたり一覧・集計のGET | 120回/分 |
| IP あたり mine / exchange | 30回/分 |
| IP あたり管理stats・BAN操作 | 20回/分 |

自分のレビューの書き直し (再投稿) には IP の新規投稿制限は適用されない。

IP は `CF-Connecting-IP` から取得するが、**リクエスト元が信頼する CIDR(docker 内部ネットワーク + loopback)の場合のみ** 採用され、それ以外でこのヘッダーを送っても無視する。IP はレート制限判定のみに利用し、永続保存しない。レート制限カウンタは API プロセスのメモリ内にあるため、再起動でリセットされる。
