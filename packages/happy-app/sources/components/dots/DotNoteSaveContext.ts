import * as React from 'react';

export const DotNoteSaveContext = React.createContext<((text: string) => void) | null>(null);
