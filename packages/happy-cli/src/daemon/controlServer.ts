/**
 * HTTP control server for daemon management
 * Provides endpoints for listing sessions, stopping sessions, and daemon shutdown
 */

import fastify, { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { decodeBase64 } from '@/api/encryption';
import type { TrackedSession, SessionEncryptionData, CodexSessionSleepRequest, CodexSessionSleepDecision } from './types';
import { spawnAgents, type SpawnSessionOptions, type SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import type { AutomationCreateBinding } from './automationCreate';
import type { UnusedSessionRequest, UnusedSessionResult } from './unusedFirstSession';

const automationCreateBindingSchema = z.object({
  requestID: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  launchID: z.uuid(),
});

export function startDaemonControlServer({
  getChildren,
  stopSession,
  spawnSession,
  requestShutdown,
  onHappySessionWebhook,
  onHappySessionStartupFailed,
  onCodexSessionSleep,
  onReleaseUnusedSession,
  getConnectionStatus,
  isMachineVerified,
}: {
  getChildren: () => TrackedSession[];
  stopSession: (sessionId: string) => boolean;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  requestShutdown: () => void;
  onHappySessionWebhook: (sessionId: string, metadata: Metadata, encryption?: SessionEncryptionData, automationCreate?: AutomationCreateBinding, wakeAfterSeq?: number) => void | boolean | Promise<void | boolean>;
  onHappySessionStartupFailed?: (pid: number, errorMessage: string) => void;
  onCodexSessionSleep?: (input: CodexSessionSleepRequest) => Promise<CodexSessionSleepDecision>;
  onReleaseUnusedSession?: (input: UnusedSessionRequest) => Promise<UnusedSessionResult>;
  getConnectionStatus?: () => { machineId: string; cliVersion: string; serverUrl: string; connected: boolean };
  isMachineVerified?: () => boolean;
}): Promise<{ port: number; stop: () => Promise<void> }> {
  return new Promise((resolve) => {
    const app = fastify({
      logger: false // We use our own logger
    });

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();
    if (isMachineVerified) {
      app.addHook('onRequest', async (request, reply) => {
        // Older CLIs probe /list for daemon ownership while the Relay is starting.
        if (!isMachineVerified() && !['/list', '/status', '/stop'].includes(request.routeOptions.url ?? '')) {
          return reply.code(503).send({ error: 'AUTOMATION_MACHINE_NOT_READY' });
        }
      });
    }

    typed.post('/status', async () => getConnectionStatus?.() ?? { machineId: null, connected: false });

    const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
    typed.post('/session-release-unused', {
      schema: { body: z.strictObject({
        sessionId: id, machineID: id, grantID: id, createRequestID: z.string().regex(/^ht_first_[a-f0-9]{64}$/),
        sendRequestID: z.string().regex(/^ht_[a-f0-9]{64}$/), apply: z.boolean(), at: z.number().int().positive(),
        proof: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
      }) },
    }, async request => onReleaseUnusedSession
      ? onReleaseUnusedSession(request.body)
      : { releaseState: 'skipped', reason: 'unavailable' });

    typed.post('/session-hibernate', {
      schema: {
        body: z.object({
          sessionId: z.string().min(1).max(256),
          pid: z.number().int().positive(),
          threadId: z.string().min(1).max(256),
          afterSeq: z.number().int().positive(),
          proof: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
          trigger: z.literal('idle').optional(),
          resume: z.object({ permissionMode: z.string().min(1).max(128).optional(), model: z.string().min(1).max(256).optional(),
            effort: z.string().min(1).max(32).optional() }).strict().optional(),
        }),
        response: { 200: z.object({ status: z.enum(['accepted', 'rejected']), reason: z.string().optional() }) },
      },
    }, async (request) => onCodexSessionSleep
      ? onCodexSessionSleep(request.body)
      : { status: 'rejected' as const, reason: 'Session sleep is unavailable on this daemon' });

    typed.post('/session-startup-failed', {
      schema: {
        body: z.object({
          pid: z.number().int().positive(),
          errorMessage: z.string().min(1),
        }),
        response: { 200: z.object({ status: z.literal('ok') }) },
      },
    }, async (request) => {
      const { pid, errorMessage } = request.body;
      onHappySessionStartupFailed?.(pid, errorMessage);
      return { status: 'ok' as const };
    });

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any(),
          encryption: z.object({
            encryptionKey: z.string(),
            encryptionVariant: z.enum(['legacy', 'dataKey']),
            seq: z.number(),
            metadataVersion: z.number(),
            agentStateVersion: z.number(),
          }).optional(),
          automationCreate: automationCreateBindingSchema.optional(),
          wakeAfterSeq: z.number().int().positive().optional(),
        }),
        response: {
          200: z.object({
            status: z.literal('ok'),
            automationCreate: automationCreateBindingSchema.optional(),
            wakeAfterSeq: z.number().int().positive().optional(),
          }),
          409: z.object({ error: z.literal('SESSION_REGISTRATION_MISMATCH') }),
        }
      }
    }, async (request, reply) => {
      const { sessionId, metadata, encryption, automationCreate, wakeAfterSeq } = request.body;

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);

      let encryptionData: SessionEncryptionData | undefined;
      if (encryption) {
        encryptionData = {
          encryptionKey: decodeBase64(encryption.encryptionKey),
          encryptionVariant: encryption.encryptionVariant,
          seq: encryption.seq,
          metadataVersion: encryption.metadataVersion,
          agentStateVersion: encryption.agentStateVersion,
        };
      }

      if (wakeAfterSeq !== undefined) {
        if (automationCreate || await onHappySessionWebhook(sessionId, metadata, encryptionData, undefined, wakeAfterSeq) !== true) {
          return reply.code(409).send({ error: 'SESSION_REGISTRATION_MISMATCH' });
        }
        return { status: 'ok' as const, wakeAfterSeq };
      }
      const accepted = automationCreate ? await onHappySessionWebhook(sessionId, metadata, encryptionData, automationCreate)
        : await onHappySessionWebhook(sessionId, metadata, encryptionData);
      if (accepted === false || (automationCreate && accepted !== true)) return reply.code(409).send({ error: 'SESSION_REGISTRATION_MISMATCH' });

      return { status: 'ok' as const, ...(automationCreate ? { automationCreate } : {}) };
    });

    // List all tracked sessions
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number()
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return { 
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => ({
            startedBy: child.startedBy,
            happySessionId: child.happySessionId!,
            pid: child.pid
          }))
      }
    });

    // Stop specific session
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string()
        }),
        response: {
          200: z.object({
            success: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Stop session request: ${sessionId}`);
      const success = stopSession(sessionId);
      return { success };
    });

    // Spawn new session
    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional(),
          agent: z.enum(spawnAgents).optional(),
          permissionMode: z.string().optional(),
          modelMode: z.string().optional(),
          effortLevel: z.string().optional(),
          environmentVariables: z.record(z.string(), z.string()).optional(),
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional()
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional()
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}, agent=${agent || 'default'}`);
      const result = await spawnSession({ directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            approvedNewDirectoryCreation: true
          };
        
        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return { 
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };
        
        case 'error':
          reply.code(500);
          return { 
            success: false,
            error: result.errorMessage
          };
      }
    });

    // Stop daemon
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop daemon request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering daemon shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

    app.listen({ port: 0, host: '127.0.0.1' }, (err, address) => {
      if (err) {
        logger.debug('[CONTROL SERVER] Failed to start:', err);
        throw err;
      }

      const port = parseInt(address.split(':').pop()!);
      logger.debug(`[CONTROL SERVER] Started on port ${port}`);

      resolve({
        port,
        stop: async () => {
          logger.debug('[CONTROL SERVER] Stopping server');
          await app.close();
          logger.debug('[CONTROL SERVER] Server stopped');
        }
      });
    });
  });
}
