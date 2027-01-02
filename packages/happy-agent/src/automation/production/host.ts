import { createGateway } from '../rest/gateway';
import { happyOwnerVerifier } from '../rest/auth';
import { ProofClient } from '../rest/client';
import { loadControlSkills } from '../rest/skills';
import { ApiError } from '../rest/schema';
import { hostConfigSchema, type HostConfig } from './config';
import { EncryptedCredentialProvider, type SecretProvider } from './secrets';
import { mountHttpMcp } from './httpMcp';
import { oauthVerifier } from './oauth';

/** All validation/provider checks precede listen. Imported libraries never start a server. */
export async function prepareHost(input: HostConfig, audit: Parameters<typeof createGateway>[0]['audit'], injectedProvider?: SecretProvider) {
    const config = hostConfigSchema.parse(input);
    const provider = injectedProvider ?? (config.secrets ? new EncryptedCredentialProvider(config.secrets.keys, config.secrets.credentialsDirectory) : undefined);
    let gateway: ReturnType<typeof createGateway> | undefined;
    try {
        const mcp = config.mcp;
        const skills = mcp ? await loadControlSkills() : undefined;
        const bindings = mcp && 'oauth' in mcp ? await Promise.all(mcp.bindings.map(async b => {
            const registration = config.clients.find(c => c.id === b.clientID);
            if (!registration || !provider) throw new ApiError('MCP_REGISTRATION_REQUIRED');
            const identity = await provider.identity(b.identityRef, b.clientID, registration.publicKey);
            return { ...b, registration, client: new ProofClient(mcp.controlURL, identity, 'client') };
        })) : [];
        gateway = createGateway({ directory: config.stateDirectory, origin: config.origin, additionalBrowserOrigins: config.additionalBrowserOrigins, siteOwnerUserID: config.siteOwnerUserID, clients: config.clients, workers: config.workers,
            httpMcp: !!mcp, serviceTokenMcp: !!mcp && 'mode' in mcp, maxGrantMs: config.maxGrantMs, serviceTokens: config.serviceTokens,
            ipRateLimit: config.ipRateLimit, serviceClientRateLimit: config.serviceClientRateLimit,
            verifyOwner: happyOwnerVerifier(config.relayURL), audit });
        if (mcp && 'oauth' in mcp) mountHttpMcp(gateway.app, { resource: mcp.oauth.resource, issuer: mcp.oauth.issuer,
            oauthScope: mcp.oauth.scope, verify: oauthVerifier(mcp.oauth), bindings, skills: skills! });
        else if (mcp) mountHttpMcp(gateway.app, { mode: 'service-token-v1', resource: `${config.origin}/happy-control/mcp`,
            controlURL: `http://${config.listen.host}:${config.listen.port}/happy-control/v1`, allowLoopback: true,
            authenticateService: gateway.authenticateService, skills: skills! });
        // Readiness validates store/proofs/audit; it intentionally does not require a grant (bootstrap).
        gateway.app.addHook('onClose', async () => { await provider?.close(); });
        await gateway.app.ready();
        return gateway;
    } catch (error) {
        await gateway?.app.close(); await provider?.close();
        // Operator diagnostics are fixed error codes only; never propagate config/provider text.
        throw Object.assign(new ApiError('CONTROL_STARTUP_REJECTED', 503), { startupReason: error instanceof ApiError ? error.code : 'INTERNAL_ERROR' });
    }
}
export async function startHost(config: HostConfig, audit: Parameters<typeof createGateway>[0]['audit']) {
    const host = await prepareHost(config, audit);
    try { await host.app.listen(config.listen); return host; }
    catch { await host.app.close(); throw new ApiError('CONTROL_LISTEN_FAILED', 503); }
}
