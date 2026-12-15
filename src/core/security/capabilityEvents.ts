// The server subscribes once. A deployment reset withdraws all published
// capabilities together, before any replacement endpoints can be authorized.
let notify: (() => Promise<void>) | undefined;
let published = false;
export function onCapabilityChange(listener: () => Promise<void>) {
  notify = listener;
}
export async function capabilityChanged() {
  published = true;
  await notify?.().catch(() => {});
}
export function withdrawCapabilities() {
  if (published) void notify?.().catch(() => {});
  published = false;
}
