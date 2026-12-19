import { it, expect } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { preferredProfile, personalAssistant, verifyComputer, verifyRegistration, type Local } from './windowsDot';

const key = 'fixture-public';
const a = { id: 'A', hasApiKey: true, protocol: 'openai-responses', defaultModel: 'choice' };
const b = { ...a, id: 'B' };
function setup() {
    const registration = { publicKey: key, id: 'local', userID: 'owner', machineID: 'machine', projects: [{ directory: 'home' }] };
    const enrollment = { id: 'here', userID: 'owner', digest: 'd', challenge: 'c', registration,
        workerFingerprint: createHash('sha256').update(key).digest('hex') };
    return { worker: { registration, status: { paired: true, userID: 'owner', machineID: 'machine', workerID: 'local',
        projectMapping: { effectiveProjectDir: 'home' }, providers: { profiles: [a, b] },
        executors: { codex: { authenticated: false } }, enrollment } } } as unknown as Local;
}
it('keeps the same request across concurrent starts in one workspace', () => {
    const id = randomUUID();
    expect(personalAssistant(id)).toEqual(personalAssistant(id));
    expect(personalAssistant(id).requestId).not.toBe(personalAssistant(randomUUID()).requestId);
});
it('never approves siblings or changes of identity, fingerprint or directory', async () => {
    const data = setup(), st = verifyComputer(data, data, 'owner'), entry = st.enrollment!;
    expect(await verifyRegistration(st, key, entry)).toBe(entry);
    for (const change of [{ id: 'other' }, { userID: 'another' }, { digest: 'different' }, { challenge: 'stale' },
        { workerFingerprint: 'wrong' }, { registration: { ...entry.registration, machineID: 'other' } },
        { registration: { ...entry.registration, projects: [] } }]) {
        await expect(verifyRegistration(st, key, { ...entry, ...change })).rejects.toThrow('mismatch');
    }
    expect(() => verifyComputer(data, data, 'another')).toThrow('mismatch');
    st.projectMapping.effectiveProjectDir = 'different';
    expect(() => verifyComputer(setup(), data, 'owner')).toThrow('mismatch');
});
it('honors a binding, prefers official login over guessing and ignores unusable providers', () => {
    const st = setup().worker.status!;
    expect(preferredProfile(st)).toBeUndefined();
    st.executors.codex.boundProviderId = 'B';
    expect(preferredProfile(st)).toBe(b);
    st.providers.profiles = [{ ...st.providers.profiles[0] }, { ...st.providers.profiles[1], protocol: 'anthropic-messages' }];
    expect(preferredProfile(st)).toBeUndefined();
    st.executors.codex.boundProviderId = undefined;
    expect(preferredProfile(st)?.id).toBe('A');
    st.executors.codex.authenticated = true;
    expect(preferredProfile(st)).toBeUndefined();
});
