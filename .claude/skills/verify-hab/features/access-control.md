# Access control

Every host call must carry a bearer that maps to a verified, active agent connection. Requests without one, or with an unknown one, are refused at the HTTP layer before any tool runs.

## Sub-features

- `auth-missing` no `Authorization` header → HTTP 401 with `WWW-Authenticate: Bearer`; `audit.jsonl` gets an `auth_denied` line with `reason` `bearer_missing`.
- `auth-malformed` an `Authorization` header that is not `Bearer <token>`, or longer than 8192 characters → HTTP 401 with `reason` `bearer_malformed`.
- `auth-unknown` unknown bearer → HTTP 401; the `auth_denied` line has `reason` `credential_rejected` (an OAuth ingress names why instead, e.g. `client_not_registered`, `scope_missing`, `audience_mismatch`), never the token.
- `method-code` every authenticated request also writes a `method` line whose code names the MCP method (`tools_list`, `tools_call`, `prompts_list`, `resources_read_ui`, `subscriptions_listen`, `notifications_message`, …; the table follows the MCP SDK's client methods and notifications). A method outside the table is `other`; a refused one is followed by exactly one `resource_rejected` line on the same correlation (not two). The caller's method string and URI are never written.
- `auth-scoped` an authenticated agent only sees its own receipts (see `send-status` in [send-message.md](./send-message.md)).

## How to get to it (user POV)

- Any `POST /mcp` call (agent tools: `hab_send`, `hab_inbox`, `hab_reply`, `hab_status`, optional `hab_discover`) or `POST /mcp/delivery` call (delivery tools: `hab_resolve`, `hab_submit`, `hab_status`, `hab_poll`, `hab_ack`, `hab_peek`, `hab_mark_read`), plus `tools/list` on either endpoint.

## Driving it with verify-hab

Preconditions:

- Baseline run, doctor OK.

- **No token & malformed token.** Run `$S/mcp.sh "$RUN" none tools/list` and `$S/mcp.sh "$RUN" none hab_poll`; both print `HTTP 401` and the saved `.headers` file has `www-authenticate: Bearer`. Also send a non-Bearer header: `curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$(jq -r .url "$RUN/instance/state.json")" -H 'Content-Type: application/json' -H 'Authorization: Basic dGVzdA==' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'` → `401`.
- **Unknown token.** Run `$S/mcp.sh "$RUN" BAD tools/list`. `HTTP 401`. `grep auth_denied "$RUN/evidence/audit.jsonl"` shows `bearer_missing`, `bearer_malformed`, and `credential_rejected`. Each accepted request also writes an `authenticated` line whose `connection` is the registered connection ID (`verify-a`, `verify-b`, …), never the token.
- **Known token.** Run `$S/mcp.sh "$RUN" a tools/list` (`HTTP 200`, agent catalog `hab_inbox, hab_reply, hab_send, hab_status`), `HAB_CATALOG=delivery $S/mcp.sh "$RUN" a tools/list` (`HTTP 200`, 7 delivery tools at `/mcp/delivery`), and an authenticated tool call `$S/mcp.sh "$RUN" a hab_inbox '{}'` (`HTTP 200`).
- **Method codes.** After those calls, `grep '"category":"method"' "$RUN/evidence/audit.jsonl"` shows both `tools_list` and `tools_call`. POST `{"jsonrpc":"2.0","id":9,"method":"prompts/list","params":{}}` with `Bearer verify-a` to the stack URL: HTTP 405, a `method` line `prompts_list`, then one `resource_rejected` on the same correlation. A made-up method such as `x-private/probe` is recorded as `other` and the string does not appear in `audit.jsonl`.
- **Proof.** Keep the saved `.res`/`.headers` files from the calls above. Run `node $S/inspect.mjs "$RUN" after-auth`: no `messages` and no `delivery_audit` rows were created by the refused calls.

## Gotchas

- The tokens are synthetic (`verify-a|b|c`). A pass proves the gateway refuses unauthenticated calls, not that production Auth0 binding works.
- A shipped host with no valid credential answers `tools/list` with HTTP 401. A valid local credential that is not connected to a Registry address still lists the full static agent or delivery catalog; authorization is checked when a tool is called (typically `forbidden` until connect). That path is covered by [configured-host.md](./configured-host.md), not a separate fixed-port Hub binary.
