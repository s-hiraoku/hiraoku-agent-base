/**
 * NotifierHab over HTTP MCP at the delivery endpoint (`/mcp/delivery`), with the
 * recipient's own credential: hab_peek to list unread mail and hab_mark_read to mark a
 * decided message read by (sender_id, message_id). It never calls hab_reply: answering
 * belongs to the user's own session.
 */
import { MessagingError } from "../messaging/delivery-service.ts";
import { HabMcpClient } from "../hab/mcp-client.ts";
import type { HabMcpClientOptions } from "../hab/mcp-client.ts";
import { peekResultSchema } from "./contract.ts";
import type { NotifierHab, PeekOptions, PeekPage } from "./contract.ts";

class Endpoint extends HabMcpClient {
  call(
    tool: "hab_peek" | "hab_mark_read",
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    return this.requestTool(tool, args, signal);
  }
}

export class HabNotifierClient implements NotifierHab {
  readonly #delivery: Endpoint;
  readonly #ready: () => string | undefined | Promise<string | undefined>;
  /**
   * `delivery.policy.resource_url` is the delivery endpoint, such as `…/mcp/delivery`.
   * `ready` runs before each call and names why the call cannot be made yet, such as
   * `token_expired`; the call then fails with that code and sends nothing. It may be async,
   * such as a token refresh.
   */
  constructor(
    delivery: HabMcpClientOptions,
    ready: () => string | undefined | Promise<string | undefined> = () =>
      undefined,
  ) {
    this.#delivery = new Endpoint(delivery);
    this.#ready = ready;
  }
  async #call(
    tool: "hab_peek" | "hab_mark_read",
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const problem = await this.#ready();
    if (problem) throw new MessagingError(problem);
    return this.#delivery.call(tool, args, signal);
  }
  async peek(
    limit: number,
    after?: string,
    options?: PeekOptions,
  ): Promise<PeekPage> {
    const waitSecs =
      options?.wait_secs !== undefined && options.wait_secs > 0
        ? options.wait_secs
        : undefined;
    const parsed = peekResultSchema.safeParse(
      await this.#call(
        "hab_peek",
        {
          limit,
          ...(after !== undefined ? { after } : {}),
          ...(waitSecs !== undefined ? { wait_secs: waitSecs } : {}),
        },
        options?.signal,
      ),
    );
    if (!parsed.success) throw new MessagingError("transport_failed");
    return parsed.data;
  }
  async markRead(messageId: string, senderId: string): Promise<boolean> {
    const value = (await this.#call("hab_mark_read", {
      sender_id: senderId,
      message_id: messageId,
    })) as { sender_id?: unknown; message_id?: unknown; read?: unknown };
    // read: false means HAB no longer offers it to this recipient (expired, past the 7-day
    // re-read window, or no longer authorized); anything else must name the message asked for.
    if (
      value.sender_id !== senderId ||
      value.message_id !== messageId ||
      typeof value.read !== "boolean"
    )
      throw new MessagingError("transport_failed");
    return value.read;
  }
}
