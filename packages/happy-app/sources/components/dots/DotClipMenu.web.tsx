import * as React from 'react';
import { useUnistyles } from 'react-native-unistyles';
import { clipActions, sessionClipActions, type ClipMenu, type ClipSource } from '@/sync/dotClip';

const { createPortal } = require('react-dom');

function readSelection(sessionId: string) {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const parent = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : range.startContainer as Element;
    const root = parent?.closest<HTMLElement>('[data-dot-clip]');
    if (!root || !root.contains(range.endContainer)) return;
    const source: ClipSource = JSON.parse(root.dataset.dotClip!);
    if (source.sessionId !== sessionId) return;
    const rect = range.getBoundingClientRect();
    if (!rect.height || rect.bottom < 0 || rect.top > innerHeight) return;
    // Let the browser retain rendered block boundaries and code indentation.
    const copy = document.createElement('div');
    copy.style.cssText = 'position:fixed;left:-10000px;top:0;white-space:pre-wrap;pointer-events:none';
    copy.append(range.cloneContents());
    copy.querySelectorAll('button,[role=button],[data-testid=code-copy],[data-testid=code-language]').forEach(node => node.remove());
    copy.querySelectorAll('[data-testid=markdown-marker]').forEach(node => node.remove());
    copy.querySelectorAll<HTMLElement>('[data-testid=markdown-paragraph]').forEach(node => node.style.display = 'block');
    document.body.append(copy);
    const text = copy.innerText.replace(/^\n+|\n+$/g, '');
    copy.remove();
    if (text.trim()) return { source, text, rect, root };
}

export function DotClipMenu({ sessionId, act, ordinary }: ClipMenu & { sessionId: string }) {
    const { theme: { colors } } = useUnistyles();
    const [clip, setClip] = React.useState<ReturnType<typeof readSelection>>();
    const used = React.useRef(false);
    React.useEffect(() => {
        let timer: ReturnType<typeof setTimeout>, dragging = false;
        const hide = () => { clearTimeout(timer); setClip(undefined); };
        const schedule = () => {
            clearTimeout(timer);
            if (!dragging) timer = setTimeout(() => { used.current = false; setClip(readSelection(sessionId)); }, 90);
        };
        const down = (e: PointerEvent) => {
            if ((e.target as Element).closest('[data-clip-menu]')) return;
            dragging = true;
            hide();
        };
        const up = () => { if (dragging) { dragging = false; schedule(); } };
        const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') hide(); };
        document.addEventListener('pointerdown', down, true);
        document.addEventListener('pointerup', up, true);
        document.addEventListener('pointercancel', up, true);
        document.addEventListener('selectionchange', schedule);
        document.addEventListener('keydown', escape);
        window.addEventListener('scroll', hide, true);
        window.addEventListener('resize', hide);
        return () => {
            clearTimeout(timer);
            document.removeEventListener('pointerdown', down, true);
            document.removeEventListener('pointerup', up, true);
            document.removeEventListener('pointercancel', up, true);
            document.removeEventListener('selectionchange', schedule);
            document.removeEventListener('keydown', escape);
            window.removeEventListener('scroll', hide, true);
            window.removeEventListener('resize', hide);
        };
    }, [sessionId]);
    if (!clip || !clip.root.isConnected || clip.source.sessionId !== sessionId) return null;
    const { rect } = clip;
    const width = Math.min(innerWidth - 16, ordinary ? 228 : 366);
    const gap = matchMedia('(pointer: coarse)').matches ? 38 : 10;
    const left = Math.max(8, Math.min(innerWidth - width - 8, rect.left + (rect.width - width) / 2));
    const height = width < (ordinary ? 200 : 320) ? 90 : 48;
    const top = rect.top > gap + height + 8 ? rect.top - height - gap : Math.min(rect.bottom + gap, innerHeight - height - 8);
    return createPortal(<div data-clip-menu role="toolbar" aria-label="选文操作"
        onMouseDown={e => e.preventDefault()} onPointerDown={e => e.stopPropagation()}
        style={{ position: 'fixed', left, top, width, boxSizing: 'border-box', zIndex: 2147483647, display: 'flex',
            flexWrap: 'wrap', padding: 3, userSelect: 'none', borderRadius: 13, background: colors.surface,
            border: '1px solid ' + colors.divider, boxShadow: '0 4px 22px #0003' }}>
        {(ordinary ? sessionClipActions : clipActions).map(label => <button key={label} type="button"
            style={{ flex: '1 0 auto', padding: '0 4px', minHeight: 40, fontSize: 13, border: 0, borderRadius: 9,
                background: 'transparent', color: label === '加入待继续' ? colors.textLink : colors.text, cursor: 'pointer' }}
            onMouseEnter={e => e.currentTarget.style.background = colors.surfaceHigh}
            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
            onClick={() => {
                if (used.current) return;
                used.current = true;
                setClip(undefined);
                window.getSelection()?.removeAllRanges();
                act(label, clip.source, clip.text);
            }}>{label}</button>)}
    </div>, document.body);
}
