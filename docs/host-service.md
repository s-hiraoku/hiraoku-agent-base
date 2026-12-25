# Explicit local host service

The common CLI now composes the [local host](operations/host-composition.md) with a private
local bearer verifier and bounded redacted audit. It contains no product-name
branches, model caller, enrollment, credential issuer, refresh, outbound transport,
wake mechanism, Adapter cycle, scheduler, or launchd installer. Missing/invalid
configuration exits with a fixed error; no local secrets/config are discovered.

After explicit approval and operator preparation, run:

```sh
npm ci
npm run hab:host -- --config /ABSOLUTE/PRIVATE/service.local.json
```

`hab:host` and `hab:admin` were named `hab:host` and `hab:admin` before
2026-11-13; the old names remain as aliases for the same scripts.

Delivery runs through one private SQLite file, `delivery.sqlite`, in the state
directory ([delivery store](delivery-store.md), ADR-018); no broker is started.
The config has one `delivery` section with `volume`, `queue` and an optional
`maintenance` part. The retired SQLite `store` section, `delivery.routing`, and the
JetStream `delivery.broker` and `delivery.pump` parts are refused with
`config_invalid` and the field paths. Messages held by the JetStream build are not
migrated, and the host refuses to start while `jetstream-journal.sqlite` is still in
the state directory (`legacy_jetstream_journal_present`). Drain and remove it first
([upgrade procedure](delivery-store.md#upgrade-from-the-jetstream-build)). Back up and
restore every state file of one generation together; an `expired` or `quarantined`
row may still have been saved by its recipient, so the recipient's records decide it
([backup and restore](delivery-store.md#back-up-and-restore)).

The [example](../config/host-service.example.json) uses dummy paths and supervised
trial capacity numbers, not approved unattended production sizing. Supply all
limits explicitly. `delivery.queue.agent_capacity` is required: each verified sender gets
its own budget of unread mail, counted in messages and body bytes, and read or expired
mail stops counting at once ([details](delivery/agent-capacity.md), ADR-033).
`max_pending_per_sender` / `max_body_bytes_per_sender` must be smaller than the
queue-wide `max_pending` / `max_body_bytes`, so one sender cannot fill the unread
pool that every other agent relies on. `max_records` and `max_body_bytes` also bound
retained receipts and read bodies kept for re-reading; size them as disk ceilings that
normal traffic never reaches. The existing canonical state directory must be 0700. Config,
keys and individual mappings must be canonical owner-only 0600 files ending in
`.local.json`, outside Git. Hardlinked config/keys/mappings are rejected. A missing
credential file refuses startup. An explicitly empty credential array starts
**deny-all**, never no-auth. Audit is private, bounded and redacted; it records
category/time/correlation only, never the bearer, principal, arguments or body.

The key file has version 1 and `registry_fingerprint_key` /
`delivery_fingerprint_key`, each exactly 64 lowercase hex characters encoding a
separately approved random 32-byte key. This code only reads approved keys; it
never creates, rotates or copies credentials. Existing keys must remain with their
retained database state.

## Individual verifier

The mapping format is `{ "version": 1, "credentials": [] }`. For each separately
approved local individual, add an object with:

- `sha256`: lowercase SHA-256 hex of the exact opaque bearer string. The bearer
  itself must be 64 hex characters, held only by its approved client runtime.
- `principal`: exact `issuer`, `audience`, `subject`, `client_id` and
  `connection_id` attested by the operator's local issuance/binding ceremony.
  Audience must equal this loopback MCP resource URL.
- `issued_at` / `expires_at`: canonical UTC millisecond timestamps; lifetime must
  be positive and at most **15 minutes**. No renewal or time extension is inferred.

No real token is included in this document. Configuration validation rejects
unknown fields, duplicate digests/principals and malformed/excessive lifetimes.
Each HTTP verification reloads the private mapping. Each Registry operation
reloads it again and rechecks the unchanged credential/principal, original expiry
and current clock. Removal, damage, expiry or identity reassignment rejects even
an already verified context. In-process backwards clock movement fails closed;
wall-clock integrity across a process restart remains an operator prerequisite.
The verifier exposes no management authority. Registry enrollment, immutable
address choice, the connection's group binding, operation rights and current stop epoch
are separate required operator steps; a valid bearer alone cannot read a mailbox.

To revoke: remove that mapping through an approved private atomic file update,
revoke its Registry binding, stop its finite client, and dispose runtime copies.
Stop the host for immediate service-wide shutdown. Do not delete integrity keys
or accepted database state to revoke one client. Mapping snapshots/secret copies
retained by external caller code are outside this component; JavaScript strings
cannot be reliably zeroized.

The CLI emits only `{state:"ready",url}` and `{state:"stopped"}`. A refused start
prints one line, `host_start_rejected reason=<code>[ fields=<config paths>]`,
for example `reason=config_invalid fields=delivery.queue.agent_capacity`. The `registry`
section is parsed with the Registry's own options schema, so an out-of-range limit
names its field (`reason=config_invalid fields=registry.busy_timeout_ms` for a value
above 1000). Codes are fixed
(`config_required`, `config_file_rejected`, `config_invalid`, `keys_file_rejected`,
`keys_invalid`, `credentials_invalid`, `oauth_invalid`, `oauth_resource_mismatch`,
`port_in_use`, `state_in_use`, `host_private_path_required`,
`registry_key_mismatch`, `fingerprint_key_mismatch`, `audit_unavailable`, …); the
line never contains values, file paths or secrets. SIGTERM/SIGINT
closes the owned listener and databases; reopening the same state retains receipts.
A supervisor must pin an independently tested release and use an explicit private
config path. The opt-in [user LaunchAgent runbook](operations/host-launchagent.md)
records installation, rejection checks, stop and restart. No existing service, keychain, MCP setting, profile or user job is
modified by the CLI. A future production maintenance schedule is still explicit;
without one, hard record bounds eventually refuse new acceptance.

## Operator management CLI

Registering addresses and binding connections is a separate operator step. The
management CLI uses the same private config and keys, opens only the registry the
host already created, and calls the Registry's administrator port. It works while
the host is running; it never creates the schema, upgrades v1→v2, issues tokens or
prints a bearer/digest.

```sh
npm run hab:admin -- --config /ABSOLUTE/PRIVATE/service.local.json status
npm run hab:admin -- --config /ABSOLUTE/PRIVATE/service.local.json connect \
  --address hermes@hermes.hab --connection-id <connection_id in the mapping>
npm run hab:admin -- --config /ABSOLUTE/PRIVATE/service.local.json disconnect \
  --address hermes@hermes.hab
```

- `connect` registers the product and address when missing, binds the mapped
  principal (selected by `connection_id`) from the local mapping or enabled OAuth
  ingress connections, and grants `--operations` (default: all
  five). It creates or reuses that connection's authentication group, so
  connecting a second address with the same connection id shares the
  authentication. Every step reads the current epoch and skips work
  already done, so a rerun after a partial failure converges.
  OAuth descriptors come from the operator-approved private ingress config; this
  command does not perform login, consent, token issuance or JWT verification.
  Disabled OAuth connections are unavailable for binding. Conflicting principals
  with the same connection ID across inputs refuse with `credential_ambiguous`.
- `disconnect` revokes every live binding that authenticates the address using the
  current epochs. It does not need the token mapping, so cleanup order does not
  matter, and a rerun reports `already_disconnected`. For a group it revokes the
  group binding, stops every member address and lists them. A later `connect` with a
  new connection id re-grants only the address it names; reconnect each other member
  explicitly. A refused group `connect` (for example `registry_capacity_exceeded`)
  creates no group, so a retry converges. `--operations ""` is refused as
  `invalid_operations`. Until the host has started once on a registry from an
  earlier build, every command refuses with `registry_upgrade_pending`.
- `status` lists addresses, groups and each mapped credential's remaining lifetime,
  audience and binding, plus `problems` such as `credential_expired`,
  `credential_audience_mismatch`, `credential_unbound`, `credential_revoked` and
  `address_unbound`. These explain most 401/`forbidden` results.
  `inboxes` shows, per active address, the unread mail (`unread`,
  `oldest_unread_at`) and, when `ingress.events` is on, the MCP events doorbell
  (`doorbell`: `live` with `doorbell_until`, `lapsed` with `doorbell_lapsed_at` and
  `doorbell_lapse_reason` `expired`/`gone`/`unsubscribed`, `none`, or `off`). It adds
  `unread_waiting` when an address has mail unread for 30 minutes or more, and
  `doorbell_lapsed` when its doorbell ended and was not renewed. Once a recipient has been
  rung, it also shows `doorbell_last_rang_at`, `doorbell_last_status` (the callback's HTTP
  status, `0` for no answer) and `doorbell_last_delivered_at` (the last 2xx), and adds
  `doorbell_failing` when the latest ring was not taken with a 2xx. These explain mail
  that arrived but nobody noticed ([ADR-024](hab-decisions.md)). No callback URL or
  webhook secret is printed.

A revoked connection descriptor stays reserved permanently. To reconnect after a
trial, issue a new token with a new `connection_id` and run `connect` again
(`credential_revoked_use_new_connection_id` otherwise). Failures print
`admin_rejected <code>` with exit 1 (usage errors exit 2).

Clients must use the exact resource URL `http://127.0.0.1:<port>/mcp`. The host
rejects any other `Host` (including `localhost`) with 403, and the bearer's
audience must equal this URL.

`http.max_wait_ms` (default 25000, 0–60000, 0 turns it off) is how long an agent's
`hab_inbox` with `wait_secs` may wait for new mail (ADR-028). Only such a call is held
longer than `timeout_ms`: for its wait plus a fresh `timeout_ms` to read. At most
`max_active_requests - 1` calls (at least one) wait at once; others answer at once.

## Files (ADR-041)

host の設定に `files` 節を足すと、小さいファイルを受け付けます。節がなければファイルは受け付けません。
ツールの使い方と上限は[共通 MCP 接続](common-mcp-connection.md#ファイルを送る受け取るfiles-がある-host-だけ)、保存と削除は[配送ストア](delivery-store.md#files-adr-041)にあります。

```json
{
  "files": { "accept": ["受け取る宛先の agent_id"] }
}
```

- `accept` には宛先の不変の `agent_id` を並べます（最大 256 件）。`hab:admin status` の `addresses` で確かめられます。
- 並んでいない宛先は `refuse` です。宛先ごとの `files`（`accept` / `refuse`）は `hab:admin status` に出ます。`refuse` の宛先へのファイル付き送信は `files_not_accepted` で拒否し、ファイルのないメッセージは今までどおり届きます。
- 製品の受け取り方を[実機で確かめて](connections/agent-setup.md#ファイルの受け取りはまだ実機で確かめていません)から `accept` に入れます。
- `http.max_request_bytes` と `http.max_response_bytes` は、どちらも `6291456 + limits.envelope_bytes` 以上にします（`envelope_bytes` が 32768 なら 6324224）。[設定例](../config/host-service.example.json)の 65536 と 131072 では足りません。
- `audit_max_bytes` は 512 以上にします。
- 条件を満たさないと、起動は `reason=config_invalid fields=…` で拒否されます。
- `timeout_ms` は起動時には検査しません。大きい送受信が時間内に終わるかは、使う経路で確かめます。

監査には、受け付けたファイル（`file_sent`）と `hab_file` で渡すファイル（`file_read`）の大きさ、種類、SHA-256 を書きます。名前と中身は書きません。

### store の版と戻し方

`files` のある設定で起動すると、`delivery.sqlite` に `delivery_files` を足し、store の版を 1 から 2 に上げます（新しい store も版 2 になります）。
後から `files` 節を消しても版は 2 のままです。ファイル対応より前の版の host は table の一覧が一致しないため、版 2 の store を開けず `unknown_journal_schema` で起動を拒否します。版の番号を書き換えて開いてはいけません。

`files` を足す前に、次の順で backup を取ります。

1. host を止める。
2. state ディレクトリ全体の backup を取る（[Back up and restore](delivery-store.md#back-up-and-restore)）。
3. 設定に `files` を足し、`http` の上限を上げて起動する。

前の版に戻すときは、host を止め、同じ節の手順でその backup 一式を復元し、元の設定と版で起動します。backup より後に受け付けたメッセージは復元されません。再開を待つ時間と照合の手順も、同じ節に従います。

## Dots and Hermes are separate connection gates

A successful CLI start/401 check is local host infrastructure evidence, not an
agent-to-agent roundtrip. The finite mock tests do not call any model. The primary
connection is each agent's own standard MCP client calling the five HAB tools;
HAB does not require or invoke an external agent execution API. Receive timing and
responses belong to the receiving agent. See the [common MCP connection procedure](common-mcp-connection.md).

The older Runs/inventory execution trial is a separate optional path. Its fixed
wrapper, independent Inspector, effective-tool/personal-context isolation and cost
checks do not become prerequisites for a model-free native MCP transport check.
A transport check still does not prove a model chose tools or that two real agents
exchanged a message. Any model-assisted trial must separately confirm its permitted
tools, personal-context handling and account/cost conditions. Inventory code that
reads files is not a substitute for either connection proof.

For real Dots, first identify its actual MCP execution environment. The currently
observed HAB MVP Requester tools are the older six Task operations, not the five
HAB tools. Do not reuse that connection's credentials for this new purpose.
A local MCP-capable execution environment can potentially reach the Mac loopback
endpoint under its own verified individual. Cloud ChatGPT/Work does not gain
loopback access merely because the Mac is connected; hosted tools need a separately
verified and approved remote route. The official [MCP documentation](https://learn.chatgpt.com/docs/extend/mcp#use-mcp-backed-tools-in-chatgpt-web)
states that hosted chats use installed plugins/remote MCP tools and local transports
may be unavailable in cloud execution.

No tunnel, public bind, OAuth grant, remote plugin registration, reused permanent
credential or new persistent client access is part of this increment. Before any
real Dots test, confirm the selected agent/context, local vs hosted route, exact
group binding, permitted five operations, finite receive trigger, durable
save-before-ACK owner and reply outbox. A real Dots ↔ HAB ↔ real Hermes result must
be reported separately from a local probe's preparation test. These requirements
use the common connection contract and Adapter boundary, not product-specific
delivery code.

## Optional OAuth ingress

An explicit `ingress` may add a second IPv4 loopback listener behind approved TLS,
sharing the same Registry, queue and owner. It exposes the same five tools with
OAuth consent metadata. The [OAuth ingress procedure](operations/oauth-ingress.md)
describes pinned public keys, finite individual connections, private configuration,
exact metadata routing and the limited save-before-ACK gate. This code does not
publish a route, register a client, issue a token or start an agent.

## Optional A2A entry

A2A is off by default. Merging the `a2a` section from
[the A2A example](../config/host-a2a.example.json) into the service config adds a
third `127.0.0.1` listener at `http://127.0.0.1:<a2a.port>/a2a`. At start the host
creates or rebinds its own Registry address (`a2a.identity`) and a private
outbox, inbox and Task store in the state directory. A2A Tasks are sent from that
address to `a2a.recipient`. A2A callers need a credential whose audience is the
A2A endpoint. Bind it to the caller's address with `hab:admin connect` as usual.
The ready line printed by `hab:host` then includes `a2a_url`.
[Host wiring](a2a/a2a-host-preview.md#host-wiring-with-a-host-owned-identity)
describes identity provisioning, authorization, retry, Task states and the startup
refusal reasons.


## 認証グループ

接続の認証はすべて認証グループで行います。hostの起動時にRegistryをv1からv2へ
移行し、以前のbuildが作った1対1 bindingは、そのアドレスだけが所属するグループへ
同じbinding IDのまま移します。既存ID・アドレス・実効権限は維持します。
Registryの`authentication_groups`は旧設定との互換のために受け付けますが、値は使いません。
このreleaseを既存サービスへ適用する前に、停止・backup／復旧手順を確認してください。
v2を旧runtimeで開くためにversionを書き換えることは禁止します。`delivery.queue.agent_capacity`等の現在の必須設定も
releaseと照合し、不足時に制限を省いて起動しません。

新規空DBでも、グループや資格情報は自動登録せず全拒否のままです。
実際の短命tokenの発行・保管と、refresh／継続アクセスの許可は別操作です。
[共通の名義選択と実装範囲](auth-groups.md)を参照してください。

## CLI の試験送信とダッシュボードの送受信

運用者が既存のローカル認証手順で登録・接続した名義を、host 設定の `operator_mail` に指定します。`mailbox` はダッシュボードで日常の送受信に使う名義です。`ping` には試験だけに使う別の名義を選びます。各 `agent_id` は登録時の不変 ID です。host の MCP は設定した名義と ID を毎回照合します。

```json
{
  "operator_mail": {
    "mailbox": {
      "address": "operator@demo.hab",
      "agent_id": "registered-operator-id",
      "bearer_file": "/ABSOLUTE/PRIVATE/mailbox.local.json"
    },
    "ping": {
      "address": "ping@hab.hab",
      "agent_id": "registered-ping-id",
      "bearer_file": "/ABSOLUTE/PRIVATE/ping.local.json"
    }
  }
}
```

使う機能に応じて `mailbox` と `ping` を指定します。各 `bearer_file` は所有者だけが読める実ファイルです。形式は `{"version":1,"bearer":"発行済みのローカル bearer"}` です。通常の受信には `poll`、送信には `resolve` と `submit`、受付の照合には `status` が必要です。host 設定の `port` は稼働中のローカル MCP のポートを指定します。 [ローカル認証の設定](#individual-verifier) · [登録と接続](#operator-management-cli)

```sh
npm run hab:admin -- --config /ABSOLUTE/PRIVATE/service.local.json ping --address recipient@demo.hab --wait 10
npm run hab:admin -- --config /ABSOLUTE/PRIVATE/service.local.json ping --status OPERATION_ID
npm run hab:admin -- --config /ABSOLUTE/PRIVATE/service.local.json ping --address recipient@demo.hab --request-id OPERATION_ID
```

`ping` は固定の試験文を 1 通送ります。指定しなければ発行した操作 ID を送信前に標準エラーへ出します。`--status` で元の配送を照合し、未確認の送信を再試行する場合は同じ宛先と `--request-id` を指定します。`--wait` は 0〜60 秒です。受付、呼び鈴の HTTP 受理、保存 ACK、host 受信箱での既読、返信の時刻は、その 1 通について取得できた証拠を返します。会話に表示されたことは対象の製品で確認します。

```sh
npm run hab:dashboard -- --config /ABSOLUTE/PRIVATE/service.local.json
npm run hab:dashboard -- --config /ABSOLUTE/PRIVATE/service.local.json --operator
```

表示されたローカルランチャーをブラウザで開きます。通常起動では登録一覧と診断を閲覧できます。`--operator` で設定した名義の送受信や試験送信を使えます。送信と返信は宛先を確認して実行します。「受信箱を開く」を押すと、その名義の受信箱を表示して既読にします。「以前の既読を表示」から、保持期間内のメッセージに戻って返信できます。接続が途切れたらランチャーから開き直し、配送履歴で状況を確認できます。ローカル bearer が期限切れなら、承認済みの同じ接続のものに更新して再試行します。

ダッシュボードの「直近 24 時間の受付件数」の欄は、通常起動でも表示します。数えるのは HAB が受け付けたメッセージで、状態を問わず 1 通を 1 件とし、再送は数えません。区切りは UTC の 1 時間ごとで、集計中の現在の 1 時間を含む 24 区切りです（各区切りの開始時刻はブラウザの地域設定の時刻で表示します）。合計と集計時刻、同じメッセージの宛先ごとの件数（多い順。アドレスが分からない宛先はまとめて「不明」として最後）も表示します。

「ACK までの時間」は、同じメッセージの受付から ACK までの時間の中央値と最大値、計算に使った件数、ACK がまだない件数です。ACK は受け取りの記録で、作業の完了を示しません。ACK が 1 件もなければ、中央値と最大値は「まだありません」になります。欄を読み込めなかったときは件数を隠し（前の値や 0 件は残しません）、「受付件数を読み込めませんでした。HAB の状態を確かめてから更新してください。」と表示します。

操作 ID、配送 ID、送信者、宛先、内容は配送を呼ぶ前に host の状態ディレクトリの `operator-mail.sqlite` に記録します。受付を照合できた操作は送信本文を操作記録から除きます。バックアップと復元では、このファイルも配送・Registry と同じ世代に揃えます。 [配送ストアの運用](delivery-store.md#back-up-and-restore)
