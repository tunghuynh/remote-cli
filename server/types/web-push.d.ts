/**
 * The part of `web-push` this server uses. The package ships no declarations, so everything that imports it would
 * otherwise need `@ts-nocheck`. Add a member here only when server code starts calling it.
 */
declare module 'web-push' {
  /** Where a push goes: the browser's push-service URL and the keys its payload is encrypted with. */
  type PushTarget = { endpoint: string; keys: { p256dh: string; auth: string } };

  /** Delivery hints the push service honours: seconds a push may wait for an offline device, and how urgent it is. */
  type SendOptions = { TTL?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high' };

  type WebPush = {
    sendNotification(target: PushTarget, payload?: string, options?: SendOptions): Promise<{ statusCode: number }>;
    setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
    generateVAPIDKeys(): { publicKey: string; privateKey: string };
  };

  const webPush: WebPush;
  export default webPush;
}
