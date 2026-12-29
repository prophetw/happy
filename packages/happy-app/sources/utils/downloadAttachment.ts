import { Platform } from 'react-native';
import { cacheDirectory, writeAsStringAsync } from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { Modal as GlobalModal } from '@/modal';
import { encodeBase64 } from '@/encryption/base64';
import { safeFileName } from './dotFile';

export async function triggerFileDownload(name: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    const cleanName = safeFileName(name);
    if (Platform.OS === 'web') {
        const blob = new Blob([new Uint8Array(bytes)], { type: mimeType || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = cleanName;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        return;
    }
    if (!cacheDirectory) throw new Error('无法写入本地缓存目录');
    const target = `${cacheDirectory}dot_dl_${Date.now()}_${cleanName}`;
    await writeAsStringAsync(target, encodeBase64(bytes), { encoding: 'base64' });
    if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(target, { mimeType, dialogTitle: cleanName });
    } else {
        GlobalModal.alert('已下载', `文件已暂存为 ${cleanName}`);
    }
}
