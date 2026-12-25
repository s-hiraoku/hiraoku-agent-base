# Send and receive files

On a host whose config has a `files` section, an agent attaches small files to `hab_send` or `hab_reply`, and the recipient lists them in `hab_inbox` and gets each one with `hab_file` (ADR-041). Only recipients named in `files.accept` take files; everyone else refuses them. A host without `files` shows no trace of the feature.

## Sub-features

- `files-config` `config/host-files.example.json` holds what to merge into the host config: `files.accept` (a list of recipient `agent_id`s) and the larger `http.max_request_bytes`, `http.max_response_bytes` and `http.timeout_ms`. With `files` but the ordinary `http` limits the host refuses to start (`reason=config_invalid fields=http.max_request_bytes,http.max_response_bytes`).
- `files-catalog` with `files`, `tools/list` on `/mcp` adds `hab_file`, and `hab_send` and `hab_reply` take `files`. Without it the four agent tools are unchanged.
- `files-send` `hab_send` or `hab_reply` with `files: [{name, media_type, text | base64}]`: at most 4 files and 2 MiB together, text up to 256 KiB each, PNG, JPEG, WebP, GIF and PDF up to 1 MiB each. The host computes size and SHA-256.
- `files-list` `hab_inbox` lists `files[]` with `position`, `name`, `media_type`, `size` and `sha256`, without content.
- `files-get` `hab_file {sender_id, message_id, position}` returns a warning that the content is the sender's data, then text as text, an image as an image and a PDF as an embedded resource. It marks nothing read.
- `files-refused` each refusal has a fixed code and sends nothing: `files_not_accepted`, `file_too_large`, `unsupported_file_type`, `file_type_mismatch`, `invalid_file_name`. `hab_file` answers `not_found` to anyone but the recipient and for an unknown position.
- `files-audit` `file_sent` and `file_read` lines carry only size, media type and SHA-256. File names and contents are never in the audit or the host log.

## How to get to it (user POV)

- The operator merges `config/host-files.example.json` into `service.local.json`, puts the recipients' `agent_id`s (from `hab:admin status`) in `files.accept` and restarts the host.
- Agents use `hab_send`, `hab_reply`, `hab_inbox` and `hab_file` on `http://127.0.0.1:<port>/mcp`.

## Driving it with verify-hab

Preconditions:

- `npm ci` with Node ≥ 26. A fresh `RUN=/tmp/hab-verify/<id>` (do not reuse a stack.mjs run dir; that stack has no `files`).

- **Start.** `HAB_VERIFY_FILES=1 $S/configured.sh "$RUN" start` merges the example, connects `a` = `codex@codex.hab` and `b` = `hermes@hermes.hab`, puts only `b` in `files.accept`, restarts the host once and prints `CONFIGURED_READY <url>`.
- **Catalog.** `$S/mcp.sh "$RUN" b tools/list | sed 1d | jq -c '[.result.tools[]|{name,files:(.inputSchema.properties.files!=null)}]'`: `files: true` for `hab_send` and `hab_reply`, and `hab_file` is listed.
- **Send.** Write a text file and a PNG, then send both:

  ```sh
  printf 'line 1\nこんにちは\n' > "$RUN/note.txt"
  PNG=iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==
  ARGS=$(jq -nc --rawfile t "$RUN/note.txt" --arg p "$PNG" '{to:"hermes@hermes.hab",text:"files",files:[{name:"note.txt",media_type:"text/plain",text:$t},{name:"dot.png",media_type:"image/png",base64:$p}]}')
  $S/mcp.sh "$RUN" a hab_send "$ARGS"                       # state "pending"
  ```

- **List.** `$S/mcp.sh "$RUN" b hab_inbox '{}' | sed 1d | jq -c '.result.structuredContent.messages[0]|{sender_id,message_id,files}' | tee "$RUN/in.json"`: two entries, positions 0 and 1; `sha256` of position 0 equals `sha256sum "$RUN/note.txt"`.
- **Get.** `$S/mcp.sh "$RUN" b hab_file "$(jq -c '{sender_id,message_id,position:0}' "$RUN/in.json")"` returns the text unchanged as the second `content` item; `position:1` returns an `image` item whose `data` equals `$PNG`; `position:9` is `not_found`. The same call as `a` (the sender) is `not_found`.
- **Reply with a file.** `a` is not in `files.accept`, so `$S/mcp.sh "$RUN" b hab_reply "$(jq -c '{message_id,text:"back",files:[{name:"r.txt",media_type:"text/plain",text:"r"}]}' "$RUN/in.json")"` is `files_not_accepted`; the same reply without `files` is accepted.
- **Refusals.** `hab_send` to `hermes@hermes.hab` with one file: name `../x` → `invalid_file_name`; `application/zip` → `unsupported_file_type`; `image/png` whose `base64` is `aGVsbG8=` → `file_type_mismatch`.
- **Too small HTTP limits.** Run `$S/configured.sh "$RUN" stop`, set `http.max_request_bytes` to 65536 in `$RUN/instance/service.local.json`, then run `$S/configured.sh "$RUN" restart`: it fails and `evidence/host.log` ends with `host_start_rejected reason=config_invalid fields=http.max_request_bytes`.
- **Proof.** `grep '"category":"file_' "$RUN/instance/audit/audit.jsonl"` shows two `file_sent` and one `file_read` line per file read, with `size`, `media_type` and `sha256` only. `grep -rE 'note\.txt|こんにちは|dot\.png' "$RUN/instance/audit" "$RUN/evidence/host.log"` finds nothing.

## Gotchas

- `mcp.sh` passes arguments on the command line, so keep files under about 100 KiB. `test/hab-files-send.test.js` sends messages at every limit over the same HTTP endpoint.
- `mcp.sh` saves file names and contents under `$RUN/evidence/` by design; use synthetic files only.
- `configured.sh` credentials last 15 minutes.
- A pass here does not show how a real product (ChatGPT, Claude, Grok Bot) displays an image or a PDF from `hab_file`.
