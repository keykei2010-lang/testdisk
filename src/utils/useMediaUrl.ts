import { useEffect, useState } from 'react';

export interface MediaUrlInput {
  enabled: boolean;
  cacheKey: string;
  browserFile?: File;
  nativeKind?: string;
  devicePath?: string;
  data?: Uint8Array;
  mimeType?: string;
}

/**
 * Converts a local filesystem or Windows UNC path into a valid file:// URL.
 */
export function localPathToFileUrl(rawPath: string): string {
  const slashNorm = rawPath
    .split('')
    .filter((ch) => ch.charCodeAt(0) >= 0x20)
    .join('')
    .replace(/\\/g, '/');

  if (slashNorm.startsWith('//')) {
    const uncParts = slashNorm.slice(2).split('/').filter(Boolean);
    if (uncParts.length > 0) {
      const [host, ...rest] = uncParts;
      const encodedRest = rest.map((seg) => encodeURIComponent(seg)).join('/');
      return encodedRest ? `file://${host}/${encodedRest}` : `file://${host}/`;
    }
  }

  const cleaned = slashNorm.replace(/^\/+/, '');
  const segments = cleaned.split('/').filter(Boolean);
  const encoded = segments
    .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `file:///${encoded}`;
}

/**
 * StrictMode-safe object URL lifecycle hook.
 * Allocates and revokes Blob URLs strictly inside useEffect so React StrictMode's
 * simulated unmount + remount never leaves a component holding a revoked blob URL.
 */
export function useMediaUrl({
  enabled,
  cacheKey,
  browserFile,
  nativeKind,
  devicePath,
  data,
  mimeType,
}: MediaUrlInput): string | null {
  const [urlState, setUrlState] = useState<{ key: string; url: string | null }>({
    key: '',
    url: null,
  });

  useEffect(() => {
    if (!enabled) return;

    if (nativeKind === 'native-file' && devicePath) {
      const fileUrl = localPathToFileUrl(devicePath);
      let active = true;
      queueMicrotask(() => {
        if (active) setUrlState({ key: cacheKey, url: fileUrl });
      });
      return () => {
        active = false;
      };
    }

    const blob = browserFile
      ? browserFile
      : data && data.byteLength > 0
        ? new Blob([data.slice().buffer], { type: mimeType || 'application/octet-stream' })
        : null;
    if (!blob) return;

    const objectUrl = URL.createObjectURL(blob);
    let active = true;
    queueMicrotask(() => {
      if (active) {
        setUrlState({ key: cacheKey, url: objectUrl });
      }
    });

    return () => {
      active = false;
      URL.revokeObjectURL(objectUrl);
    };
  }, [enabled, cacheKey, browserFile, nativeKind, devicePath, data, mimeType]);

  if (!enabled) return null;
  return urlState.key === cacheKey ? urlState.url : null;
}
