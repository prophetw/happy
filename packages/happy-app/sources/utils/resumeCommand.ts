export type ResumeCommandMetadata = {
    path?: string | null;
    os?: string | null;
    flavor?: string | null;
    claudeSessionId?: string | null;
    codexThreadId?: string | null;
    agyConversationId?: string | null;
    agyAcpSessionId?: string | null;
    agyEngine?: string | null;
    codebuddySessionId?: string | null;
    client?: { id?: string | null } | null;
    capabilities?: { resume?: boolean | null } | null;
};

export type ResumeCommandBlock = {
    lines: string[];
    copyText: string;
};

function quotePosixPath(path: string): string {
    return `'${path.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShellPath(path: string): string {
    return `'${path.replace(/'/g, `''`)}'`;
}

function isWindows(metadata: ResumeCommandMetadata): boolean {
    return metadata.os?.toLowerCase() === 'win32';
}

function buildResumeInvocation(metadata: ResumeCommandMetadata): string | null {
    if (metadata.client?.id === 'rig' || metadata.capabilities?.resume === false) {
        return null;
    }
    if ((metadata.flavor === 'codex' || metadata.flavor === 'openai' || metadata.flavor === 'gpt') && metadata.codexThreadId) {
        return `happy codex --resume ${metadata.codexThreadId}`;
    }
    if ((metadata.flavor === 'agy' || metadata.flavor === 'antigravity') && metadata.agyAcpSessionId) {
        const quote = isWindows(metadata) ? quotePowerShellPath : quotePosixPath;
        return `happy agy --engine acp --resume ${quote(metadata.agyAcpSessionId)}`;
    }
    if ((metadata.flavor === 'agy' || metadata.flavor === 'antigravity') && metadata.agyConversationId) {
        if (metadata.agyEngine === 'acp') return null;
        const engine = metadata.agyEngine === 'sdk' ? '--engine sdk ' : '';
        return `happy agy ${engine}--resume ${metadata.agyConversationId}`;
    }
    if (metadata.flavor === 'codebuddy' && metadata.codebuddySessionId) {
        const quote = isWindows(metadata) ? quotePowerShellPath : quotePosixPath;
        return `happy codebuddy --resume ${quote(metadata.codebuddySessionId)}`;
    }
    if (metadata.claudeSessionId) {
        return `happy claude --resume ${metadata.claudeSessionId}`;
    }
    return null;
}

function buildChangeDirectoryCommand(metadata: ResumeCommandMetadata): string | null {
    const path = metadata.path?.trim();
    if (!path) {
        return null;
    }

    return isWindows(metadata)
        ? `Set-Location -LiteralPath ${quotePowerShellPath(path)}`
        : `cd ${quotePosixPath(path)}`;
}

export function buildResumeCommandBlock(metadata: ResumeCommandMetadata): ResumeCommandBlock | null {
    const invocation = buildResumeInvocation(metadata);
    if (!invocation) {
        return null;
    }

    const changeDirectoryCommand = buildChangeDirectoryCommand(metadata);
    const lines = changeDirectoryCommand
        ? [changeDirectoryCommand, invocation]
        : [invocation];

    return {
        lines,
        copyText: lines.join('\n'),
    };
}

export function buildResumeCommand(metadata: ResumeCommandMetadata): string | null {
    const commandBlock = buildResumeCommandBlock(metadata);
    if (!commandBlock) {
        return null;
    }
    return commandBlock.lines.join(isWindows(metadata) ? '; ' : ' && ');
}
