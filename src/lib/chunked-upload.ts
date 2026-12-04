import { createHash, randomUUID } from 'node:crypto';
import { reportError } from './monitoring.cjs';
import { createChunkedSftpUpload } from './ssh';

export const UPLOAD_CHUNK_BYTES = 8 * 1024 ** 2;
export const UPLOAD_SESSION_IDLE_SECONDS = 24 * 60 * 60;
const SESSION_IDLE_MS = UPLOAD_SESSION_IDLE_SECONDS * 1000;
const FINALIZATION_TIMEOUT_MS = 48 * 60 * 60 * 1000;
const MAX_ACTIVE_UPLOADS = 4;

class UploadChecksum {
  private readonly blocks = createHash('sha256');
  private block = createHash('sha256');
  private blockLength = 0;

  update(bytes: Buffer) {
    for (let offset = 0; offset < bytes.length;) {
      const length = Math.min(bytes.length - offset, UPLOAD_CHUNK_BYTES - this.blockLength);
      this.block.update(bytes.subarray(offset, offset + length));
      this.blockLength += length;
      offset += length;
      if (this.blockLength === UPLOAD_CHUNK_BYTES) {
        this.blocks.update(this.block.digest());
        this.block = createHash('sha256');
        this.blockLength = 0;
      }
    }
  }

  digest() {
    const blocks = this.blocks.copy();
    if (this.blockLength > 0) blocks.update(this.block.copy().digest());
    return blocks.digest('hex');
  }
}

export class UploadRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface Transfer {
  fileName: string;
  target: ReturnType<typeof createChunkedSftpUpload>;
  controller: AbortController;
  state: 'receiving' | 'finalizing' | 'complete' | 'paused';
  size: number;
  offset: number;
  busy: boolean;
  checksum: UploadChecksum;
  issue?: string;
  writing?: Promise<void>;
  disposing?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

const transfers = new Map<string, Transfer>();

async function stopTransfer(transfer: Transfer) {
  transfer.controller.abort(new UploadRequestError('Yükleme oturumu kapatıldı.', 410));
  transfer.disposing ??= (async () => {
    await transfer.writing?.catch(() => {});
    await transfer.target.discard();
  })().finally(() => { transfer.disposing = undefined; });
  await transfer.disposing;
}

function sftpError(error: unknown, finalizing = false): UploadRequestError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT' ||
    (error instanceof Error && /no space left on device|disk quota exceeded/i.test(error.message))) {
    return new UploadRequestError('SFTP diskinde veya kotasında yeterli boş alan yok. Aktarılan bölüm saklandı.', 507);
  }
  if (code === 'EACCES' || Number(code) === 3) {
    return new UploadRequestError('SFTP dizinine yazma izni yok. Sunucu izinlerini kontrol edin.', 403);
  }
  if (code === 'UPLOAD_STAGE_LOST' || Number(code) === 2) {
    return new UploadRequestError('SFTP sunucusundaki geçici dosya eksik. Kaydedilen konum doğrulanamadı.', 422);
  }
  if (finalizing && code === 'UPLOAD_PUBLISH_FAILED') {
    return new UploadRequestError('Tam dosya aktarıldı ancak hedef dizine taşınamadı. Alan ve izinleri kontrol edip yeniden deneyin.', 503);
  }
  return new UploadRequestError('SFTP bağlantısı veya yazma işlemi kesildi. Onaylanan bölüm saklandı.', 503);
}

function reportSftpFailure(error: unknown, operation: 'write' | 'publish' | 'discard') {
  const reason = sftpError(error, operation === 'publish');
  console.warn('[GeoBridge upload]', operation, reason.status);
  reportError('SSH_UPLOAD_FAILURE', error);
  return reason;
}

function expireTransfer(id: string, transfer: Transfer) {
  clearTimeout(transfer.timer);
  transfer.timer = setTimeout(() => {
    transfers.delete(id);
    if (transfer.state !== 'complete') {
      void stopTransfer(transfer).catch(error => reportSftpFailure(error, 'discard'));
    }
  }, SESSION_IDLE_MS);
  transfer.timer.unref();
}

function getTransfer(id: string): Transfer {
  const transfer = transfers.get(id);
  if (!transfer) throw new UploadRequestError('Yükleme oturumu bulunamadı veya süresi doldu.', 404);
  return transfer;
}

export function startChunkedUpload(fileName: string, size: number, requestId?: string) {
  // Replays of an authenticated start request reuse the same transfer.
  const id = requestId
    ? createHash('sha256').update(JSON.stringify([requestId, fileName, size])).digest('base64url')
    : randomUUID();
  if (transfers.has(id)) return id;

  if (Array.from(transfers.values()).some(transfer => transfer.state !== 'complete' && transfer.fileName === fileName)) {
    throw new UploadRequestError('Aynı hedef adıyla kayıtlı bir yükleme var. O yüklemeyi sürdürün veya iptal edin.', 409);
  }
  const activeCount = Array.from(transfers.values()).filter(({ state }) => (
    state !== 'complete'
  )).length;
  if (activeCount >= MAX_ACTIVE_UPLOADS) {
    throw new UploadRequestError('Çok fazla dosya yükleniyor. Lütfen tekrar deneyin.', 429);
  }

  // This token authorizes one transfer, including uploads that outlast the login cookie.
  const controller = new AbortController();
  const transfer: Transfer = {
    target: createChunkedSftpUpload(fileName, randomUUID(), size),
    fileName, controller, state: 'receiving', size, offset: 0, busy: false, checksum: new UploadChecksum(),
  };
  transfers.set(id, transfer);
  expireTransfer(id, transfer);

  return id;
}

export function getChunkedUploadStatus(id: string) {
  const { state, offset, checksum, controller, issue } = getTransfer(id);
  controller.signal.throwIfAborted();
  return { state, offset, checksum: checksum.digest(), checksumBlockBytes: UPLOAD_CHUNK_BYTES, issue };
}

export async function cancelChunkedUpload(id: string) {
  const transfer = getTransfer(id);
  if (transfer.state === 'finalizing' || transfer.state === 'complete') {
    throw new UploadRequestError('Dosya hedefe taşınıyor veya yükleme tamamlandı.', 409);
  }

  try {
    await stopTransfer(transfer);
    clearTimeout(transfer.timer);
    if (transfers.get(id) === transfer) transfers.delete(id);
  } catch (error) {
    throw reportSftpFailure(error, 'discard');
  }
}

function publishTransfer(id: string, transfer: Transfer) {
  transfer.state = 'finalizing';
  transfer.issue = undefined;
  clearTimeout(transfer.timer);
  const signal = AbortSignal.any([transfer.controller.signal, AbortSignal.timeout(FINALIZATION_TIMEOUT_MS)]);
  void transfer.target.publish(signal).then(() => {
    transfer.state = 'complete';
  }).catch(error => {
    transfer.state = 'paused';
    transfer.issue = reportSftpFailure(error, 'publish').message;
  }).finally(() => expireTransfer(id, transfer));
}

export async function appendUploadChunk(
  id: string,
  offset: number,
  readChunk: (maxBytes: number, signal: AbortSignal) => Promise<Buffer>,
) {
  const transfer = getTransfer(id);
  transfer.controller.signal.throwIfAborted();
  if (offset === transfer.size && offset === transfer.offset) {
    if (transfer.state === 'paused') publishTransfer(id, transfer);
    return offset;
  }
  if (offset < transfer.offset) return transfer.offset;
  if (transfer.busy || transfer.state !== 'receiving' || offset !== transfer.offset) {
    throw new UploadRequestError('Yükleme parçasının konumu geçersiz veya başka bir parça işleniyor.', 409);
  }

  transfer.busy = true;
  expireTransfer(id, transfer);
  try {
    const chunk = await readChunk(
      Math.min(UPLOAD_CHUNK_BYTES, transfer.size - transfer.offset),
      transfer.controller.signal,
    );
    if (chunk.length === 0) throw new UploadRequestError('Yükleme parçası boş.');

    transfer.controller.signal.throwIfAborted();
    transfer.writing = transfer.target.write(offset, chunk, transfer.controller.signal);
    try {
      await transfer.writing;
    } catch (error) {
      transfer.controller.signal.throwIfAborted();
      throw reportSftpFailure(error, 'write');
    } finally {
      transfer.writing = undefined;
    }
    transfer.controller.signal.throwIfAborted();
    transfer.checksum.update(chunk);
    transfer.offset += chunk.length;
    if (transfer.offset === transfer.size) publishTransfer(id, transfer);
    else expireTransfer(id, transfer);
    return transfer.offset;
  } finally {
    transfer.busy = false;
  }
}
