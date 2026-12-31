import * as React from 'react';
import { Pressable, Text } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { DOT_WORKER_INSTRUCTIONS_MAX_LENGTH } from '@slopus/happy-wire';
import type { DotTodoScope } from '@/sync/dotTodos';
import { DotInstructionDocument } from './DotInstructionDocument';
import { referencePattern } from './noteReference';

export function FormInstruction({ value, onChangeText, noteScope, duty, editing, disabled }: {
    value: string; onChangeText: (text: string) => void; noteScope?: DotTodoScope;
    duty?: boolean; editing: boolean; disabled: boolean;
}) {
    const { theme: { colors } } = useUnistyles();
    const [draft, setDraft] = React.useState<string>();
    const label = duty ? 'Dot 长期职责' : '执行要求';
    const limit = duty ? 2000 : DOT_WORKER_INSTRUCTIONS_MAX_LENGTH;
    const close = () => setDraft(undefined);
    const error = draft && draft.length > limit ? '超过字数限制。' : duty && !draft?.trim() ? '职责不能为空。' : undefined;
    return <>
        <Pressable accessibilityRole="button" accessibilityLabel={'编辑' + label} disabled={disabled} onPress={() => setDraft(value)}
            style={{ borderRadius: 10, padding: 12, borderColor: colors.divider, borderWidth: 1, gap: 6 }}>
            <Text numberOfLines={3} style={{ color: colors.text }}>{value.replace(referencePattern, '〔随记〕') || '尚未填写'}</Text>
            <Text style={{ color: colors.textLink }}>编辑 · {value.length} / {limit}</Text>
        </Pressable>
        {draft !== undefined && <DotInstructionDocument noteScope={noteScope} privateAllowed={duty && editing} title={label}
            saved={value} editLabel={'编辑' + label} onClose={close}
            scope={(duty ? '仅用于本 Dot 的对话和任务安排。' : '派出的新任务会收到这些要求，留空可清空。') + '保存到表单后，提交 Dot 设置生效。'}
            edit={{ label, testID: duty ? 'dots-form-duty' : 'dots-form-worker-instruction',
                text: draft, original: value, limit, error, blocked: disabled || !!error, onChange: setDraft,
                onSave: () => { onChangeText(draft); close(); } }} />}
    </>;
}
