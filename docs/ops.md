# 運用手順 (Ubuntu Server / Docker Compose)

> 結合確認 (curl スモークテスト) は `server/docker/smoke.sh` を参照。投稿系の確認には、拡張でログインして取得したセッショントークンを `SMOKE_TOKEN_A` 等で渡す。


## 1. 初期セットアップ

サーバー要件目安: セルフホストの Ubuntu Server / Docker Compose。API + PostgreSQL + cloudflared + backup でメモリ ~300MB 程度なので、RAM 2GB程度のマシンでも余裕を持って動く。

```bash
# リポジトリを配置
git clone <repo> /opt/boothreview && cd /opt/boothreview

# .env を作成
cp .env.example .env
nano .env   # 全ての change-me を書き換え

# 秘密値の生成例
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### .env の必須項目

| 変数 | 説明 |
|---|---|
| `POSTGRES_PASSWORD` | DBのパスワード |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | Discord OAuth のクライアント情報 (下記)。未設定だとログイン開始が 503 |
| `DISCORD_REDIRECT_URI` | Discord に登録するコールバックURL |
| `ADMIN_TOKEN` | 管理APIの Bearer トークン |
| `TUNNEL_TOKEN` | Cloudflare Tunnel のトークン (後述) |
| `BACKUP_DIR` | バックアップ保存先。別ディスクなら `/mnt/backup/boothreview` など |
| `API_PORT` | サーバー内のAPIポート (127.0.0.1 のみに bind) |
| `MIN_BODY_LEN` | レビュー本文の最小文字数 (初期1)。既存の `.env` に `10` が残っていると1文字投稿ができないので確認すること |
| `IMAGE_DIR` | レビュー画像の保存先。docker-compose では名前付きボリューム `review-images` を `/data/images` にマウントし、こちらで上書きする |

### Discord アプリの作成と redirect URI 登録

投稿ログインには Discord OAuth を使う (scope は `identify` のみで、メールは取得しない)。

1. [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** でアプリを作成する
2. 左メニュー **OAuth2** を開き、**Redirects** にコールバックURLを追加する
   - 本番: `https://reviews.luxdum.win/auth/discord/callback`
   - 別のドメインで運用する場合は、そのドメインの `/auth/discord/callback` を登録し、`.env` の `DISCORD_REDIRECT_URI` も同じ値にする (完全一致が必要)
3. 同じ OAuth2 画面の **Client ID** と **Client Secret** (Reset Secret で表示) を `.env` の `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` に設定する
4. `docker compose up -d --build` で再起動し、拡張からログインできることを確認する

- Client Secret はコードや git に入れず、`.env` のみで管理する。漏れたら Developer Portal で Reset Secret して `.env` を差し替える
- 未設定のままでもサーバーは起動し、レビューの閲覧はできる。ログイン開始 (`GET /auth/discord/start`) だけが 503 を返す
- 拡張側のリダイレクト先 (`https://<拡張ID>.chromiumapp.org/...`) は Discord には登録しない。サーバーが検証して戻す

### バックアップ先ディレクトリ

```bash
# 別ディスクのマウント例
sudo mkdir -p /mnt/backup/boothreview && sudo chown -R $USER /mnt/backup/boothreview
# .env の BACKUP_DIR=/mnt/backup/boothreview
```

## 2. Cloudflare Tunnel (ルーターのポート開放なし)

外部公開には Cloudflare Tunnel を使う。サーバーはクラウドflareへの送信接続のみで、受信ポートは不要。

1. Cloudflare ダッシュボード → Zero Trust → **Networks → Tunnels → Create a tunnel** でトークンを取得
2. `.env` の `TUNNEL_TOKEN` に貼り付け
3. 同ダッシュボードで Public hostname を設定:
   - Service: `http://api:8080`
   - 例: `reviews.example.com` (自分の Cloudflare ゾーンのドメイン)
4. 次に [Extension](../README.md#3-拡張機能のビルド) 側の `API_ORIGIN` に同じドメインを設定する

### 動作確認

```bash
docker compose up -d --build
docker compose ps              # api, db, cloudflared, backup が Up
curl https://reviews.example.com/healthz
# {"status":"ok","db":"ok"}
```

### 代替: config.yml 方式 (トークン無し)

Tunnel を Token ではなく証明書ベースで運ぶ方法は、

1. `cloudflared tunnel login` (サーバー内)
2. `cloudflared tunnel create boothreview`
3. `cloudflared tunnel route dns boothreview reviews.example.com`
4. config.yml に `service: http://api:8080` を書いて `cloudflared tunnel run` する形。
   token 方式 (ダッシュボード管理) を推奨。

## 3. 日次バックアップ

`backup` サービスが毎日 `BACKUP_TIME` (既定 03:30) に `pg_dump -Fc` を実行し、

`$BACKUP_DIR/<db名>_<日時>.dump` を作成、`BACKUP_KEEP_DAYS` 日分を保持する。

```bash
# 現在のバックアップを確認
ls -lh /mnt/backup/boothreview

# 手動実行
docker compose exec db pg_dump -U $POSTGRES_USER -Fc $POSTGRES_DB > manual_backup.dump
# (POSTGRES_USER/POSTGRES_DB は .env の値に置き換え)
```

### 復元手順

```bash
# 1) コンテナ群の停止 (DBの書き込みを止める)
docker compose stop api backup

# 2) DB内容を入れ替える (DB コンテナは生きたまま、指定DBを drop -> merge)
docker compose exec db psql -U $POSTGRES_USER -d $POSTGRES_DB -c \
  'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'

# 3) リストア
cat <latest>.dump | docker compose exec -T db pg_restore -U $POSTGRES_USER -d $POSTGRES_DB --no-owner --clean --if-exists

# 4) 起動 (マイグレーションが起動時に再適用される)
docker compose up -d api backup
```

復元後は `curl http://127.0.0.1:$API_PORT/healthz` と最新ページの確認を推奨。

### 添付画像の保全

レビュー画像は DB ではなく名前付きボリューム `review-images` (`/data/images`) にあるため、日次ダンプには含まれない。DB を復元しても画像ファイルが無ければ画像URL (`/v1/images/<imageId>`) は 404 になる。必要ならボリュームも別に控えること。

```bash
# 画像ボリュームを tar で控える例
docker run --rm -v boothreview_review-images:/data/images:ro -v "$PWD":/backup alpine \
  tar czf /backup/review-images.tar.gz -C /data/images .
```

ボリューム名は compose のプロジェクト名で前置されるため、`docker volume ls` で実名を確認すること。

## 4. ログ

すべてのコンテナで `json-file` ドライバーに **10MB × 3世代のローテーション** を設定済み (docker-compose.yml `x-logging`)。

```bash
docker compose logs -f api     # フォロー
docker compose logs --since 1h api
```

API 自体は pino による構造化ログ (`{"level":30,"msg":"request","method":"GET",..., "path":"/v1/items/1/reviews"}`) を出す。

## 5. モニタリング (Uptime Kuma 等)

- エンドポイント: `https://reviews.example.com/healthz`
- 正常条件: HTTP 200, body に `"status":"ok"` を含む
- (サーバー内部での監視なら `http://127.0.0.1:$API_PORT/healthz` も可)

## 6. 管理 (モデレーション) 用 CLI

```bash
TOKEN=<ADMIN_TOKEN の値>
BASE=https://reviews.example.com

# 1) 一覧 (status で絞り込み、通報数が見える)
curl -H "Authorization: Bearer $TOKEN" "$BASE/v1/admin/reviews?status=published&perPage=20"

# 2) 非表示
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"status":"hidden"}' "$BASE/v1/admin/reviews/<id>"

# 3) 復活
curl -X PATCH ... -d '{"status":"published"}' "$BASE/v1/admin/reviews/<id>"

# 4) 削除 (status='deleted' として論理削除)
curl -X PATCH ... -d '{"status":"deleted"}' "$BASE/v1/admin/reviews/<id>"

# 5) 作者で検索 (Discord username / 表示名 / ID の部分一致)
curl -H "Authorization: Bearer $TOKEN" "$BASE/v1/admin/reviews?author=<usernameの一部>"

# 6) 投稿禁止 (BAN) / 解除。対象レビューの投稿者単位。旧匿名レビューはBAN不可 (400)
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"reviewId":<id>}' "$BASE/v1/admin/blocks"
curl -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/v1/admin/blocks/<reviewId>"
```

## 7. アップデート / メンテ

```bash
git pull
docker compose up -d --build   # ビルド + マイグレーション適用 + ローリング
```

表示名変更・リアクション・画像添付の更新 (マイグレーション `0005`) を反映するときは、次も確認すること。

- 既存 `.env` の `MIN_BODY_LEN` が `10` のままだと1文字投稿ができない。`1` に変える (未設定なら既定の1になる)
- compose に名前付きボリューム `review-images` が増えているため、`docker compose up -d --build` で api コンテナが作り直され、ボリュームが新規作成される。既存の DB ボリュームには影響しない
- 画像は `IMAGE_DIR=/data/images` (ボリューム内) に保存される。`.env` の `IMAGE_DIR` は compose 側の指定で上書きされる
- 起動時に `0005` が自動適用される。既存レビュー・旧匿名レビューはそのまま残る

画像3枚・自分のレビュー先頭固定の更新 (マイグレーション `0006`) を反映するときは、次も確認すること。

- 起動時に `0006` が自動適用される。既存の `reviews.image_path` は `review_images` へ移行してからカラムを落とす。画像ファイル自体はボリューム内でそのまま使うため、ボリュームの作り直しは不要
- レスポンスの `imageUrl` は廃止され、`images` / `imageUrls` になる。旧拡張は画像を表示できなくなるため、拡張も同時期に更新すること。一覧レスポンスには `myReview` が増える (旧拡張は無視できる)
- `0006` 適用後に旧サーバーへ戻すと、旧コードが参照する `image_path` カラムが無く動作しない。反映前に DB バックアップを取り、戻す場合はバックアップから復元すること

- DBスキーマを変える場合: `server/src/db/schema.ts` を編集 → `npm run db:generate` → SQL をコミット
- `restart: unless-stopped` のためサーバー再起動後も自動で立ち上がる

### 将来のVPS/Supabase移行

- `DATABASE_URL` を外部の PostgreSQL に向ける (例: `postgres://user:pass@host/db?sslmode=require`)
- `docker-compose.yml` から `db` と `backup` を外す
- 移行データはこのリポジトリの backup dump をそのまま `pg_restore` 先へ流す

## 8. トラブルシュート

| 症状 | 確認点 |
|---|---|
| `healthz` が 503 | `docker compose logs db`、DBの起動とパスワード |
|留意された cloudflared の再起動 | `docker compose logs cloudflared` — Token が正しく .env に置かれているか |
| 429 が異常に多い | `.env` のレート制限値と本拠地の IP 変動 |
| 投稿POSTが 400 | `MIN_BODY_LEN` と本文の文字数、添付画像の形式 (png / jpeg / webp のみ) と枚数 (最大3枚。編集では保持＋新規の合計) |
| 画像付き投稿が 413 | 添付画像が1枚あたり5MBを超えている |
| 画像が 404 | レビューが非公開・削除済み、または画像ファイルがボリュームに無い (DBだけ復元した場合など) |
| 投稿POSTが 401 | 未ログイン・セッション期限切れ (30日)。拡張で再ログイン |
| ログイン開始が 503 | `.env` の `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` 未設定 |
| Discord認可でエラー | Developer Portal の Redirects と `DISCORD_REDIRECT_URI` の完全一致を確認 |
