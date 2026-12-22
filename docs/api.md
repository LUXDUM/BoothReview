# API 仕様

Base URL: Cloudflare Tunnel で公開した `https://<API_DOMAIN>` (docker-compose の `cloudflared` 経由)。

## 共通

- すべてのレスポンスは JSON (OAuth のリダイレクトと HTML ページを除く)。
- エラーは統一形式:
  ```json
  { "error": { "code": "VALIDATION_ERROR", "message": "..." } }
  ```
- ステータスコード:
  - `400 VALIDATION_ERROR` — 入力の型・範囲・文字数違反、不正JSON、本文過大(64KB超)、画像形式違反
  - `413 PAYLOAD_TOO_LARGE` — 添付画像が1枚あたり5MB超
  - `401 UNAUTHORIZED` — 未ログイン・セッション失効、管理APIのトークン不正
  - `403 FORBIDDEN` — 他人のレビューへの編集/削除、自分のレビューの通報、BAN中ユーザーの投稿・編集・通報
  - `404 NOT_FOUND` — 存在しないレビュー/ルート
  - `409 CONFLICT` / `ALREADY_REPORTED` — 同一本文の連投、同一ユーザーの重複通報
  - `429 RATE_LIMITED` — レート制限超過(レスポンスヘッダに `Retry-After`)
  - `503 SERVICE_UNAVAILABLE` — Discord未設定時のログイン開始。`/healthz` のDB障害も503
- 公開GET (一覧・集計・ratings・ショップ・画像) は未ログインで可。投稿・編集・削除・通報・リアクション・mine・me はログイン必須。
- 一覧・集計は `ETag` と `Cache-Control: public, max-age=60` を返す。`If-None-Match` が一致すると `304`。ただしレビュー一覧に `Authorization` を付けた場合は、リアクションの `reacted` や `myReview` が個人ごとに変わるため `Cache-Control: private, no-store` になる。
- リクエストボディは通常64KB上限。画像付きの投稿・編集 (multipart) だけ、画像3枚分 (各5MB、合計15MB) まで受け付ける。

### 認証

投稿には Discord アカウントでのログインが必要。流れは次のとおり。

1. 拡張が `GET /auth/discord/start?redirect_uri=<https://<拡張ID>.chromiumapp.org/...>&state=<拡張側state>` を開く
2. サーバーが Discord の認可画面へリダイレクトする (scope は `identify` のみ)
3. Discord が `GET /auth/discord/callback` へ戻し、サーバーが一回限りログインコードを発行して拡張の `redirect_uri?code=<login_code>&state=<拡張側state>` へリダイレクトする
4. 拡張が `POST /v1/auth/exchange` でコードをセッショントークン (30日有効) に替える
5. 以降は `Authorization: Bearer <token>` を付ける

トークン・ログインコード・OAuth state はいずれも不透明なランダム値で、DBには SHA-256 ハッシュのみ保存する。ログインコードは5分、OAuth state は10分で失効し、どちらも一回限り。

レビューの作者表示は `author: { displayName, avatarUrl }` 形式で、Discord の username / ID は公開APIに出さない (管理APIでのみ出す)。ログイン制移行前の旧匿名レビューは `displayName` が「匿名ユーザー（旧）」で、`avatarUrl` は `null`。

レビューを返すレスポンスには、共通で `images` (添付画像。表示順に `{ "id": 1, "url": "/v1/images/1" }` 形式、最大3枚、無ければ空配列)、`imageUrls` (その `url` だけの一覧) と `reactions` (絵文字リアクションの集計) が付く。編集時の `keepImageIds` には `images[].id` を使う。`reactions` は件数が1以上の絵文字だけを、許可セット順 (👍 ❤️ 😂 😮 😢 🎉) で返す。各要素は `{ "emoji": "👍", "count": 2, "reacted": false }` 形式で、`reacted` は閲覧中のユーザーが付けているかどうか。公開一覧では任意認証で、`Authorization` が有効なら `reacted` を判定し、無効でも `200` で `reacted: false` になる。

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
  "user": { "id": 1, "displayName": "たかだん", "avatarUrl": "https://...", "customDisplayName": null }
}
```

`user.displayName` は実効表示名 (カスタム表示名があればそちら、無ければ Discord 表示名)。`customDisplayName` は未設定なら `null`。Discord の username / ID は返さない。

コードが不正・期限切れ・使用済みなら `401`。

## POST `/v1/auth/logout`

Bearer 必須。セッションを失効させる。Response `{ "ok": true }`。

## GET `/v1/me`

Bearer 必須。自分のプロフィールと集計 (公開レビューのみ)。

```json
{ "user": { "id": 1, "displayName": "たかだん", "avatarUrl": "https://...", "customDisplayName": null },
  "stats": { "reviewCount": 12, "averageRating": 4.08 } }
```

レビュー0件のとき `averageRating` は `null`。未認証は `401`。

## PATCH `/v1/me`

Bearer 必須。表示名を変更する。Body: `{ "displayName": "新しい名前" }`。

- 前後の空白を取り除いたうえで1〜32文字なら、カスタム表示名として設定する
- 空文字または `null` でカスタム表示名を解除し、Discord 表示名に戻る
- 32文字超・型違い・`displayName` 未指定は `400`
- ログイン時の Discord 表示名の同期で、カスタム表示名は上書きされない

Response `{ "user": { "id": 1, "displayName": "新しい名前", "avatarUrl": "https://...", "customDisplayName": "新しい名前" } }`。

## GET `/v1/me/reviews`

Bearer 必須。自分のレビュー一覧 (全ステータス、新しい順)。Query: `page`、`perPage` (既定10 / 最大50)。

```json
{ "reviews": [{ "id": 1, "itemId": 123, "shop": "nico25", "status": "published",
                "author": { "displayName": "たかだん", "avatarUrl": "https://..." },
                "rating": 5, "body": "...", "images": [], "imageUrls": [], "reactions": [],
                "createdAt": "...", "updatedAt": "..." }],
  "page": 1, "perPage": 10, "total": 1, "totalPages": 1 }
```

---

## GET `/v1/items/{itemId}/reviews`

公開中レビューの一覧。`status=published` のみ。未ログイン可 (任意認証。`Authorization` が有効なら `reactions[].reacted` が判定され、無効トークンでも `200` で返る)。

ログイン中かつ自分の公開レビューがある場合は、そのレビューを `myReview` として別枠で返し、`reviews` 配列と `total` (および `totalPages`) からは除く。`myReview` はどのページでも返すため、拡張側で先頭に固定表示できる。未ログイン・無効トークン・自分のレビューが無い場合 (非表示・削除済みを含む) は `myReview: null` で、全件が `reviews` に入る。

Query:
- `page` — 1始まり (default 1)
- `perPage` — default 10 / max 50 (.env 変更可)
- `sort` — `newest` (既定) / `rating_desc` (評価の高い順) / `rating_asc` (評価の低い順)。同評価内は新しい順。不正値は `400`

Response `200`:
```json
{
  "reviews": [
    { "id": 1, "author": { "displayName": "たかだん", "avatarUrl": "https://..." },
      "rating": 5, "body": "とても良かった",
      "images": [{ "id": 10, "url": "/v1/images/10" }], "imageUrls": ["/v1/images/10"],
      "reactions": [{ "emoji": "👍", "count": 2, "reacted": false }],
      "createdAt": "...", "updatedAt": "..." }
  ],
  "myReview": null,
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

ショップの公開レビュー一覧。`page` / `perPage` / `sort` (`newest` / `rating_desc` / `rating_asc`) に対応。item 側の一覧と異なり、各レビューに元商品へのリンク用 `itemId` が付く。任意認証と `reactions` の扱いは商品側の一覧と同じだが、`myReview` は付かず、自分のレビューも `reviews` と `total` に含まれる。

## GET `/v1/items/{itemId}/mine`

自分のレビュー(非表示でも取得可能)。Bearer 必須 (未認証は `401`)。削除済みは `null` 扱い。

```json
{ "review": { "id": 1, "...": "..." } }
```

---

## POST `/v1/items/{itemId}/reviews`

投稿。Bearer 必須。同一 (item_id, ユーザー) が存在する場合は**更新**として扱う(JSON `created:false`、`200`)。新規は `201`。1商品1ユーザー1レビュー。

Body は JSON と `multipart/form-data` の両方を受け付ける。

```json
{ "rating": 5, "body": "プレーンテキスト", "shop": "nico25" }
```

multipart の場合は `rating` / `body` / `shop` を文字列フィールド、`image` をファイルフィールドで送る。`image` は同名フィールドを複数送ることで最大3枚まで添付できる。

- `body`: 制御文字/ゼロ幅文字を除去した後、`MIN_BODY_LEN`(初期1)〜 `MAX_BODY_LEN`(初期2000)文字。URLは最大1個。同一本文の32分以内の連投は `409`
- `rating`: 1〜5 の整数
- `shop`: 任意。投稿元URLのショップサブドメイン (BOOTH ショップ集計用)。省略時は既存値を変更しない
- `image`: 任意 (multipart のみ、複数送信可)。レビュー1件に最大3枚で、4枚以上は `400`。png / jpeg / webp のみで、マジックバイトで判定する。1枚あたり上限5MB。形式違反は `400`、サイズ超過は `413`
- 再投稿 (更新) で `image` を送ると、既存画像は全て差し替わり、旧ファイルは削除される。画像の指定が無ければ (JSON 再投稿・画像なし multipart 再投稿とも) 既存画像はそのまま残る。画像だけを外したい場合は PATCH の `keepImageIds` を使う (旧 `removeImage` は廃止)
- BAN中ユーザーは `403`

注意: 管理者/通報により非表示にされたレビューは再投稿で復活しない。削除済みからの再投稿は公開に戻る。

## PATCH `/v1/reviews/{id}`

編集。Bearer 必須で本人のみ。他人のレビュー → `403 FORBIDDEN`。存在しない → `404`。BAN中は `403`。

Body は JSON と `multipart/form-data` の両方を受け付ける (最低1項目)。

```json
{ "rating": 3, "body": "...", "shop": "nico25" }
```

画像の編集は multipart のみで、JSON PATCH では画像を変更できない。

- `keepImageIds`: 任意 (multipart の文字列フィールド)。保持する既存画像のIDをカンマ区切りで送る (例: `"10,12"`)。空文字は全削除。フィールド自体が無ければ既存画像を全て保持する。保持分は元の表示順を保つ。このレビューに付いていないIDや形式違いは `400`
- `image`: 任意 (multipart のファイル、複数送信可)。新規画像として保持分の後ろに追加される
- 保持する既存画像と新規画像の合計が3枚を超えると `400`。外れた画像のファイルは削除される
- `keepImageIds` だけの送信 (画像の個別削除・全削除) も編集として受け付ける

Response `{ "review": { ... } }`

## DELETE `/v1/reviews/{id}`

Bearer 必須で本人のみ。削除は `status='deleted'` への論理削除(物理削除はしない)。添付画像は行とファイルを全て削除する。他人 → `403`。存在しない → `404`。BAN中でも削除は可能。

## POST `/v1/reviews/{id}/report`

通報。Bearer 必須。Body は不要。

- 自分のレビューへの通報 → `403`
- 同一ユーザーからの重複 → `409 ALREADY_REPORTED`
- 非表示中のレビュー → `400`、存在しない/削除済み → `404`
- BAN中ユーザーの通報 → `403`
- 通報数が `REPORT_AUTOHIDE_THRESHOLD`(初期5)に達すると、自動で `status='hidden'`(`hidden_reason='auto_report'`)

Response `{ "ok": true }`(通報数は応答しない)

## POST `/v1/reviews/{id}/reactions`

絵文字リアクションの付け外し。Bearer 必須。Body: `{ "emoji": "👍" }`。

- 使える絵文字は 👍 ❤️ 😂 😮 😢 🎉 のみ。それ以外は `400`
- 同じ絵文字をもう一度送ると外れる (トグル)。1ユーザーが同じレビューに同じ絵文字を付けられるのは1回まで
- 存在しない・非公開 (hidden / deleted) のレビューは `404`
- BAN中ユーザーは投稿と同じ扱いで `403`

Response `{ "reactions": [{ "emoji": "👍", "count": 2, "reacted": true }] }` (件数が1以上の絵文字だけ、許可セット順)。

## GET `/v1/images/{imageId}`

レビューに添付された画像の配信。未ログイン可。レビューの `images[].url` / `imageUrls` がこの形式 (`/v1/images/<imageId>`) で返る。

- 公開中レビューの画像だけを返す。レビューが非公開 (hidden / deleted)・画像が存在しない場合は `404`
- `Content-Type` は実形式 (png / jpeg / webp) に合わせ、`Cache-Control: public, max-age=60` と `ETag` を付ける。`If-None-Match` が一致すると `304`

---

## 管理用 API

すべて `Authorization: Bearer <ADMIN_TOKEN>` 必須。不足 → `401`。

認証失敗は IP あたり `RATE_LIMIT_ADMIN_AUTH_FAIL_PER_IP_PER_MINUTE` (既定10回/分) を超えると `429` になる。

### GET `/v1/admin/reviews`

Query: `status`(`published|hidden|deleted`)、`itemId`、`query`(本文部分一致, 最大200文字)、`author`(Discord username / 表示名・カスタム表示名 / Discord ID の部分一致)、`order`(`created`=既定 / `reports`=通報数の多い順)、`page`、`perPage`。

管理APIでは作者の `username` / `discordId` も返す (公開APIでは出さない)。

```json
{
  "reviews": [
    { "id": 1, "itemId": 123, "userId": 1,
      "author": { "displayName": "たかだん", "username": "takadan", "discordId": "123...", "avatarUrl": "https://..." },
      "rating": 5, "body": "...", "images": [], "imageUrls": [], "reactions": [],
      "status": "published", "hiddenReason": null, "shop": "nico25",
      "reportCount": 0, "createdAt": "...", "updatedAt": "..." }
  ],
  "page": 1, "perPage": 10, "total": 1, "totalPages": 1
}
```

旧匿名レビューは `userId` が `null` で、作者は「匿名ユーザー（旧）」になる。

### PATCH `/v1/admin/reviews/{id}`

非表示・復活・削除(物理削除はしない)。`deleted` にすると添付画像は行とファイルを全て削除する。非表示の間は画像も配信されないが、ファイルは残り、復活すると再び配信される。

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
| IP あたりリアクション | 120回/分 (一覧GETと同じ上限) |
| IP あたり管理stats・BAN操作 | 20回/分 |

自分のレビューの書き直し (再投稿) には IP の新規投稿制限は適用されない。

IP は `CF-Connecting-IP` から取得するが、**リクエスト元が信頼する CIDR(docker 内部ネットワーク + loopback)の場合のみ** 採用され、それ以外でこのヘッダーを送っても無視する。IP はレート制限判定のみに利用し、永続保存しない。レート制限カウンタは API プロセスのメモリ内にあるため、再起動でリセットされる。
