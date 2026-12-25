/** Audit categories and sink shared by the host HTTP and MCP entry points. */
export type AuditCategory =
  | "request"
  | "auth_denied"
  | "authenticated"
  | "method"
  | "access_denied"
  | "rate_limited"
  | "resource_rejected"
  | "tool_started"
  | "tool_succeeded"
  | "tool_error"
  | "file_read"
  | "file_sent"
  | "transport_error"
  | "anomaly"
  | "aggregate";
/** All the audit keeps about a file (ADR-041): never its name or content. */
export interface AuditFile {
  size: number;
  media_type: string;
  sha256: string;
}
export interface AuditSink {
  /**
   * `reason` is a fixed refusal code (`/^[a-z][a-z0-9_]{0,47}$/`), never a body or secret.
   * It comes with `tool_error` and `auth_denied` (why a credential was refused), and with
   * `method` it is the fixed code of the MCP method a caller asked for (`mcpMethodCode`). With
   * `authenticated` it is instead the operator-registered connection ID
   * (`/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/`), never a token, claim, subject or client ID.
   */
  record(
    category: AuditCategory,
    correlation: string,
    reason?: string,
    /**
     * Only with `file_read` (handed out) and `file_sent` (accepted). `file_sent` is written
     * for each file of every successful hab_send or hab_reply, so a `request_id` retry that
     * gets the stored receipt writes it again: the lines do not count accepted messages.
     */
    file?: AuditFile,
  ): void | Promise<void>;
  check?(): void;
  note?(category: AuditCategory): void;
}
export type ToolFinish = (
  outcome: "tool_succeeded" | "tool_error",
) => Promise<void>;
export interface SecurityContext {
  correlation: string;
  beginTool(): Promise<ToolFinish>;
  record(category: AuditCategory): Promise<void>;
}
