import * as React from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getServerUrl } from '@/sync/serverConfig';
import { useDotGlobalInstructions, useDotWorkerInstructions } from '@/sync/dotGlobalInstructions';
import type { DotTodoScope } from '@/sync/dotTodos';
import { readDotDirectory } from './useDotFilePages';
import { AccountInstructionDocument } from './AccountInstructionDocument';

export function SettingsInstructionDocument({ kind, close }: { kind: 'global' | 'account'; close: () => void }) {
    const { credentials, isAuthenticated } = useAuth();
    const server = getServerUrl();
    const token = isAuthenticated ? credentials?.token : undefined;
    const global = useDotGlobalInstructions(server, kind === 'global' ? token : undefined);
    const account = useDotWorkerInstructions(server, kind === 'account' ? token : undefined);
    const [scope, setScope] = React.useState<DotTodoScope>();
    React.useEffect(() => {
        let current = true;
        setScope(undefined);
        if (token) void readDotDirectory(undefined, () => current).then(directory => {
            if (current) setScope(directory.dots[0]);
        }, () => {});
        return () => { current = false; };
    }, [server, token]);
    if (!token) return null;
    return <AccountInstructionDocument key={JSON.stringify([server, token, kind])} account={{ server, token }} kind={kind}
        source={kind === 'global' ? global : account} noteScope={scope} close={close} startEditing />;
}
