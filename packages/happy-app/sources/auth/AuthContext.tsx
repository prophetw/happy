import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { TokenStorage, AuthCredentials } from '@/auth/tokenStorage';
import { dotDrafts } from '@/sync/dotDrafts';
import { isSyncInitializedForDifferentAccount, syncCreate } from '@/sync/sync';
import * as Updates from 'expo-updates';
import { clearPersistence, loadRegisteredPushToken } from '@/sync/persistence';
import { unregisterPushToken } from '@/sync/apiPush';
import { DevSettings, Platform } from 'react-native';
import { apiSocket } from '@/sync/apiSocket';
import { trackLogout } from '@/track';
import { stopRelayMigrations } from '@/sync/relayMigrations';
import type { SwitchServerResult } from '@/sync/switchServer';

export interface LogoutOptions {
    /** Change server configuration after cleanup against the old server, before reload. */
    beforeReload?: () => void;
}

interface AuthContextType {
    isAuthenticated: boolean;
    credentials: AuthCredentials | null;
    login: (token: string, secret: string) => Promise<void>;
    logout: (options?: LogoutOptions) => Promise<void>;
    switchServer: (serverUrl: string | null) => Promise<SwitchServerResult>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children, initialCredentials }: { children: ReactNode; initialCredentials: AuthCredentials | null }) {
    const [isAuthenticated, setIsAuthenticated] = useState(!!initialCredentials);
    const [credentials, setCredentials] = useState<AuthCredentials | null>(initialCredentials);

    // Update global auth state when local state changes
    useEffect(() => {
        setCurrentAuth(credentials ? { isAuthenticated, credentials, login, logout, switchServer } : null);
    }, [isAuthenticated, credentials]);

    const login = async (token: string, secret: string) => {
        const newCredentials: AuthCredentials = { token, secret };
        const switchingAccount = (credentials !== null
            && (credentials.token !== newCredentials.token || credentials.secret !== newCredentials.secret))
            || (typeof isSyncInitializedForDifferentAccount === 'function'
                && isSyncInitializedForDifferentAccount(newCredentials));
        if (switchingAccount) {
            // Stop previous account background tasks and clear per-account caches BEFORE
            // writing the new credentials so web MMKV clearAll() cannot erase auth_credentials.
            stopRelayMigrations(true);
            dotDrafts.stop();
            apiSocket.disconnect();
            await clearPersistence();
        }
        const success = await TokenStorage.setCredentials(newCredentials);
        if (success) {
            await syncCreate(newCredentials);
            setCredentials(newCredentials);
            setIsAuthenticated(true);
        } else {
            throw new Error('Failed to save credentials');
        }
    };

    const logout = async (options?: LogoutOptions) => {
        stopRelayMigrations(true);
        trackLogout();
        const registeredPushToken = credentials ? loadRegisteredPushToken() : null;
        if (credentials && registeredPushToken) {
            try {
                await unregisterPushToken(credentials, registeredPushToken);
            } catch (error) {
                console.log('Failed to unregister push token during logout:', error);
            }
        }
        dotDrafts.stop();
        await clearPersistence();
        const removed = await TokenStorage.removeCredentials();
        if (options?.beforeReload) {
            if (!removed) throw new Error('Failed to clear authentication tokens');
            apiSocket.disconnect();
            options.beforeReload();
        }
        
        // Update React state to ensure UI consistency
        setCredentials(null);
        setIsAuthenticated(false);
        
        if (Platform.OS === 'web') {
            window.location.reload();
        } else {
            try {
                await Updates.reloadAsync();
            } catch (error) {
                if (options?.beforeReload && __DEV__) {
                    DevSettings.reload();
                    return;
                }
                if (options?.beforeReload) throw error;
                // In dev mode, reloadAsync will throw ERR_UPDATES_DISABLED
                console.log('Reload failed (expected in dev mode):', error);
            }
        }
    };

    const switchServer = async (serverUrl: string | null): Promise<SwitchServerResult> => {
        const { switchServer: performSwitch } = await import('@/sync/switchServer');
        return await performSwitch(serverUrl, credentials, {
            onSameRelaySwitch: next => {
                setCredentials(next);
            },
            reload: async next => {
                if (Platform.OS === 'web') {
                    setCredentials(next);
                    window.location.reload();
                } else {
                    try { await Updates.reloadAsync(); }
                    catch (error) {
                        if (__DEV__) DevSettings.reload();
                        else throw error;
                    }
                    setCredentials(next);
                }
            },
        });
    };

    return (
        <AuthContext.Provider
            value={{
                isAuthenticated,
                credentials,
                login,
                logout,
                switchServer,
            }}
        >
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
}

// Helper to get current auth state for non-React contexts
let currentAuthState: AuthContextType | null = null;

export function setCurrentAuth(auth: AuthContextType | null) {
    currentAuthState = auth;
}

export function getCurrentAuth(): AuthContextType | null {
    return currentAuthState;
}
