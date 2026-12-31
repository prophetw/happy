import * as React from 'react';
import { useRouter } from 'expo-router';
import { SettingsInstructionDocument } from '@/components/dots/SettingsInstructionDocument';

export default function InstructionsScreen() {
    const router = useRouter();
    return <SettingsInstructionDocument kind="account" close={() => router.canGoBack() ? router.back() : router.replace('/settings')} />;
}
