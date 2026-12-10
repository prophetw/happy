import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useMemo, useState } from 'react';
import { readDotDispatchModels } from '@slopus/happy-wire';
import type { DotDispatchModelsValue } from './dotDispatchModelsKv';

export { saveDotDispatchModelsPolicy, type DotDispatchModelsValue } from './dotDispatchModelsKv';

/**
 * Account-level visibility for Dot dispatch, read from the same account KV the
 * worker instructions use. The daemon reads the same record with the account
 * token, so a save applies to that account's own machines and nothing else.
 */
export function useDotDispatchModelsPolicy(server: string, token: string | undefined) {
    const scope = useMemo(() => ({ server, token }), [server, token]);
    const [result, setResult] = useState<{ scope: typeof scope; value: DotDispatchModelsValue | null }>();
    const [attempt, setAttempt] = useState(0);
    useFocusEffect(useCallback(() => {
        if (!scope.token) return;
        const controller = new AbortController();
        let focused = true;
        const timer = setTimeout(() => controller.abort(), 8000);
        setResult(undefined);
        readDotDispatchModels(scope.server, scope.token, controller.signal).then(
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
