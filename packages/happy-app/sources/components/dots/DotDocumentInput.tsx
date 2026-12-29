import * as React from 'react';
import { TextInput, type TextInputProps } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { dotPanelColors } from './dotPanelColors';

// Keep scrolling inside the native text view so it can follow the caret.
export function DotDocumentInput(props: TextInputProps) {
    const { theme } = useUnistyles();
    return <TextInput multiline scrollEnabled placeholderTextColor={dotPanelColors(theme).secondary}
        style={{ flex: 1, minHeight: 0, textAlignVertical: 'top', color: theme.colors.text, fontSize: 15, lineHeight: 25 }}
        {...props} />;
}
