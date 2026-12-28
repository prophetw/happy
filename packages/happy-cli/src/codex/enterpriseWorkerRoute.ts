import { createHmac } from 'node:crypto';
import { join } from 'node:path';

// This short-lived loopback route belongs to one managed grant on the same isolated Happy profile.
// Neither the Control job nor Relay messages contain the secret, credentials or host paths.
export function workerRouteFile(home: string, grant: string) {
    if (!/^[a-f0-9-]{36}$/.test(grant)) throw Error('enterprise_worker_grant_invalid');
    return join(home, '.enterprise-worker-' + grant + '.json');
}

export function workerKey(secret: string, route: string) {
    return createHmac('sha256', secret).update(route).digest('base64url');
}
