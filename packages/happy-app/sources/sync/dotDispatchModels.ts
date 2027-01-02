import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useMemo, useState } from 'react';
import { readDotDispatchModels, type DotDispatchModelsPolicy } from '@slopus/happy-wire';
import {
    saveDotDispatchModelsPolicy as saveDotDispatchModelsPolicyRaw,
    type DotDispatchModelsSaveCrypto,
    type DotDispatchModelsValue,
} from './dotDispatchModelsKv';
import {
    collectAuthorizedDotKvRecipientKeys,
    createAppDotKvOpenCrypto,
    createAppDotKvSealCrypto,
    getAppDotKvReadOptions,
    shouldRequireStrictDotKvEncryption,
} from './dotKvCrypto';
import { sync } from './sync';

export type { DotDispatchModelsSaveCrypto, DotDispatchModelsValue };

export async function saveDotDispatchModelsPolicy(
    server: string,
    token: string,
    version: number,
    policy: DotDispatchModelsPolicy | null,
    defaultsVersion?: number,
    machineId?: string,
    cryptoOverride?: DotDispatchModelsSaveCrypto,
): Promise<{ saved: boolean; current: DotDispatchModelsValue }> {
    let crypto = cryptoOverride;
    if (!crypto) {
        const encryption = sync.encryption;
        if (!encryption) throw Error('dot_dispatch_models_encryption_required');
        const open = createAppDotKvOpenCrypto(encryption);
        if (!open) throw Error('dot_dispatch_models_encryption_required');
        crypto = {
            ownerPublicKey: encryption.contentDataKey,
            recipientKeys: collectAuthorizedDotKvRecipientKeys(encryption, { machineId }),
            seal: createAppDotKvSealCrypto(),
            open,
            requireEncrypted: shouldRequireStrictDotKvEncryption(),
        };
    }
    return saveDotDispatchModelsPolicyRaw(server, token, version, policy, defaultsVersion, machineId, crypto);
}

export function useDotDispatchModelsPolicy(server: string, token: string | undefined, machineId?: string) {
    const scope = useMemo(() => ({ server, token, machineId }), [server, token, machineId]);
    const [result, setResult] = useState<{ scope: typeof scope; value: DotDispatchModelsValue | null }>();
    const [attempt, setAttempt] = useState(0);
    useFocusEffect(useCallback(() => {
        if (!scope.token) return;
        const controller = new AbortController();
        let focused = true;
        const timer = setTimeout(() => controller.abort(), 8000);
        setResult(undefined);
        const readOptions = getAppDotKvReadOptions(sync.encryption);
        readDotDispatchModels(scope.server, scope.token, controller.signal, scope.machineId, readOptions).then(
            value => { if (focused) setResult({ scope, value }); },
            () => { if (focused) setResult({ scope, value: null }); },
        ).finally(() => clearTimeout(timer));
        return () => { focused = false; controller.abort(); clearTimeout(timer); };
    }, [scope, attempt]));
    return {
        value: result?.scope === scope ? result.value : undefined,
        reload: () => setAttempt(value => value + 1),
        acceptSaved: (value: DotDispatchModelsValue) => setResult({ scope, value }),
    };
}
