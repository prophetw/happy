import Color from 'color';
import type { Theme } from '@/theme';

// Mix the app's status colors toward its foreground so small labels stay readable.
export function dotPanelColors({ colors, dark }: Theme) {
    const ink = Color(colors.text);
    return {
        attention: Color(colors.box.warning.border).mix(ink, dark ? 0 : 0.39).hex(),
        progress: Color(colors.permission.acceptEdits).mix(ink, dark ? 0.2 : 0.21).hex(),
        failure: Color(colors.box.error.border).mix(ink, dark ? 0.2 : 0.23).hex(),
        secondary: Color(colors.textSecondary).mix(ink, 0.24).hex(),
    };
}

export function dotPanelRowAccent(color?: string) {
    return { borderStartWidth: 3, borderStartColor: color ?? 'transparent', paddingStart: 10 };
}
