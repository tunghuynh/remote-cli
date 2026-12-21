/**
 * The server's answer to a `chat.inject` (a message sent while a turn runs):
 * accepted — the running turn will read it — or refused, in which case the
 * composer queues it for the next turn. The realtime handler reads the frames
 * and the composer owns the pending messages, so this small bus joins them
 * without threading a callback through ChatInterface.
 */
export type InjectResult = { clientMessageId: string; accepted: boolean };

const listeners = new Set<(result: InjectResult) => void>();

export function onInjectResult(listener: (result: InjectResult) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportInjectResult(result: InjectResult): void {
  for (const listener of [...listeners]) {
    listener(result);
  }
}
