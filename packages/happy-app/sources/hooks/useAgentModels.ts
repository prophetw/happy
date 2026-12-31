import { useAuth } from '@/auth/AuthContext';
import { useDotDispatchModelsPolicy } from '@/sync/dotDispatchModels';
import { getServerUrl } from '@/sync/serverConfig';

export function useAgentModels() {
    const { credentials } = useAuth();
    return useDotDispatchModelsPolicy(getServerUrl(), credentials?.token);
}
