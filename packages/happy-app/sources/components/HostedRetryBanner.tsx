import * as React from 'react';
import { Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { getHostedRetryBanner, type HostedInputStatus } from '@/sync/hostedInputStatus';

/** Prominent red alert banner shown above the composer while Codex retries model connection. */
export const HostedRetryBanner = React.memo(function HostedRetryBanner(props: {
    input: HostedInputStatus | null | undefined;
    active: boolean;
}) {
    const { theme } = useUnistyles();
    const retryAt = props.input?.retry?.retryAt;
    const [now, setNow] = React.useState(() => Date.now());

    React.useEffect(() => {
        if (!props.active || !retryAt || retryAt <= Date.now()) return;
        setNow(Date.now());
        const timer = setInterval(() => {
            const current = Date.now();
            setNow(current);
            if (current >= retryAt) clearInterval(timer);
        }, 1000);
        return () => clearInterval(timer);
    }, [props.active, retryAt]);

    const banner = getHostedRetryBanner(props.input, props.active, now);
    if (!banner) return null;

    return (
        <View
            testID="hosted-retry-banner"
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            style={styles.container}
        >
            <Ionicons
                name="warning"
                size={18}
                color={theme.colors.box.error.text}
                style={styles.icon}
            />
            <View style={styles.textColumn}>
                <Text style={styles.title}>{banner.title}</Text>
                <Text style={styles.detail}>{banner.detail}</Text>
            </View>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
        backgroundColor: theme.colors.box.error.background,
        borderColor: theme.colors.box.error.border,
        borderWidth: 1.5,
        borderRadius: 12,
        paddingHorizontal: 14,
        paddingVertical: 10,
        marginHorizontal: 8,
        marginBottom: 8,
    },
    icon: {
        marginTop: 1,
    },
    textColumn: {
        flex: 1,
    },
    title: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.box.error.text,
        ...Typography.default('semiBold'),
    },
    detail: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.box.error.text,
        marginTop: 2,
        ...Typography.default(),
    },
}));
