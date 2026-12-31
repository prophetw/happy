import * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import { noteDisplayTitle, readDotPlan, type DotPlan } from '@/sync/dotPlans';
import type { DotTodoScope } from '@/sync/dotTodos';
import { referencePattern, references } from './noteReference';
import { type InstructionRef, noteKey } from './instructionReferences';

export function useInstructionNotes(text: string, scope: DotTodoScope | undefined, privateAllowed: boolean, mode: string) {
    const keys = [...new Set(references(text).map(noteKey))].sort().join(',');
    const [titles, setTitles] = React.useState<Record<string, string>>({});
    const [preview, setPreview] = React.useState<DotPlan>();
    const request = React.useRef(0);
    const load = React.useCallback(async (key: string) => {
        const [expected, id] = key.split(':');
        if (!scope || (expected === 'dot' && !privateAllowed)) return;
        const note = await readDotPlan(scope, id).catch(() => undefined);
        if (note && (note.scope ?? 'dot') === expected) return note;
    }, [scope, privateAllowed]);
    const label = (note?: DotPlan) => note ? noteDisplayTitle(note.title, note.body) : '随记不可用';
    React.useEffect(() => {
        let active = true;
        setPreview(undefined);
        if (keys) for (const key of keys.split(',')) {
            void load(key).then(note => {
                if (active) setTitles(old => ({ ...old, [key]: label(note) }));
            });
        }
        return () => { active = false; request.current++; };
    }, [keys, load, mode]);
    React.useEffect(() => setTitles({}), [load]);
    const title = (ref: InstructionRef) => ref.scope === 'dot' && !privateAllowed ? '仅可引用全局随记'
        : titles[noteKey(ref)] ?? '读取随记…';
    const open = async (ref: InstructionRef) => {
        setPreview(undefined);
        const current = ++request.current;
        const key = noteKey(ref);
        const note = await load(key);
        if (current !== request.current) return;
        setTitles(old => ({ ...old, [key]: label(note) }));
        setPreview(note);
    };
    return { title, open, preview, close: () => { request.current++; setPreview(undefined); } };
}

export function InstructionMarkdown({ text, notes }: { text: string; notes: ReturnType<typeof useInstructionNotes> }) {
    const { theme: { colors } } = useUnistyles();
    const refs = references(text);
    if (!refs.length) return <MarkdownView markdown={text} />;
    // Keep user-supplied titles out of Markdown syntax, including table pipes and links.
    let prefix = '〔随记';
    while (text.includes(prefix)) prefix += '·';
    let i = 0;
    const markdown = text.replace(referencePattern, () => prefix + i++ + '〕');
    const marker = new RegExp(prefix + '(\\d+)〕', 'g');
    return <MarkdownView markdown={markdown} renderInline={part => {
        if (!part.includes(prefix)) return;
        const plain = part.replace(marker, (_, index) => '〔' + notes.title(refs[Number(index)]) + '〕');
        const children = part.split(marker).map((piece, index) => {
            if (index % 2 === 0) return piece;
            const ref = refs[Number(piece)];
            const title = notes.title(ref);
            return <Text key={index} accessibilityRole="link" accessibilityLabel={'预览随记：' + title}
                onPress={() => void notes.open(ref)} style={{ color: colors.textLink }}>〔{title}〕</Text>;
        });
        return { text: plain, children };
    }} />;
}

export function InstructionNotePreview({ notes }: { notes: ReturnType<typeof useInstructionNotes> }) {
    const { theme: { colors } } = useUnistyles();
    const note = notes.preview;
    if (!note) return null;
    return <View style={{ maxHeight: 200, padding: 10, borderRadius: 10, backgroundColor: colors.surfaceHigh }}>
        <Pressable accessibilityRole="button" accessibilityLabel="关闭随记预览" onPress={notes.close}>
            <Text style={{ color: colors.textLink, paddingBottom: 8 }} numberOfLines={1}>收起 · {noteDisplayTitle(note.title, note.body)}</Text>
        </Pressable>
        <ScrollView nestedScrollEnabled><MarkdownView markdown={note.body || note.title} /></ScrollView>
    </View>;
}
