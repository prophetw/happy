import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Modal } from '@/modal';
import { DOT_FILE_LIMIT, safeFileName } from '@/utils/dotFile';

export type SelectedDotFile = { file: File; name: string; ref?: string };

export function useDotFilePicker(scope: string | null) {
    const [selected, setSelected] = useState<SelectedDotFile>();
    const request = useRef(0);
    useLayoutEffect(() => {
        setSelected(undefined);
        return () => { request.current++; };
    }, [scope]);

    const pick = useCallback(() => {
        if (!scope) return;
        const id = ++request.current;
        const input = document.createElement('input');
        input.type = 'file';
        input.onchange = () => {
            const file = input.files?.[0];
            if (!file || id !== request.current) return;
            if (file.size > DOT_FILE_LIMIT) {
                Modal.alert('无法添加文件', '单个文件最多 10,481,664 字节（10 MiB 减 4 KiB 加密预留）。');
                return;
            }
            setSelected({ file, name: safeFileName(file.name) });
        };
        input.click();
    }, [scope]);
    const remove = useCallback(() => { request.current++; setSelected(undefined); }, []);
    return { selected, pick: scope ? pick : undefined, remove };
}
