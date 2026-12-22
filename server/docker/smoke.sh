#!/usr/bin/env bash
# 結合確認 (スモークテスト): サーバー上で実行する。
#
#   cd /home/<user>/boothreview
#   set -a; . ./.env; set +a
#   BASE_URL=http://127.0.0.1:${API_PORT:-8080} bash server/docker/smoke.sh
#   # Tunnel 経由: BASE_URL=https://reviews.example.com bash ...
#
# 投稿系の確認にはセッショントークンが必要。拡張でログインしたユーザーの
# トークンを SMOKE_TOKEN_A (投稿者) / SMOKE_TOKEN_B (他人・通報者) で渡す。
# 未指定の場合は公開GETと未認証401の確認だけ行う。
# 通報の自動非表示まで確認する場合は、通報者トークンを
# SMOKE_TOKEN_R1..R5 (閾値の人数分) で渡す。
set -uo pipefail

BASE="${BASE_URL:-http://127.0.0.1:8080}"
ADMIN_TOKEN="${ADMIN_TOKEN:-}"
THRESHOLD="${REPORT_AUTOHIDE_THRESHOLD:-5}"
TOKEN_A="${SMOKE_TOKEN_A:-}"
TOKEN_B="${SMOKE_TOKEN_B:-}"
if [ -z "$ADMIN_TOKEN" ]; then
  echo "ADMIN_TOKEN を環境変数で渡してください (.env の値)" >&2
  exit 1
fi

ITEM=$(( 1000000 + $(date +%s) % 8999999 ))   # 実行ごとに別の商品ID (前回状態に依存しない)

fail=0
check() {
  if printf '%s' "$3" | grep -q "$2"; then
    echo "OK   : $1"
  else
    echo "FAIL : $1 (期待: [$2] 実際: [$3])"
    fail=1
  fi
}

echo "=== 1. healthz"
check "healthz 200" '"status":"ok"' "$(curl -sf "$BASE/healthz")"

echo "=== 2. 空の一覧と集計 (未ログイン可)"
check "一覧 (0件)" '"total":0' "$(curl -s "$BASE/v1/items/$ITEM/reviews")"
check "集計 (avg null)" '"average":null' "$(curl -s "$BASE/v1/items/$ITEM/summary")"
check "未ログイン投稿 401" 'UNAUTHORIZED' "$(curl -s -X POST -H 'content-type: application/json' -d '{"rating":4,"body":"未ログインでは投稿できないはず"}' "$BASE/v1/items/$ITEM/reviews")"

if [ -z "$TOKEN_A" ] || [ -z "$TOKEN_B" ]; then
  echo "SMOKE_TOKEN_A / SMOKE_TOKEN_B 未指定のため、投稿系の確認はスキップ"
  if [ "$fail" = 0 ]; then echo "SMOKE CHECKS PASSED (公開GETのみ)"; else echo "SOME CHECKS FAILED"; exit 1; fi
  exit 0
fi

AUTH_A=(-H "Authorization: Bearer $TOKEN_A")
AUTH_B=(-H "Authorization: Bearer $TOKEN_B")

echo "=== 3. 投稿 / 更新 (A)"
check "me 取得" '"user"' "$(curl -s "${AUTH_A[@]}" "$BASE/v1/me")"
POST1=$(curl -s -X POST -H 'content-type: application/json' "${AUTH_A[@]}" \
  -d '{"rating":4,"body":"スモークテストのレビューです"}' \
  "$BASE/v1/items/$ITEM/reviews")
check "新規投稿 201" '"created":true' "$POST1"
ID=$(printf '%s' "$POST1" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
check "ETag 付与" 'etag' "$(curl -s -D - -o /dev/null "$BASE/v1/items/$ITEM/reviews" | grep -i '^etag')"
ETAG=$(curl -s -D - -o /dev/null "$BASE/v1/items/$ITEM/reviews" | grep -i '^etag' | cut -d' ' -f2 | tr -d '\r')
check "If-None-Match 304" '304' "$(curl -s -o /dev/null -w '%{http_code}' -H "if-none-match: $ETAG" "$BASE/v1/items/$ITEM/reviews")"
curl -s -o /dev/null -X POST -H 'content-type: application/json' "${AUTH_A[@]}" \
  -d '{"rating":5,"body":"更新後の本文に書き換えました"}' \
  "$BASE/v1/items/$ITEM/reviews"
check "再投稿は更新 (レコード数は1のまま)" '"total":1' "$(curl -s "$BASE/v1/items/$ITEM/reviews")"

echo "=== 4. 権限 (他人は編集・削除できない)"
check "他人のPATCH 403" 'FORBIDDEN' "$(curl -s -X PATCH -H 'content-type: application/json' "${AUTH_B[@]}" -d '{"body":"他人が勝手に書き換える"}' "$BASE/v1/reviews/$ID")"
check "他人のDELETE 403" 'FORBIDDEN' "$(curl -s -X DELETE "${AUTH_B[@]}" "$BASE/v1/reviews/$ID")"
check "本人のmine取得" "\"id\":$ID" "$(curl -s "${AUTH_A[@]}" "$BASE/v1/items/$ITEM/mine")"
check "自分のレビュー通報 403" 'FORBIDDEN' "$(curl -s -X POST "${AUTH_A[@]}" "$BASE/v1/reviews/$ID/report")"

echo "=== 5. 通報 → 自動非表示 (閾値=$THRESHOLD)"
REPORTED=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  var="SMOKE_TOKEN_R$i"
  tok="${!var:-}"
  [ -z "$tok" ] && continue
  curl -s -o /dev/null -X POST -H "Authorization: Bearer $tok" "$BASE/v1/reviews/$ID/report"
  REPORTED=$((REPORTED + 1))
done
if [ "$REPORTED" -ge "$THRESHOLD" ]; then
  check "非表示で一覧から消える" '"total":0' "$(curl -s "$BASE/v1/items/$ITEM/reviews?perPage=50")"
else
  echo "通報者トークン不足 ($REPORTED/$THRESHOLD) のため自動非表示の確認はスキップ"
  curl -s -o /dev/null -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"status":"hidden"}' "$BASE/v1/admin/reviews/$ID"
fi

echo "=== 6. 管理 (非表示 → 復活 → 削除)"
check "管理一覧にレビュー" "\"id\":$ID" "$(curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE/v1/admin/reviews?status=hidden&itemId=$ITEM")"
check "管理トークンなし 401" 'UNAUTHORIZED' "$(curl -s "$BASE/v1/admin/reviews")"
check "復活 'published'" '"status":"published"' "$(curl -s -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"status":"published"}' "$BASE/v1/admin/reviews/$ID")"
check "削除 'deleted'" '"status":"deleted"' "$(curl -s -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"status":"deleted"}' "$BASE/v1/admin/reviews/$ID")"

echo "=== 7. 本人のみの削除"
POST_B=$(curl -s -X POST -H 'content-type: application/json' "${AUTH_B[@]}" -d '{"rating":3,"body":"Bさんのレビュー本文です"}' "$BASE/v1/items/$ITEM/reviews")
ID_B=$(printf '%s' "$POST_B" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
check "本人のDELETE ok" '"ok":true' "$(curl -s -X DELETE "${AUTH_B[@]}" "$BASE/v1/reviews/$ID_B")"

if [ "$fail" = 0 ]; then
  echo "ALL SMOKE CHECKS PASSED"
else
  echo "SOME CHECKS FAILED (上の FAIL 行を参照)"
  exit 1
fi
