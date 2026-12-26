import { describe, expect, it } from 'vitest';
import { detectSupportedImageType } from './imageInput';

describe('detectSupportedImageType', () => {
  it('detects PNG, JPEG, GIF, and WebP by magic bytes', () => {
    expect(
      detectSupportedImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toEqual({ mimeType: 'image/png', extension: 'png' });

    expect(detectSupportedImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toEqual({
      mimeType: 'image/jpeg',
      extension: 'jpg',
    });

    expect(detectSupportedImageType(new TextEncoder().encode('GIF89a123'))).toEqual({
      mimeType: 'image/gif',
      extension: 'gif',
    });

    expect(
      detectSupportedImageType(
        new Uint8Array([
          0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
        ]),
      ),
    ).toEqual({ mimeType: 'image/webp', extension: 'webp' });
  });

  it('rejects unsupported or text data', () => {
    expect(detectSupportedImageType(new TextEncoder().encode('plain text content'))).toBeNull();
    expect(detectSupportedImageType(new Uint8Array([0, 1, 2, 3]))).toBeNull();
  });
});
