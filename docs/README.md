# 文書一覧

[README](../README.md)

最初に [HAB の構成](architecture.md) を読み、次に目的に合う文書へ進んでください。

## 設計

| 文書 | 内容 |
| --- | --- |
| [HAB の構成](architecture.md) | 部品、アドレスと認証、送受信の流れ |
| [設計思想](hab-principles.md) | 分業、疎結合、費用の制約 |
| [製品仕様](hab-product-spec.md) | 登録・宛先選択・状態表示などの製品要件 |
| [メッセージ配送の正式仕様](hab-messaging-spec.md) | store-and-forward、個体認証、ACK、期限 |
| [配送 store](delivery-store.md) | host の SQLite ファイル 1 つによる配送の保存と運用 |
| [設計判断（ADR）](hab-decisions.md) | 採用・不採用・保留の判断と理由 |
| [エージェントの接続と導入を簡単にする](plans/agent-connection-and-receive.md) | doctor、承認待ちからの登録、呼び鈴の台帳化、製品レシピと onboard の実装計画 |
| [製品ごとの Auth0 アプリ作成をなくす](plans/auth0-dcr.md) | DCR で製品が Auth0 にアプリを自分で作り、HAB の承認待ちを関所にする設計と計画 |
| [小さいファイルをエージェント間で送る](plans/file-parts.md) | ADR-041 の実装計画。契約、保存、宛先の設定、MCP、文書の順の作業と実機確認 |
| [セキュリティ](hab-security.md) | 認証、権限、秘密、公開境界 |

## 接続と運用

| 文書 | 内容 |
| --- | --- |
| [共通 MCP 接続](common-mcp-connection.md) | 新しいエージェントをつなぐ手順 |
| [認証グループ](auth-groups.md) | 接続とアドレスの結びつけ方 |
| [アドレスの改名](agent-address-rename.md) | 同じ ID を保った改名と旧名の扱い |
| [ローカルサービス](host-service.md) | host の起動・設定・管理 CLI |
| [ローカル MVP](local-mvp.md) | 1 コマンドで動作を確かめる手順 |
| [実際のエージェントを使う接続試験](operations/native-trial.md) | 起動前から後片付けまでの手順と試験票 |

## 分野別

| フォルダ | 内容 |
| --- | --- |
| [connections](connections/) | 製品ごとの接続手順（Claude Code、Grok Bot）とアドレス照会。全エージェントの設定手順は[エージェントを HAB につなぐ](connections/agent-setup.md) |
| [operations](operations/) | host の常駐、OAuth 入口、Auth0 の手順と復旧、[samwise による剪定](operations/samwise.md) |
| [receiver](receiver/) | 受信 supervisor と受信側の任意部品 |
| [delivery](delivery/) | 容量、公平な poll、writer 受付 |
| [a2a](a2a/) | A2A 入口 |
| [history](history/README.md) | 削除したコードの説明、試験記録、過去の計画 |
