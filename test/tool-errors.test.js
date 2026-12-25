import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isPublicToolError,
  explainToolError,
} from "../src/messaging/tool-errors.ts";

const FALLBACK =
  "The operation failed. It may or may not have taken effect; check with hab_status before retrying.";

const PUBLIC_CODES = [
  "forbidden",
  "invalid_request",
  "invalid_contract",
  "unsupported_version",
  "capacity_exceeded",
  "idempotency_conflict",
  "invalid_reference",
  "expired_before_acceptance",
  "clock_skew",
  "not_found",
  "invalid_ack",
  "ack_idempotency_conflict",
  "kind_not_allowed",
  "unknown_address",
  "recipient_unavailable",
  "recipient_absent",
  "reply_target_not_found",
  "reply_target_expired",
  "text_too_long",
  "files_not_accepted",
  "file_too_large",
  "unsupported_file_type",
  "file_type_mismatch",
  "invalid_file_content",
  "invalid_file_name",
  "file_size_mismatch",
  "file_sha256_mismatch",
];

const NOT_PUBLIC = [
  "",
  "unknown_code",
  "FORBIDDEN",
  "toString",
  "constructor",
  "__proto__",
  "hasOwnProperty",
  "valueOf",
];

test("every public tool error code is recognised and has its own explanation", () => {
  const explanations = new Set();
  for (const code of PUBLIC_CODES) {
    assert.equal(isPublicToolError(code), true, code);
    const explanation = explainToolError(code);
    assert.equal(typeof explanation, "string", code);
    assert.ok(explanation.length > 0, code);
    assert.notEqual(explanation, FALLBACK, code);
    explanations.add(explanation);
  }
  assert.equal(explanations.size, PUBLIC_CODES.length);
});

test("unknown codes and Object.prototype names fall back to the generic message", () => {
  for (const code of NOT_PUBLIC) {
    assert.equal(isPublicToolError(code), false, JSON.stringify(code));
    assert.equal(explainToolError(code), FALLBACK, JSON.stringify(code));
  }
});
