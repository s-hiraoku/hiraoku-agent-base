/**
 * Public entry for HAB MCP Events (ADR-022): re-exports the split webhook, SQLite store,
 * diagnostics/reminder projection, and dispatcher modules.
 */
export {
  HAB_EVENT_NAME,
  habEventDefinition,
  CALLBACK_ENDPOINT_ERROR,
  HabEventError,
  habEventParamSchemas,
  isForbidden,
  webhookKey,
  signWebhook,
  doorbellSecret,
  isPublicAddress,
  callbackUrl,
  operatorCallbackUrl,
  createLoopbackPost,
  createHttpsPost,
  createWebhookPost,
} from "./events/webhook.ts";
export type { WebhookPost } from "./events/webhook.ts";

export { HabEventStore } from "./events/store.ts";
export type {
  Arrival,
  RegisteredDoorbell,
  StaticDoorbell,
} from "./events/store.ts";

export { readDoorbells } from "./events/diagnostics.ts";
export type { DoorbellState, InboxReminder } from "./events/diagnostics.ts";

export { HabEvents } from "./events/dispatcher.ts";
export type { HabEventOptions, HabEventSource } from "./events/dispatcher.ts";
