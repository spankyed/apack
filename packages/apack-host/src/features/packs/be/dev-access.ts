// Capability binding for dev pack asks (`DEV_RELOAD`, `DEV_INSTALL`): mirrors `bindSettingsRequest`.
// Only the server's Control RPC layer (which checks `appEnv === 'development' | 'test'`) marks an ask's args
// object, so untrusted windows or packs cannot invoke dev pack operations over `@apackdev/link`.

const authorizedDevRequests = new WeakSet<object>();

export function authorizeDevPackRequest<T extends object>(args: T): T {
  authorizedDevRequests.add(args);
  return args;
}

export function isDevPackRequestAuthorized(args: object): boolean {
  return authorizedDevRequests.has(args);
}
