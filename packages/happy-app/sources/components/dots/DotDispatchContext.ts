import * as React from 'react';
import type { Message } from '@/sync/typesMessage';
import type { TestloopDotWork } from '@/sync/testloopDots';

export type DispatchInput = Exclude<TestloopDotWork['dispatchContext'], 'cleared' | undefined>;

// A single visit in the mounted Dot. Keep the list's own row IDs local to ChatList.
export const DotDispatchContext = React.createContext<{
    sessionId: string;
    input: DispatchInput;
    messages?: Message[];
    located?: () => void;
    latest?: () => void;
} | null>(null);
