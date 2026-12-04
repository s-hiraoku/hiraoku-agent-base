# HAB Host のクラウド移行・運用手順（単一 Linux VM + Caddy + systemd）

[HAB の構成](../architecture.md) · [設計判断（ADR-040）](../hab-decisions.md#adr-040--採用単一-linux-vm--caddy--systemd--habbackup-で-hab-host-をクラウド運用する) · [ローカルサービス](../host-service.md) · [OAuth 入口](oauth-ingress.md) · [受信通知アダプタ](../receiver/arrival-notifier.md)

この文書は、Mac mini 上で稼働している HAB Host を **永続ディスク付き単一 Linux VM（VPS / GCE / Lightsail 等）** へ移行し、**Caddy（自動 Let's Encrypt HTTPS）** と **systemd** で常駐運用するための運用ランブックです。

この手順はオプトインの運用手順です。アプリケーション自体がクラウド環境の変更・systemd ユニットのインストール・Auth0 の設定変更を自動実行することはありません。

---

## 1. 全体構成

```mermaid
flowchart LR
  CLOUD["クラウドエージェント<br/>Dots / Grok / Muse / claude.ai"] -->|"HTTPS /hab/mcp<br/>(Auth0 OAuth)"| CADDY["Caddy<br/>TLS 終端 :443"]
  MAC["Mac ローカル通知<br/>hab:notify (外向き Long-poll<br/>hab_peek wait_secs=20)"] -->|"HTTPS /hab/mcp/delivery<br/>(Auth0 OAuth)"| CADDY
  CADDY -->|"127.0.0.1:8793<br/>/hab/mcp<br/>/hab/mcp/delivery<br/>/.well-known/oauth-protected-resource/hab/mcp"| HOST["hab-host.service<br/>Node + SQLite (0700)"]
  ADMIN["運用者 (SSH / Tailscale)"] -->|"hab:admin CLI<br/>(任意: ssh -L で hab:dashboard)"| HOST
  TIMER["hab-backup.timer<br/>毎日 04:15 UTC"] -->|"VACUUM INTO + SHA-256"| BACKUP["/var/backups/hab<br/>(14 世代保持)"]
```

- **HAB Host 本体**：`127.0.0.1:8792`（ローカル管理・ループバック用、既存 `config/host-service.example.json` および `config/host-cloud.example.json` の既定値）と `127.0.0.1:8793`（OAuth 入口用）のみを listen し、直接インターネットへは公開しない（`prepare-target` は `--port` 未指定時、移行元 `service.local.json` の `port` をそのまま引き継ぐ）。
- **Caddy**：カスタムドメインの HTTPS（Let's Encrypt 自動更新）を終端し、`/hab/mcp`・`/hab/mcp/delivery`・`/.well-known/oauth-protected-resource/hab/mcp` の 3 経路だけを `127.0.0.1:8793` へ転送する。他のパスはすべて `404` で拒否する。
- **永続状態・秘密**：`/var/lib/hab/state`（SQLite DB 群＋`volume.local.json`）・`/etc/hab`（`service.local.json`・鍵・OAuth 台帳・呼び鈴秘密）・`/var/lib/hab/logs`（監査ログ）を `hab:hab` 所有・`0700`（ファイル `0600`）で分離する。
- **管理操作**：SSH または Tailscale 経由で VM にログインし、`hab:admin` CLI を実行する。Web ダッシュボードが必要な時だけ `ssh -L` で一時的にポートフォワードし、`hab:dashboard` を起動する。
- **ローカル Mac 通知**：ADR-039 の外向き Long-poll（`hab_peek(wait_secs)`）へ切り替え、Mac 側の `127.0.0.1` 呼び鈴受け口と `wake.secret` を廃止する。

同梱テンプレート：

- [config/host-cloud.example.json](../../config/host-cloud.example.json)
- [deploy/cloud/Caddyfile.example](../../deploy/cloud/Caddyfile.example)
- [deploy/cloud/hab-host.service](../../deploy/cloud/hab-host.service)
- [deploy/cloud/hab-backup.service](../../deploy/cloud/hab-backup.service)
- [deploy/cloud/hab-backup.timer](../../deploy/cloud/hab-backup.timer)

---

## 2. クラウド VM の前提準備

### 2.1 VM 要件とファイアウォール

- OS：systemd を備えた Linux（Ubuntu LTS / Debian 推奨）
- 永続ディスク：`/var/lib/hab/state` を永続ボリューム上（単一デバイス）に配置する（`delivery.volume.expected_device` でデバイス変更を検知するため）
- ファイアウォール（インバウンド）：
  - `TCP 80` / `TCP 443`（Caddy の Let's Encrypt 検証と HTTPS 公開入口）
  - `TCP 22`（または Tailscale のみで SSH 制限）
  - `8792` / `8793` / `8799`（および移行元で別ポートを使っている場合はそのポート）等の内部ポートは**公開しない**

### 2.2 専用ユーザー・Node.js・リリース配置

リポジトリの `.node-version` に記載された Node.js をインストールし、専用ユーザー `hab` とディレクトリを作成する。

```sh
sudo useradd --system --create-home --shell /usr/sbin/nologin hab
sudo install -d -o hab -g hab -m 0700 /var/lib/hab/state /var/lib/hab/logs /etc/hab /var/backups/hab
sudo install -d -o root -g root -m 0755 /opt/hab/release
```

テスト済み・マージ済みのコミットからリリースを展開し、依存をインストールする（`/opt/hab/release` は実行時に読み取り専用とする）。

```sh
git clone https://github.com/s-hiraoku/hiraoku-agent-base.git /opt/hab/release
cd /opt/hab/release
git checkout <MERGED_COMMIT_SHA>
npm ci --omit=dev
```

`/usr/local/bin/node`（またはインストールした絶対パス）が `.node-version` と一致することを `node --version` で確認する。

---

## 3. Mac mini からクラウド VM へのデータ移行

既存のアドレス・認証グループ・未読メッセージ・OAuth 接続台帳・呼び鈴設定を引き継ぐ手順。

### 3.1 Mac mini 側：Host 停止と整合バックアップの作成

移行用バックアップは、データ欠損や二重配送を防ぐため **Mac mini の Host を停止してから** 取得する。

```sh
# 1. Mac mini の LaunchAgent を停止・アンロード（自動再起動を止める）
launchctl bootout "gui/$(id -u)/local.hab.host"

# 2. ポートが閉じたことを確認（出力が空であること。移行元の port / ingress.port に合わせる）
lsof -nP -iTCP:8792 -iTCP:8793 -sTCP:LISTEN

# 3. 整合バックアップ（SQLite VACUUM INTO + volume + 鍵・OAuth・呼び鈴秘密）を作成
cd /path/to/hiraoku-agent-base
npm run hab:backup -- create \
  --config "$HOME/.config/hab/service.local.json" \
  --out "/tmp/hab-migration-$(date -u +%Y%m%dT%H%M%SZ)" \
  --include-secrets
```

`create` は `owner.sqlite` の排他ロックを確認し、起動中の場合は `host_running` で拒否する。完了後に内部で `verifyHostBackup`（権限・ファイル集合・SHA-256・全 SQLite DB の `PRAGMA integrity_check`）を自動検証し、JSON サマリを返す（秘密や本文は出力しない）。

念のため単独検証もできる：

```sh
npm run hab:backup -- verify --dir /tmp/hab-migration-<TIMESTAMP>
```

### 3.2 暗号化転送（SSH / scp）

バックアップディレクトリには鍵・OAuth 台帳・呼び鈴秘密が含まれるため、必ず SSH 経由で転送し、転送後は一時アーカイブを削除する。

```sh
# Mac 側で権限を保ったまま tar 化して転送
tar -C /tmp -cf - "hab-migration-<TIMESTAMP>" \
  | ssh <VM_USER>@<VM_HOST> 'umask 077 && mkdir -p /tmp/hab-import && tar -C /tmp/hab-import -xf -'
```

### 3.3 クラウド VM 側：ターゲット展開（`prepare-target`）

VM 側で `hab` ユーザーとして `prepare-target` を実行する。`prepare-target` は以下を自動処理する：

1. バックアップの整合性検証（`verifyHostBackup`）と秘密同梱の確認
2. SQLite DB 群（`registry.sqlite` / `delivery.sqlite` / 存在する任意 DB）と `volume.local.json` を `/var/lib/hab/state` へ `0600` で配置
3. 新ディスクの `lstatSync(stateDir).dev` を取得し、`service.local.json` の `delivery.volume.expected_device` を自動更新
4. 鍵・credential・OAuth 台帳・`operator_mail` Bearer（`.local.json` 形式で復元＋検証）・静的呼び鈴秘密・`events.sqlite` 台帳呼び鈴（`hab_event_doorbells`）の非ループバック秘密を `/etc/hab` 配下へ `0600` で配置し、すべてのパスを書き換え
5. `--resource-url` 指定時、`ingress.resource_url`・`ingress.allowed_origins`・`oauth.local.json` の `resource` を新ドメインへ同期更新
6. Mac ローカル専用の `http://127.0.0.1` / `http://[::1]` 設定呼び鈴を自動除外（`dropped_loopback_doorbells` に記録。残す必要がある場合のみ `--keep-loopback-doorbells`）
7. `events.sqlite` 内の台帳呼び鈴（`hab_event_doorbells`）のうち、HTTPS（非ループバック）で秘密ファイルが同梱されたものは `/etc/hab/registry-doorbells/` へ復元して DB の `secret_file` パスを自動更新し（`restored_registry_doorbells` に記録）、未移行・ループバックの項目だけを `registry_doorbells_to_review` に一覧出力
8. 生成した `/etc/hab/service.local.json` を本番と同じ `readHostConfig` で起動前検証

```sh
sudo chown -R hab:hab /tmp/hab-import
sudo chmod 0700 /tmp/hab-import
sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-backup.ts prepare-target \
  --dir /tmp/hab-import/hab-migration-<TIMESTAMP> \
  --state-dir /var/lib/hab/state \
  --config-dir /etc/hab \
  --audit-dir /var/lib/hab/logs \
  --resource-url https://hab.example.com/hab/mcp
```

出力 JSON を確認し、次の 2 点を確認する：

- `http.max_active_requests`：複数クライアントの外向き Long-poll（`hab_peek(wait_secs)` / `hab_inbox(wait_secs)`）を同時に捌くため、`/etc/hab/service.local.json` の `http.max_active_requests` が不足している場合（旧既定 `4` 等）は [config/host-cloud.example.json](../../config/host-cloud.example.json) を参考に `16` 以上へ引き上げる。
- `restored_registry_doorbells`：`events.sqlite` 台帳の非ループバック（HTTPS）呼び鈴（例：Grok Bot 向け）は、バックアップ束に同梱された秘密ファイルが `/etc/hab/registry-doorbells/` へ自動復元され、DB 内の `secret_file` パスも書き換え済み。
- `registry_doorbells_to_review`：
  - `loopback: true` の台帳呼び鈴が残っている場合は、起動後に `hab:admin doorbell remove` で削除する。
  - 移行元で秘密ファイルが存在しなかった HTTPS 台帳呼び鈴が報告された場合は、秘密ファイルを `/etc/hab/registry-doorbells/` 等へ `0600` で配置し、`hab:admin doorbell add` で再登録する。

確認が終わったら、VM 上の一時ディレクトリ `/tmp/hab-import` を削除する。

---

## 4. Caddy と systemd のセットアップ

### 4.1 Caddy（自動 HTTPS リバースプロキシ）

1. カスタムドメイン（例：`hab.example.com`）の A / AAAA レコードを VM のグローバル IP へ向ける。
2. [deploy/cloud/Caddyfile.example](../../deploy/cloud/Caddyfile.example) を `/etc/caddy/Caddyfile` へコピーし、`hab.example.com` を実際のドメインへ書き換える。
3. Caddy のポイント：
   - 転送許可は `/hab/mcp`・`/hab/mcp/delivery`・`/.well-known/oauth-protected-resource/hab/mcp` の 3 経路のみ。それ以外はすべて `404`。
   - `Host` ヘッダは Caddy 既定で維持される（HAB Host の `http-node.ts` は `Host === resource.host` を厳格検証し、不一致なら `403`）。
   - `flush_interval -1` と `response_header_timeout 90s` により、`hab_peek(wait_secs)` / `hab_inbox(wait_secs)` の Long-poll 待機（既定 `max_wait_ms: 25000` ms）中にプロキシが 504 で切断しないようにする。
4. 設定を検証してリロードする：

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
```

### 4.2 systemd（`hab-host.service`）

[deploy/cloud/hab-host.service](../../deploy/cloud/hab-host.service) を確認し、Node 実行パス（`ExecStart` の `/usr/local/bin/node`）が環境と一致することを確認したうえで配置する。

```sh
sudo install -m 0644 /opt/hab/release/deploy/cloud/hab-host.service /etc/systemd/system/hab-host.service
sudo systemctl daemon-reload
sudo systemctl enable --now hab-host.service
sudo systemctl status hab-host.service
```

`hab-host.service` は `User=hab`・`UMask=0077`・`ProtectSystem=strict`・`ReadOnlyPaths=/opt/hab/release /etc/hab`・`ReadWritePaths=/var/lib/hab/state /var/lib/hab/logs` で権限を最小化している（Host 本体は `/etc/hab` を読み取り専用で参照し、承認待ち DB は `/var/lib/hab/state/oauth-pending.sqlite` へ書き込む）。

### 4.3 起動直後の疎通・境界チェック

```sh
# 1. OAuth Protected Resource Metadata が 200 で返ること
curl -i https://hab.example.com/.well-known/oauth-protected-resource/hab/mcp

# 2. 未認証の /hab/mcp が 401（WWW-Authenticate 付き）で拒否されること
curl -i -X POST https://hab.example.com/hab/mcp \
  -H 'content-type: application/json' -d '{}'

# 3. 許可外のパスが 404 で拒否されること
curl -i https://hab.example.com/healthz

# 4. 不正な Host ヘッダ（ローカル直叩き）が 403 で拒否されること
curl -i -X POST http://127.0.0.1:8793/hab/mcp \
  -H 'Host: evil.example' -H 'content-type: application/json' -d '{}'

# 5. 管理 CLI で登録・診断を確認
sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-admin.ts \
  --config /etc/hab/service.local.json status
sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-admin.ts \
  --config /etc/hab/service.local.json doctor
```

`prepare-target` で `registry_doorbells_to_review` に `loopback: true` が報告されていた場合は削除する：

```sh
sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-admin.ts \
  --config /etc/hab/service.local.json doorbell list
sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-admin.ts \
  --config /etc/hab/service.local.json doorbell remove --address <ADDRESS>
```

---

## 5. Auth0・クラウドエージェント・Mac ローカル通知の切替

### 5.1 Auth0 の設定更新（ドメインが変わる場合）

`resource_url` が Tailscale Funnel の URL から新カスタムドメイン（`https://hab.example.com/hab/mcp`）へ変わる場合：

1. Auth0 Dashboard → **APIs** で、新 `resource_url`（`https://hab.example.com/hab/mcp`）を Identifier とする API を作成または更新し、既存と同じ権限（`hab:resolve` / `hab:submit` / `hab:status` / `hab:poll` / `hab:ack` / `hab:discover`）を設定する。
2. 各 M2M / OAuth クライアントが新 API Audience を発行できるよう認可を確認する。
3. `/etc/hab/oauth.local.json` の `resource` と `issuer` が一致していることを確認する。
4. **注意（`audience` 変更時の接続再紐付け）**：`registry.sqlite` の接続バインディング指紋には `audience`（`resource_url`）が含まれる。そのため、旧ドメインから新カスタムドメインへ `resource_url` を変更した場合、アドレス・不変の `agent_id`・認証グループ・未読メッセージはすべてそのまま引き継がれるが、各 OAuth 接続は新 `resource_url` で再紐付けが必要になる。既存 `connection_id` を維持する場合は `hab:admin connect --address <ADDRESS> --connection <CONNECTION_ID>`、DCR で再サインインするクライアントは `hab:admin pending` → `hab:admin approve` で既存のアドレス／グループへ結び付ける。

### 5.2 クラウドエージェントの切替確認

- **Dots (ChatGPT)**：コネクタ URL を `https://hab.example.com/hab/mcp` へ更新し再認証。MCP Events 購読が新規作成され、`hab:admin doctor` で健全であることを確認する。
- **Grok Bot**：MCP 接続先を `https://hab.example.com/hab/mcp` へ更新。xAI Routine Webhook（HTTPS 呼び鈴）はそのまま維持されるため、テスト送信で起床・返信を確認する。
- **Muse / claude.ai / Claude Code / Codex**：MCP URL を `https://hab.example.com/hab/mcp` へ更新し、再サインイン・送受信を確認する。

### 5.3 Mac ローカル通知（`hab:notify`）の外向き Long-poll 化（ADR-039）

クラウド HAB Host からは Mac の `127.0.0.1` へ接続できないため、Mac 側 `hab:notify` の設定を更新する：

1. `product.json` の接続先（`mcp_url` / OAuth `resource`）を `https://hab.example.com/hab/mcp/delivery`（resource は `https://hab.example.com/hab/mcp`）へ更新する。
2. `product.json` から `wake` セクションを削除し、外向き Long-poll（既定 `wait_secs: 20`）へ切り替える。
3. Mac 上の不要になった `wake.secret` を削除する。
4. `hab:notify` を再起動し、クラウド側からテストメッセージを送信してカード通知が低遅延で届くことを確認する。

---

## 6. 日常の管理運用とバックアップ・復旧

### 6.1 管理操作（SSH / Tailscale）

日常の管理は VM へ SSH（または Tailscale SSH）して `hab:admin` を実行する。

```sh
# 承認待ちの確認・承認
sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-admin.ts \
  --config /etc/hab/service.local.json pending
sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-admin.ts \
  --config /etc/hab/service.local.json approve --pending <ID> --address <ADDRESS>
```

注意：`hab:admin approve` や `revoke` は `/etc/hab/oauth.local.json` を書き換える。`hab-host.service` は `/etc/hab` を読み取り専用でマウントしているが、SSH 上で実行する `hab:admin` はホスト側の通常マウントで `/etc/hab` へ書き込める。反映後、必要であれば `sudo systemctl restart hab-host.service` で設定を再読込する。

Web ダッシュボードを一時的に使いたい場合は、SSH ポートフォワード経由でオンデマンド起動する（常時公開しない）：

```sh
# ローカル端末から
ssh -L 8799:127.0.0.1:8799 <VM_USER>@<VM_HOST> \
  'sudo -u hab /usr/local/bin/node /opt/hab/release/scripts/hab-dashboard.ts --config /etc/hab/service.local.json --port 8799'
```

### 6.2 定期オンラインバックアップ（`hab-backup.timer`）

[deploy/cloud/hab-backup.service](../../deploy/cloud/hab-backup.service) と [deploy/cloud/hab-backup.timer](../../deploy/cloud/hab-backup.timer) を有効化すると、毎日 04:15 UTC（＋最大 5 分ジッター）に Host を止めずに `--include-secrets --allow-running` で整合スナップショット（SQLite `VACUUM INTO`＋SHA-256 検証）を取得し、14 日分を `/var/backups/hab/` に保持する。

```sh
sudo install -m 0644 /opt/hab/release/deploy/cloud/hab-backup.service /etc/systemd/system/
sudo install -m 0644 /opt/hab/release/deploy/cloud/hab-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hab-backup.timer
sudo systemctl list-timers hab-backup.timer
```

オフサイト保全のため、`/var/backups/hab/` は暗号化転送（`rsync` over SSH / 暗号化オブジェクトストレージ等）で VM 外へ定期退避することを推奨する。

### 6.3 ロールバック（Mac mini へ戻す場合）

クラウド切替直後に問題が発生した場合：

1. クラウド VM 側で `sudo systemctl stop hab-host.service` を実行し、二重稼働を防ぐ。
2. クラウド移行後に新着があった場合は、クラウド VM 側で `hab:backup create --include-secrets` を取得し、Mac mini 側へ `prepare-target`（または差分照合）を行う。新着がない場合は、停止前の Mac mini 状態のまま `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.hab.host.plist"` で再開する。
3. Auth0 とエージェント接続先を旧 URL へ戻す。
