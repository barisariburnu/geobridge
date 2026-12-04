import { reportError } from '@/lib/monitoring.cjs'
import { addAbortSignal, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { uploadFileViaSSH } from '@/lib/ssh';
import { getUploadConfig, UploadConfigurationError } from '@/lib/upload-config';
import {
  appendUploadChunk,
  cancelChunkedUpload,
  getChunkedUploadStatus,
  startChunkedUpload,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_SESSION_IDLE_SECONDS,
  UploadRequestError,
} from '@/lib/chunked-upload';

function getFileExtension(fileName: string): string {
  const lastDot = fileName.lastIndexOf('.');
  return lastDot !== -1 ? fileName.substring(lastDot).toLowerCase() : '';
}

function sanitizeFileName(fileName: string): string {
  // Remove path traversal attempts and dangerous characters
  return fileName
    .replace(/\.\./g, '')
    .replace(/[<>:"\/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_');
}

function validateFileName(fileName: string, allowedExtensions: string[]): string {
  const sanitized = sanitizeFileName(fileName);
  if (!sanitized || Buffer.byteLength(sanitized) > 255) {
    throw new UploadRequestError('Dosya adı geçersiz.');
  }
  if (!allowedExtensions.includes(getFileExtension(sanitized))) {
    throw new UploadRequestError(
      `Unsupported file type. Allowed extensions: ${allowedExtensions.join(', ')}`,
    );
  }
  return sanitized;
}

function tooLarge(maxFileSizeGb: number): UploadRequestError {
  return new UploadRequestError(`File is too large. Maximum allowed size is ${maxFileSizeGb}GB.`, 413);
}

function readRequestBody(body: ReadableStream<Uint8Array>): Readable {
  const reader = body.getReader();
  return new Readable({
    read() {
      void reader.read().then(
        ({ done, value }) => this.push(done ? null : value),
        (error) => this.destroy(error),
      );
    },
    destroy(error, callback) {
      // Leave the HTTP request open until the error response is written.
      reader.releaseLock();
      callback(error);
    },
  });
}

async function streamUpload(request: NextRequest) {
  const contentType = request.headers.get('content-type');
  if (!request.body || !contentType?.toLowerCase().startsWith('multipart/form-data;')) {
    throw new UploadRequestError('Geçersiz yükleme isteği');
  }

  const config = getUploadConfig();
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  let parser: ReturnType<typeof busboy>;
  try {
    parser = busboy({
      headers: { 'content-type': contentType },
      defParamCharset: 'utf8',
      limits: { fileSize: config.maxFileSizeBytes + 1, files: 1, fields: 16, fieldSize: 64 * 1024 },
    });
  } catch {
    throw new UploadRequestError('Geçersiz multipart yükleme isteği');
  }

  let transfer: ReturnType<typeof uploadFileViaSSH> | undefined;
  let fileName = '';
  const rejectForm = () => controller.abort(new UploadRequestError('Geçersiz multipart yükleme isteği'));
  parser.on('filesLimit', rejectForm);
  parser.on('fieldsLimit', rejectForm);
  parser.on('field', (_name, _value, info) => {
    if (info.valueTruncated) rejectForm();
  });

  parser.on('file', (field, file, info) => {
    // A parser failure can close the file while SSH is still connecting.
    file.on('error', () => {});
    file.on('limit', () => controller.abort(tooLarge(config.maxFileSizeGb)));
    if (field !== 'file' || !info.filename) {
      rejectForm();
      return;
    }
    try {
      fileName = validateFileName(info.filename, config.allowedExtensions);
    } catch (error) {
      controller.abort(error);
      return;
    }
    transfer = uploadFileViaSSH(fileName, file, parsed, signal);
    void transfer.catch((error) => controller.abort(error));
  });

  const parsed = pipeline(readRequestBody(request.body), parser, { signal })
    .catch(() => {
      rejectForm();
      throw signal.reason;
    });
  try {
    await parsed;
    signal.throwIfAborted();
    if (!transfer) throw new UploadRequestError('Dosya bulunamadı');
    return { fileName, ...await transfer };
  } catch (error) {
    controller.abort(error);
    await transfer?.catch(() => {});
    throw signal.reason;
  }
}

async function readLimitedBody(request: NextRequest, maxBytes: number, signal = request.signal): Promise<Buffer> {
  if (!request.body) throw new UploadRequestError('İstek gövdesi boş.');
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of addAbortSignal(signal, readRequestBody(request.body))) {
      size += chunk.length;
      if (size > maxBytes) throw new UploadRequestError('Yükleme parçası çok büyük.', 413);
      chunks.push(chunk);
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  }
  return Buffer.concat(chunks, size);
}

function uploadId(request: NextRequest): string {
  const id = request.headers.get('Upload-Id');
  if (!id) throw new UploadRequestError('Yükleme kimliği eksik.');
  return id;
}

function uploadErrorResponse(error: unknown, request?: NextRequest) {
  const headers = { Connection: 'close', 'Cache-Control': 'no-store' };
  if (error instanceof UploadConfigurationError) {
    return NextResponse.json({ success: false, message: error.message }, { status: 503, headers });
  }
  if (error instanceof UploadRequestError) {
    return NextResponse.json({ success: false, message: error.message }, { status: error.status, headers });
  }
  if (request?.signal.aborted) {
    return NextResponse.json({ success: false, message: 'Yükleme iptal edildi' }, { status: 400, headers });
  }
  reportError('OP_APP_API_UPLOAD_ROUTE_TS_1', error);
  const message = error instanceof Error ? error.message : 'Unknown error occurred';
  return NextResponse.json({ success: false, message: `Upload error: ${message}` }, { status: 500, headers });
}

export async function GET(request: NextRequest) {
  try {
    const id = request.headers.get('Upload-Id');
    const result = id ? getChunkedUploadStatus(id) : {
      ...getUploadConfig(),
      chunkSizeBytes: UPLOAD_CHUNK_BYTES,
      sessionIdleSeconds: UPLOAD_SESSION_IDLE_SECONDS,
    };
    return NextResponse.json({ success: true, ...result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return uploadErrorResponse(error, request);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session.isLoggedIn) throw new UploadRequestError('Yetkisiz erişim. Lütfen giriş yapın.', 401);

    const config = getUploadConfig();
    const body = await readLimitedBody(request, 4096);
    let metadata: { fileName?: unknown; size?: unknown; requestId?: unknown };
    try {
      metadata = JSON.parse(body.toString('utf8'));
    } catch {
      throw new UploadRequestError('Geçersiz yükleme bilgisi.');
    }
    if (typeof metadata?.fileName !== 'string' || typeof metadata.size !== 'number' ||
      !Number.isSafeInteger(metadata.size) || metadata.size <= 0) {
      throw new UploadRequestError('Geçersiz yükleme bilgisi.');
    }
    if (metadata.size > config.maxFileSizeBytes) throw tooLarge(config.maxFileSizeGb);
    if (metadata.requestId !== undefined &&
      (typeof metadata.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(metadata.requestId))) {
      throw new UploadRequestError('Yükleme istek kimliği geçersiz.');
    }
    const fileName = validateFileName(metadata.fileName, config.allowedExtensions);
    const id = startChunkedUpload(fileName, metadata.size, metadata.requestId);
    return NextResponse.json({ success: true, id }, { status: 201 });
  } catch (error) {
    return uploadErrorResponse(error, request);
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const id = uploadId(request);
    const rawOffset = request.headers.get('Upload-Offset');
    const offset = Number(rawOffset);
    if (!rawOffset || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset)) {
      throw new UploadRequestError('Yükleme parçasının konumu geçersiz.');
    }
    let bodyConsumed = false;
    const nextOffset = await appendUploadChunk(id, offset, async (maxBytes, transferSignal) => {
      const body = await readLimitedBody(request, maxBytes, AbortSignal.any([request.signal, transferSignal]));
      bodyConsumed = true;
      return body;
    });
    // A replay may still be sending its body when the saved offset is returned.
    if (!bodyConsumed && request.body) await readLimitedBody(request, UPLOAD_CHUNK_BYTES);
    return NextResponse.json({ success: true, offset: nextOffset });
  } catch (error) {
    return uploadErrorResponse(error, request);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    await cancelChunkedUpload(uploadId(request));
    return NextResponse.json({ success: true });
  } catch (error) {
    return uploadErrorResponse(error, request);
  }
}

export async function POST(request: NextRequest) {
  try {
    // Check authentication
    const session = await getSession();
    if (!session.isLoggedIn) {
      return NextResponse.json(
        { success: false, message: 'Yetkisiz erişim. Lütfen giriş yapın.' },
        { status: 401, headers: { Connection: 'close' } }
      );
    }

    const result = await streamUpload(request);

    if (result.success) {
      return NextResponse.json({
        success: true,
        message: result.message,
        fileName: result.fileName,
        filePath: result.filePath,
        size: result.size,
      });
    }

    reportError('SSH_UPLOAD_FAILURE')
    return NextResponse.json(
      { success: false, message: result.message },
      { status: 500 }
    );
  } catch (error) {
    return uploadErrorResponse(error, request);
  }
}
