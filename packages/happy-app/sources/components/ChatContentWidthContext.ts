import { createContext } from 'react';

// Keep transcript rows, work groups and the composer aligned in the same chat.
export const ChatContentWidthContext = createContext<number | undefined>(undefined);
