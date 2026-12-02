import * as React from 'react';
import { Text, View } from 'react-native';

export function DotAvatar({ name }: { name: string }) {
    return <View aria-hidden style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: '#6650b7',
        alignItems: 'center', justifyContent: 'center' }}>
        <Text style={{ color: '#fff', fontSize: 18 }}>{Array.from(name)[0]}</Text>
    </View>;
}
