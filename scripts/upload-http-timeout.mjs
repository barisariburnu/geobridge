import { subscribe } from 'node:diagnostics_channel';

const timeoutMs = Number(process.env.UPLOAD_REQUEST_TIMEOUT_SECONDS) * 1000;

if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0) {
  const configuredServers = new WeakSet();
  // Next's standalone server has a listener-wide request-body timeout.
  subscribe('http.server.request.start', ({ server }) => {
    if (!configuredServers.has(server)) {
      server.requestTimeout = Math.max(server.requestTimeout, timeoutMs);
      configuredServers.add(server);
    }
  });
}
