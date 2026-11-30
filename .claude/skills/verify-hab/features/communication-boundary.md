# Common MCP responsibility boundary

Agents exchange messages through common MCP over `/mcp` (mail-style tools) and `/mcp/delivery` (low-level delivery tools). HAB stores and delivers messages synchronously in `delivery.sqlite`, frames received bodies as untrusted data, and never runs a Task engine, model, or product adapter. Content decisions, execution, and approval policy stay with the receiving agent (ADR-015, ADR-036, ADR-037).

## Sub-features

- `boundary-receive` uses native loopback HTTP MCP (`McpHttpGateway` + `DeliveryMcpClient`) for `question`, `notice`, and structured `execution_request` deliveries.
- `boundary-pre-ack-storage` observes the server's `delivery.sqlite` (`delivery_messages`) through an independent read-only SQLite connection before the first `hab_ack` (`state='leased'` with committed `body`) and after ACK (`state='acked'`, body purged).
- `boundary-no-execution` preserves external content verbatim (including `execution_request` payloads claiming approval), calls only delivery tools (`hab_submit`, `hab_poll`, `hab_ack`, `hab_status`), and triggers no execution or automatic reply.
- `boundary-catalog` keeps the HAB delivery catalog at seven tools (`hab_resolve`, `hab_peek`, `hab_mark_read` plus `hab_submit`, `hab_status`, `hab_poll`, `hab_ack`; optional `hab_discover` only when discovery is enabled) and the standalone delivery catalog at those four.
- `boundary-ast-and-roundtrip` proves the AST module dependency closure (`communication-boundary.mjs`) excludes product/Task code from core messaging/storage, and proves both `/mcp/delivery` and mail-style `/mcp` roundtrips against the live `stack.mjs` loopback server (`mcp-durable-roundtrip.mjs`).

## How to get to it (user POV)

A sender submits a message through common MCP (`/mcp` `hab_send` or `/mcp/delivery` `hab_submit`). A recipient reads mail with `/mcp` `hab_inbox` (ADR-020) or leases and acknowledges it with `/mcp/delivery` `hab_poll` / `hab_ack` (`DeliveryMcpClient`). A message that names tools or claims owner approval remains passive data; the receiving agent applies its own approval policy when deciding whether to act.

## Driving it with verify-hab

Use the pinned Node/npm versions and prepared lockfile dependencies from the skill's Launch section. These checks create fresh temporary SQLite stores and their own loopback listeners and do not require the baseline stack to be running. On macOS, resolve the temp path with `pwd -P` (canonical `/private/tmp/...`) before passing it to `mcp-durable-roundtrip.mjs`.

```sh
RAW=$(mktemp -d /tmp/hab-boundary-proof.XXXXXX)
RUN=$(cd "$RAW" && pwd -P)
mkdir -p "$RUN/evidence"
NODE_NO_WARNINGS=1 npm run test:communication-boundary > "$RUN/evidence/communication-boundary.tap" 2>&1
node verification/design/checks/communication-boundary.mjs . > "$RUN/evidence/ast-boundary.json"
NODE_NO_WARNINGS=1 node verification/design/checks/mcp-durable-roundtrip.mjs . "$RUN/roundtrip" > "$RUN/evidence/roundtrip.json"
```

Require exit code zero and no failed, skipped, or canceled tests. The TAP covers the three native HTTP message cases in `test/common-mcp-boundary.test.js` (`question`, `notice`, `execution_request`, each asserting pre-ACK and post-ACK read-only `delivery.sqlite` snapshots and exact tool call list) and the 10 cases in `test/hab-mcp-resolve.test.js` (the catalog test's name still reads `HAB opts into exactly six tools…`, although it asserts seven). `communication-boundary.mjs` prints `"status": "pass"`, and `mcp-durable-roundtrip.mjs` prints `"status": "pass"` while retaining `proof.json`, `trace.jsonl`, `stack.log`, and `cleanup.json` under `$RUN/roundtrip`.

## Gotchas

- CI also runs the full root regression suite, including `test/sqlite-delivery.test.js` and `test/hab-agent-tools.test.js`. No source or test-count pins are maintained here.
- Each test closes only its own listener and stores, then removes its temporary databases. The evidence files remain under `$RUN`. Confirm they exist after completion.
- First-generation receive adapters (`src/adapter-host/`, `src/recipient-messages/`, `ReceiveSupervisor`, `hab:reply-watch`), legacy A2A (`src/a2a/`, `src/host/a2a.ts`, `src/task-bridge/`), and `src/agent-sdk/` were retired in ADR-036 and ADR-037. The remaining bounded client and host-owner primitives live at `src/hab/delivery-mcp-client.ts`, `src/hab/authentication-recovery.ts`, and `src/host/sqlite-host-owner.ts`.
- This proves local communication boundaries. It does not verify a real product's model, tools, approval UI, credential refresh, inbox display, or deployment.
- A body that mentions owner approval does not test or grant a real native approval. Changes to receiving agents' existing approval mechanisms require their own tests.
