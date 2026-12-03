import { reportError } from '@/lib/monitoring.cjs'
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import busboy from 'busboy';
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { uploadFileViaSSH } from '@/lib/ssh';
import { getUploadConfig, UploadConfigurationError } from '@/lib/upload-config';

class UploadRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function getFileExtension(fileName: string): string {
  const lastDot = fileName.lastIndexOf('.');
  return lastDot !== -1 ? fileName.substring(lastDot).toLowerCase() : '';
}

function sanitizeFileName(fileName: string): string {
  // Remove path traversal attempts and dangerous characters
  return fileName
    .replace(/\.\./g, '')
    .replace(/[<>:"|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_');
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
    file.on('limit', () => controller.abort(new UploadRequestError(
      `File is too large. Maximum allowed size is ${config.maxFileSizeGb}GB.`,
      413,
    )));
    if (field !== 'file' || !info.filename) {
      rejectForm();
      return;
    }
    fileName = sanitizeFileName(info.filename);
    if (!config.allowedExtensions.includes(getFileExtension(fileName))) {
      controller.abort(new UploadRequestError(
        `Unsupported file type. Allowed extensions: ${config.allowedExtensions.join(', ')}`,
      ));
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

export async function GET() {
  try {
    return NextResponse.json({ success: true, ...getUploadConfig() });
  } catch (error) {
    if (!(error instanceof UploadConfigurationError)) throw error;
    return NextResponse.json({ success: false, message: error.message }, { status: 503 });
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
    if (error instanceof UploadConfigurationError) {
      return NextResponse.json(
        { success: false, message: error.message },
        { status: 503, headers: { Connection: 'close' } },
      );
    }
    if (request.signal.aborted || error instanceof UploadRequestError) {
      return NextResponse.json(
        { success: false, message: error instanceof UploadRequestError ? error.message : 'Yükleme iptal edildi' },
        { status: error instanceof UploadRequestError ? error.status : 400, headers: { Connection: 'close' } },
      );
    }
    reportError('OP_APP_API_UPLOAD_ROUTE_TS_1', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    return NextResponse.json(
      { success: false, message: `Upload error: ${errorMessage}` },
      { status: 500, headers: { Connection: 'close' } }
    );
  }
}
