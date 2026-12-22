import {
  isValidConnectHost as isValidHttpHostname,
  normalizeValidatedHttpAuthority,
  parseConnectHostPort,
} from '../shared/connectHost';

export { isValidHttpHostname };

const MAX_HOST_LENGTH = 253;

/**
 * Validate a radio host passed over IPC. Shared by the Electron main process and the headless
 * server so both reject the same inputs.
 */
export function validateHttpHost(host: unknown): asserts host is string {
  if (typeof host !== 'string' || host.length === 0 || host.length > MAX_HOST_LENGTH) {
    throw new Error('Invalid host');
  }
  const normalized = normalizeValidatedHttpAuthority(host);
  if (!normalized) {
    throw new Error('Invalid host format');
  }
  const bareHost = parseConnectHostPort(normalized, 0).host;
  if (!isValidHttpHostname(bareHost)) {
    throw new Error('Invalid host format');
  }
}
