/**
 * In-process signal for hab_inbox and hab_peek waits (ADR-028, ADR-039). The host service
 * calls `notify` with the recipient of every message it accepted; any waiting hab_inbox or
 * hab_peek wakes and reads again through the normal authorized path. The signal carries no
 * body, sender or message ID, and a wake is only a hint: the waiter always re-reads.
 *
 * One waiter per (agent, channel): a newer wait on the same channel ends the older one so
 * retries cannot pile up held requests, while an agent's hab_inbox wait and its notifier's
 * hab_peek wait do not displace each other.
 */
export type InboxWake = "arrived" | "timeout" | "superseded" | "aborted";
export type InboxWaitChannel = "inbox" | "peek";
type Waiter = { finish: (wake: InboxWake) => void };
export class InboxArrivals {
  readonly #waiters = new Map<string, Map<InboxWaitChannel, Waiter>>();
  /** A message for `recipientId` was accepted. Wakes after the current call stack, i.e. after the commit. */
  notify(recipientId: string) {
    const channels = this.#waiters.get(recipientId);
    if (!channels || channels.size === 0) return;
    const list = [...channels.values()];
    setImmediate(() => {
      for (const waiter of list) waiter.finish("arrived");
    });
  }
  /** Waits until a message for `agentId` is accepted, `ms` passes, a newer wait starts or `signal` aborts. */
  wait(
    agentId: string,
    ms: number,
    signal?: AbortSignal,
    channel: InboxWaitChannel = "inbox",
  ): Promise<InboxWake> {
    this.#waiters.get(agentId)?.get(channel)?.finish("superseded");
    if (signal?.aborted) return Promise.resolve("aborted");
    return new Promise((resolve) => {
      let done = false;
      const waiter: Waiter = {
        finish: (wake) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const channels = this.#waiters.get(agentId);
          if (channels?.get(channel) === waiter) {
            channels.delete(channel);
            if (channels.size === 0) this.#waiters.delete(agentId);
          }
          resolve(wake);
        },
      };
      const onAbort = () => waiter.finish("aborted");
      const timer = setTimeout(() => waiter.finish("timeout"), Math.max(0, ms));
      signal?.addEventListener("abort", onAbort, { once: true });
      let channels = this.#waiters.get(agentId);
      if (!channels) {
        channels = new Map();
        this.#waiters.set(agentId, channels);
      }
      channels.set(channel, waiter);
    });
  }
  /** Ends the open wait for `(agentId, channel)`, if any, as superseded. Returns whether there was one. */
  supersede(agentId: string, channel: InboxWaitChannel = "inbox"): boolean {
    const waiter = this.#waiters.get(agentId)?.get(channel);
    waiter?.finish("superseded");
    return waiter !== undefined;
  }
  /** How many waits are open, for tests and operators. */
  get waiting() {
    let total = 0;
    for (const channels of this.#waiters.values()) total += channels.size;
    return total;
  }
}
