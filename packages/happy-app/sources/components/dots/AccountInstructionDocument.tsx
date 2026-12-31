import * as React from 'react';
import { DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH, DOT_WORKER_INSTRUCTIONS_MAX_LENGTH, type DotGlobalInstructions } from '@slopus/happy-wire';
import { saveDotGlobalInstructions, saveDotWorkerInstructions, type useDotGlobalInstructions } from '@/sync/dotGlobalInstructions';
import type { DotTodoScope } from '@/sync/dotTodos';
import { DotInstructionDocument } from './DotInstructionDocument';

type Account = { server: string; token: string };
type Draft = { base: DotGlobalInstructions; text: string };
export function AccountInstructionDocument({ account, kind, source, noteScope, insert, startEditing, close }: {
    account: Account; kind: 'global' | 'account'; source: ReturnType<typeof useDotGlobalInstructions>;
    noteScope?: DotTodoScope; insert?: string; startEditing?: boolean; close: () => void;
}) {
    const global = kind === 'global';
    const limit = global ? DOT_GLOBAL_INSTRUCTIONS_MAX_LENGTH : DOT_WORKER_INSTRUCTIONS_MAX_LENGTH;
    const label = global ? '全局偏好' : '通用执行要求';
    const description = global ? '所有 Dot 从下一轮起遵循，用于回复和安排任务，不会自动附给派出的任务。'
        : '所有 Dot 派出的新任务都遵循。首次派发时确定版本，不改变权限。';
    const [draft, setDraft] = React.useState<Draft>();
    const [message, setMessage] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const pending = React.useRef(false);
    const initial = React.useRef(startEditing || !!insert);
    const { value, acceptSaved, reload } = source;
    React.useEffect(() => {
        if (!value || !initial.current) return;
        initial.current = false;
        setDraft({ base: value, text: insert ? [value.text, insert].filter(Boolean).join('\n\n') : value.text });
    }, [value, insert]);
    const latest = draft && value && value.version > draft.base.version ? value : undefined;
    const text = draft?.text ?? '';
    const normalize = (input: string) => global || input.trim() ? input : '';
    const blocked = !draft || saving || !!latest || text.length > limit || normalize(text) === normalize(draft.base.text);
    const save = async () => {
        if (!draft || blocked || pending.current) return;
        pending.current = true;
        setSaving(true);
        setMessage('');
        try {
            const write = global ? saveDotGlobalInstructions : saveDotWorkerInstructions;
            const result = await write(account.server, account.token, draft.base.version, normalize(text));
            acceptSaved(result.current);
            if (result.saved) {
                setDraft(undefined);
                setMessage('已保存');
                reload();
            }
        } catch { setMessage('暂时无法确认保存结果，草稿已保留。可以重试。'); }
        finally { pending.current = false; setSaving(false); }
    };
    const notice = value === null ? '读取失败，请重试。' : !value ? '正在读取…' : message;
    return <DotInstructionDocument title={label} noteScope={noteScope} saved={value?.text ?? draft?.base.text ?? ''}
        notice={notice} scope={description + '留空保存即可清空。' + (value && value.version >= 0 ? ' · v' + value.version : '')}
        onClose={close} onCancel={() => { setDraft(undefined); setMessage(''); }}
        editLabel={value === null ? '重新读取' : '编辑' + label} blocked={value === undefined}
        onEdit={() => { if (!value) reload(); else { setMessage(''); setDraft({ base: value, text: value.text }); } }}
        edit={draft ? {
            label, testID: global ? 'global-instructions-input' : 'worker-instructions-input', text,
            original: draft.base.text, limit, blocked, saving,
            error: latest ? label + '已在别处修改，草稿已保留。请核对已保存版本。'
                : text.length > limit ? '原文过长，请缩短至 ' + limit + ' 字以内。' : undefined,
            rebase: latest && (() => { setDraft({ base: latest, text }); setMessage(''); }),
            onChange: next => { setDraft({ ...draft, text: next }); setMessage(''); },
            onSave: () => void save(),
        } : undefined} />;
}
