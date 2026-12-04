const MIN_CHUNK_BYTES = 256 * 1024;
const INITIAL_CHUNK_BYTES = 2 * 1024 ** 2;
const MAX_RETRIES = 12;
const REQUEST_TIMEOUT_MS = 45_000;

interface UploadResponse {
  id?: string;
  offset?: number;
  state?: 'receiving' | 'finalizing' | 'complete' | 'paused' | 'failed';
  issue?: string;
  checksum?: string;
  checksumBlockBytes?: number;
}

class UploadRequestFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }

  get retryable(): boolean {
    return [0, 408, 409, 413, 425, 429].includes(this.status) || (this.status >= 500 && this.status !== 507);
  }
}

interface SavedUpload {
  requestId: string;
  id?: string;
}

const memoryStorage = new Map<string, SavedUpload>();
const temporaryFileKeys = new WeakMap<File, string>();
const verifiedFiles = new WeakMap<File, string>();
const randomId = () => toHex(crypto.getRandomValues(new Uint8Array(16)));
const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const browserStorage = {
  get(key: string): SavedUpload | undefined {
    try {
      const value = localStorage.getItem(key);
      if (value) return JSON.parse(value);
    } catch { /* In private mode use the page's memory. */ }
    return memoryStorage.get(key);
  },
  set(key: string, value: SavedUpload) {
    memoryStorage.set(key, value);
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Use page memory. */ }
  },
  delete(key: string) {
    memoryStorage.delete(key);
    try { localStorage.removeItem(key); } catch { /* Use page memory. */ }
  },
};

function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function fileKey(file: File): Promise<string> {
  if (!crypto.subtle) {
    const key = temporaryFileKeys.get(file) ?? 'geobridge.upload.' + randomId();
    temporaryFileKeys.set(file, key);
    return key;
  }
  const sample = 64 * 1024;
  const midpoint = Math.floor(file.size / 2);
  const samples = new Blob([
    JSON.stringify([file.name, file.size, file.lastModified]),
    file.slice(0, sample),
    file.slice(midpoint, midpoint + sample),
    file.slice(Math.max(0, file.size - sample)),
  ]);
  const hash = await crypto.subtle.digest('SHA-256', await samples.arrayBuffer());
  return 'geobridge.upload.' + toHex(new Uint8Array(hash));
}

export async function uploadRequest(
  options: RequestInit,
  fetchUpload = fetch,
): Promise<UploadResponse> {
  options.signal?.throwIfAborted();
  const timeout = options.method === 'POST' ? undefined : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : options.signal ?? timeout;
  const response = await fetchUpload('/api/upload', { ...options, signal }).catch(() => null);
  const data = await response?.json().catch(() => null);
  options.signal?.throwIfAborted();
  if (response?.ok && data?.success) return data;
  throw new UploadRequestFailure(
    response?.ok && data === null ? 0 : response?.status ?? 0,
    data?.message || (response ? `Upload request failed (${response.status}).` : 'The connection timed out or was interrupted.'),
  );
}

export async function discardSavedUpload(file: File) {
  const key = await fileKey(file);
  const saved = browserStorage.get(key);
  if (saved?.id) {
    try {
      await uploadRequest({ method: 'DELETE', headers: { 'Upload-Id': saved.id } });
    } catch (error) {
      if (!(error instanceof UploadRequestFailure) || ![404, 410].includes(error.status)) throw error;
    }
  }
  browserStorage.delete(key);
  verifiedFiles.delete(file);
}

async function verifyPrefix(
  file: File,
  status: UploadResponse,
  signal: AbortSignal,
  onProgress?: (fraction: number, reconnecting?: boolean) => void,
) {
  const { offset, checksum, checksumBlockBytes } = status;
  if (offset === 0) return;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > file.size ||
    typeof checksumBlockBytes !== 'number' || !Number.isSafeInteger(checksumBlockBytes) || checksumBlockBytes <= 0 ||
    checksumBlockBytes > 8 * 1024 ** 2 || typeof checksum !== 'string') {
    throw new Error('The server could not verify the saved part of this file.');
  }
  onProgress?.(Math.min(offset / file.size, 0.99), true);
  const leaves = new Uint8Array(Math.ceil(offset / checksumBlockBytes) * 32);
  for (let start = 0; start < offset; start += checksumBlockBytes) {
    signal.throwIfAborted();
    const block = await file.slice(start, Math.min(start + checksumBlockBytes, offset)).arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', block);
    leaves.set(new Uint8Array(hash), start / checksumBlockBytes * 32);
  }
  signal.throwIfAborted();
  const digest = await crypto.subtle.digest('SHA-256', leaves);
  if (toHex(new Uint8Array(digest)) !== checksum) {
    throw new Error('The selected file differs from the saved upload. Select the original file to resume.');
  }
}

export async function uploadInChunks(
  file: File,
  maxChunkBytes: number,
  signal: AbortSignal,
  onProgress: (fraction: number, reconnecting?: boolean) => void,
  { fetchUpload = fetch, wait = delay, storage = browserStorage } = {},
) {
  const key = await fileKey(file);
  const send = (options: RequestInit) => uploadRequest({ ...options, signal }, fetchUpload);
  const retry = async (request: () => Promise<UploadResponse>, attempts: number) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        if (!(error instanceof UploadRequestFailure) || !error.retryable || attempt >= attempts) throw error;
        await wait(Math.min(500 * 2 ** attempt, 15_000), signal);
      }
    }
  };

  let saved = storage.get(key);
  const savedId = saved?.id;
  const check = (id: string) => send({ headers: { 'Upload-Id': id }, cache: 'no-store' });
  let status: UploadResponse | undefined;
  if (savedId) {
    try {
      status = await retry(() => check(savedId), 4);
    } catch (error) {
      if (!(error instanceof UploadRequestFailure) || ![404, 410].includes(error.status)) throw error;
      throw new Error('The previous upload session is unavailable. Discard its saved entry to start a new upload.');
    }
    if (status?.state === 'failed') {
      throw new Error('The previous upload session failed. Discard its saved entry to start a new upload.');
    }
    if (status && saved && verifiedFiles.get(file) !== savedId) {
      await verifyPrefix(file, status, signal, onProgress);
    }
  }
  if (!saved?.id) {
    saved ??= { requestId: randomId() };
    storage.set(key, saved);
    const { requestId } = saved;
    const { id } = await retry(() => send({
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: file.name, size: file.size, requestId }),
    }), 4);
    if (typeof id !== 'string' || !id) throw new Error('The upload session could not be started.');
    saved = { ...saved, id };
    storage.set(key, saved);
    status = undefined;
  }

  const id = saved.id;
  if (!id) throw new Error('The upload session could not be started.');
  verifiedFiles.set(file, id);
  const headers = { 'Upload-Id': id };
  const minimumChunk = Math.min(MIN_CHUNK_BYTES, maxChunkBytes);
  let chunkBytes = Math.min(INITIAL_CHUNK_BYTES, maxChunkBytes);
  let offset = 0;
  let failedAttempts = 0;
  function acknowledge(nextOffset: number | undefined, reconnecting = false) {
    if (typeof nextOffset !== 'number' || !Number.isSafeInteger(nextOffset) || nextOffset < offset || nextOffset > file.size) {
      throw new Error('The server reported an invalid upload offset.');
    }
    if (nextOffset > offset) failedAttempts = 0;
    offset = nextOffset;
    onProgress(Math.min(offset / file.size, 0.99), reconnecting);
  }
  if (status) acknowledge(status.offset);

  try {
    if (status?.state === 'paused' && offset === file.size) {
      await retry(() => send({
        method: 'PATCH',
        headers: { ...headers, 'Upload-Offset': String(offset) },
      }), 4);
    }
    while (offset < file.size) {
      const end = Math.min(offset + chunkBytes, file.size);
      const started = performance.now();
      try {
        const part = await send({
          method: 'PATCH',
          headers: { ...headers, 'Upload-Offset': String(offset), 'Content-Type': 'application/octet-stream' },
          body: file.slice(offset, end),
        });
        if (typeof part.offset !== 'number' || part.offset <= offset) throw new Error('The server did not acknowledge this chunk.');
        acknowledge(part.offset);
        if (part.offset !== end) continue;
        const elapsed = performance.now() - started;
        if (elapsed < 4000) chunkBytes = Math.min(maxChunkBytes, chunkBytes * 2);
        if (elapsed > 14_000) chunkBytes = Math.max(minimumChunk, Math.floor(chunkBytes / 2));
      } catch (error) {
        if (!(error instanceof UploadRequestFailure) || !error.retryable || failedAttempts >= MAX_RETRIES) throw error;
        if (error.status !== 409 && error.status !== 429) chunkBytes = Math.max(minimumChunk, Math.floor(chunkBytes / 2));
        onProgress(Math.min(offset / file.size, 0.99), true);
        await wait(Math.min(500 * 2 ** failedAttempts++, 15_000), signal);
        try {
          const current = await check(id);
          if (current.state === 'failed') throw new Error('The server could not finish the SFTP transfer.');
          acknowledge(current.offset, current.offset === offset);
        } catch (statusError) {
          if (!(statusError instanceof UploadRequestFailure) || !statusError.retryable) throw statusError;
        }
      }
    }

    while (true) {
      const current = await retry(() => check(id), 6);
      if (current.state === 'complete') {
        storage.delete(key);
        return;
      }
      if (current.state === 'paused') {
        throw new Error(current.issue || 'The file is staged. Click Upload again to retry publishing it.');
      }
      if (current.state !== 'finalizing') throw new Error('The server could not finish the SFTP transfer.');
      await wait(2000, signal);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof UploadRequestFailure && error.retryable) {
      const percent = (100 * offset / file.size).toFixed(1);
      throw new Error(`Upload paused at ${percent}%. Click Upload again to continue after the connection recovers.`);
    }
    throw error;
  }
}
