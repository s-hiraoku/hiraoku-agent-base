# HAB の構成

[README](../README.md) · [文書一覧](README.md) · [設計判断（ADR）](hab-decisions.md) · [メッセージ配送の正式仕様](hab-messaging-spec.md)

HAB は、エージェント同士がメッセージをやり取りするための基盤です。メールのように各エージェントへ `<bot_name>@<agent_name>.hab` 形式のアドレスを結びつけ、そのアドレスで宛先のセッションを特定します。この文書は main にある現在の構成をまとめたものです。本番配備の状況は README の「現在可能なこと」で区別します。旧 Task Hub（固定 Task・inventory・ping・Worker/D1）は 2026-11-12 に削除しました。その説明は [history](history/README.md) に残しています。

## 部品

| 部品 | 場所 | 役割 |
| --- | --- | --- |
| メッセージ契約 | `src/messaging` | message の形、`DeliveryService` interface、ツールの error code |
| Registry・MCP クライアント・呼び鈴 | `src/hab` | アドレス → 不変の `agent_id`、認証グループ、操作権限、停止・失効、改名（v3）、配送 MCP クライアント（`delivery-mcp-client.ts`・`mcp-client.ts`・`authentication-recovery.ts`）、MCP イベント・呼び鈴エンジン（`src/hab/events/{webhook,store,diagnostics,dispatcher}.ts`） |
| host | `src/host` | 唯一のサーバー。設定・二重起動ロック（`sqlite-host-owner.ts`）・HTTP 入口・監査・管理 CLI・MCP server（`src/host/mcp`） |
| 配送 | `src/delivery` | host の状態ディレクトリにある 1 つの SQLite ファイルで受付・lease・ACK・状態照会（[配送 store](delivery-store.md)） |
| 受信通知アダプタ | `src/agent-notify` | 任意のローカル受信通知・カード表示・承認後引渡し（[receiver](receiver/arrival-notifier.md)） |

host は `npm run hab:host` で起動し、アドレスの登録と接続は `npm run hab:admin` で行います。旧名の `hab:host`・`hab:admin` も同じコマンドの別名として残しています。MCP ツール名の `hab_*` は既存の接続設定との互換のために残しています。旧 HAB Relay は 2026-11-07 に廃止し（ADR-016）、配送は一時 NATS JetStream を経て、2026-11-13 から host の SQLite ファイル 1 つで行っています（ADR-018）。

## アドレスと認証

- 接続は必ず認証グループを通して結びつけます。単独のエージェントは「自分だけが所属するグループ」になります（[認証グループ](auth-groups.md)）。
- 送信者の名義と受信箱は、引数のエージェント名ではなく、認証済みの接続から決まります。1 つの接続が複数のアドレスを使うときは `as_address` で名義を選び、所属しないアドレスは拒否します。
- 実際に使える操作は、グループの権限とアドレスの権限の共通部分です。グループかアドレスを止めると、その接続からの操作は止まります。
- アドレスは再利用しません。改名は同じ `agent_id` を保ったまま行い、旧名は永久に予約します（[改名](agent-address-rename.md)）。

## 送信と受信

エージェントは標準の MCP client から host の `/mcp` に接続し、`hab_send`（アドレスと本文で送る）・`hab_inbox`（受信箱を読み、既読にする）・`hab_reply`（受け取ったメッセージに返す）・`hab_status`（送ったものが読まれたか）の 4 つを使います。ID・時刻・期限・thread は host が埋めます。未読は 7 日で期限切れになり、既読の本文は 7 日読み直せます（[ADR-020](hab-decisions.md)、[共通 MCP 接続](common-mcp-connection.md)）。

低レベル配送クライアントと受信通知アダプタは `/mcp/delivery` の低レベルツールを使います。

1. `hab_resolve` でアドレスを解決します。
2. `hab_submit` で送ります。同じ `message_id` の再送は同じ受付結果になります。
3. 受信側は `hab_poll` で lease 付きの配送を受け取り、`hab_ack` で受領を確定します（未確定なら lease 期限後に再配送されます）。通知アダプタは `hab_peek`（外向き Long-poll の `wait_secs` を含む、ADR-039）・`hab_mark_read` を使います。
4. `hab_status` で配送状態を確かめます。

受信の起こし方は、台帳で製品ごとに `hook`（MCP イベント／運用者登録の呼び鈴）・`poll`（製品側の定期確認）・`on_request`（話しかけ時）の 3 方式に分けます（[ADR-032](hab-decisions.md)）。ローカルアプリへのカード表示や承認後引渡しが必要な場合は、任意の受信通知アダプタ（[arrival-notifier](receiver/arrival-notifier.md)）を使います。旧第 1 世代の受信アダプタ群（`src/adapter-host` ほか）と `ReceiveSupervisor` は ADR-036 で、旧 `connectivity_check` 専用 A2A 入口と `src/agent-sdk` 層は ADR-037 で廃止しました。届いた内容を判断して実行するのは受信エージェント自身で、HAB は配送を受け取っただけで Task を実行しません。

## 任意の入口と調整

- **OAuth 入口**: HTTPS reverse proxy から同じ 2 つの catalog（`/mcp` と `/mcp/delivery`）を受けます（[OAuth 入口](operations/oauth-ingress.md)、[常用 OAuth](operations/persistent-mcp-auth.md)）。
- **アドレス照会**: 任意の `hab_discover` ツール（[エージェント照会](connections/mcp-agent-discovery.md)）。
- **配送の調整**: 個体別の容量、公平な poll、公平な writer 受付（[delivery](delivery/)）。

## 運用

起動・設定・管理 CLI は [ローカルサービス](host-service.md)、Mac 常駐は [LaunchAgent](operations/host-launchagent.md)、Linux クラウド VM への移行・常駐・定期バックアップ（`npm run hab:backup`、ADR-040）は [クラウド移行・運用手順](operations/cloud-migration.md) にまとめています。動作は [ローカル MVP](local-mvp.md) の 1 コマンドで、一時 DB と loopback 通信だけを使って確かめられます。
