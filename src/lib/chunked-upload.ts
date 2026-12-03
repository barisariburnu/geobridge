import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { reportError } from './monitoring.cjs';
import { uploadFileViaSSH } from './ssh';

export const UPLOAD_CHUNK_BYTES = 8 * 1024 ** 2;
const SESSION_IDLE_MS = 5 * 60 * 1000;
const FINALIZATION_TIMEOUT_MS = 48 * 60 * 60 * 1000;
const MAX_ACTIVE_UPLOADS = 4;

export class UploadRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface Transfer {
  stream: PassThrough;
  controller: AbortController;
  state: 'receiving' | 'finalizing' | 'complete' | 'failed';
  size: number;
  offset: number;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const transfers = new Map<string, Transfer>();

function stopTransfer(transfer: Transfer) {
  transfer.controller.abort(new UploadRequestError('Yükleme oturumu kapatıldı.', 410));
  transfer.stream.destroy();
}

function expireTransfer(id: string, transfer: Transfer) {
  clearTimeout(transfer.timer);
  transfer.timer = setTimeout(() => {
    transfers.delete(id);
    if (transfer.state === 'receiving') stopTransfer(transfer);
  }, SESSION_IDLE_MS);
  transfer.timer.unref();
}

function getTransfer(id: string): Transfer {
  const transfer = transfers.get(id);
  if (!transfer) throw new UploadRequestError('Yükleme oturumu bulunamadı veya süresi doldu.', 404);
  return transfer;
}

export function startChunkedUpload(fileName: string, size: number) {
  const activeCount = Array.from(transfers.values()).filter(({ state }) => (
    state === 'receiving' || state === 'finalizing'
  )).length;
  if (activeCount >= MAX_ACTIVE_UPLOADS) {
    throw new UploadRequestError('Çok fazla dosya yükleniyor. Lütfen tekrar deneyin.', 429);
  }

  // This token authorizes one transfer, including uploads that outlast the login cookie.
  const id = randomUUID();
  const stream = new PassThrough();
  const controller = new AbortController();
  const transfer: Transfer = { stream, controller, state: 'receiving', size, offset: 0, busy: false };
  transfers.set(id, transfer);
  expireTransfer(id, transfer);
  stream.on('error', () => {});

  void uploadFileViaSSH(fileName, stream, Promise.resolve(), controller.signal).then((result) => {
    if (!result.success) throw new Error(result.message);
    if (controller.signal.aborted) return;
    transfer.state = 'complete';
    expireTransfer(id, transfer);
  }).catch((error) => {
    transfer.state = 'failed';
    stream.destroy();
    if (!controller.signal.aborted) {
      reportError('OP_APP_API_UPLOAD_ROUTE_TS_1', error);
      expireTransfer(id, transfer);
    }
  });

  return id;
}

export function getChunkedUploadStatus(id: string) {
  const { state, offset } = getTransfer(id);
  return { state, offset };
}

export function cancelChunkedUpload(id: string) {
  const transfer = getTransfer(id);
  if (transfer.state !== 'receiving') {
    throw new UploadRequestError('Dosyanın tüm parçaları işlendi veya yükleme sona erdi.', 409);
  }

  clearTimeout(transfer.timer);
  transfers.delete(id);
  stopTransfer(transfer);
}

export async function appendUploadChunk(
  id: string,
  offset: number,
  readChunk: (maxBytes: number, signal: AbortSignal) => Promise<Buffer>,
) {
  const transfer = getTransfer(id);
  if (transfer.state === 'failed') throw new UploadRequestError('SFTP aktarımı tamamlanamadı.', 502);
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
    await new Promise<void>((resolve, reject) => {
      transfer.stream.write(chunk, (error) => error ? reject(error) : resolve());
    });
    transfer.controller.signal.throwIfAborted();
    transfer.offset += chunk.length;
    if (transfer.offset === transfer.size) {
      transfer.state = 'finalizing';
      clearTimeout(transfer.timer);
      transfer.timer = setTimeout(() => {
        transfer.state = 'failed';
        stopTransfer(transfer);
        expireTransfer(id, transfer);
      }, FINALIZATION_TIMEOUT_MS);
      transfer.timer.unref();
      transfer.stream.end();
    } else {
      expireTransfer(id, transfer);
    }
    return transfer.offset;
  } finally {
    transfer.busy = false;
  }
}
