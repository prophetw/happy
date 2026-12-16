import './sources/polyfills/screenOrientation';
import './sources/unistyles';
import 'expo-router/entry';

// OTA Hermes bundles can be inspected independently of their external Expo manifest.
if (process.env.EXPO_PUBLIC_HAPPY_RELEASE) {
    Object.assign(globalThis, { happyRelease: process.env.EXPO_PUBLIC_HAPPY_RELEASE });
}
