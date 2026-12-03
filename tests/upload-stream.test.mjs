import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);

function loadTypeScript(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const compiled = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name),
    compiled,
    compiled.exports,
  );
  return compiled.exports;
}

const config = loadTypeScript('../src/lib/upload-config.ts');

function setup({ maxFileSizeBytes = 8, loggedIn = true, upload, configError } = {}) {
  const stored = new Map();
  const failures = [];
  const route = loadTypeScript('../src/app/api/upload/route.ts', {
    '@/lib/monitoring.cjs': { reportError: (...error) => failures.push(error) },
    '@/lib/session': { getSession: async () => ({ isLoggedIn: loggedIn }) },
    '@/lib/upload-config': {
      ...config,
      getUploadConfig() {
        if (configError) throw configError;
        return { allowedExtensions: ['.tif'], maxFileSizeGb: 200, maxFileSizeBytes };
      },
    },
    '@/lib/ssh': {
      async uploadFileViaSSH(fileName, source, complete) {
        assert.ok(source instanceof Readable);
        if (upload) return upload();
        const chunks = [];
        for await (const chunk of source) chunks.push(chunk);
        await complete;
        stored.set(fileName, Buffer.concat(chunks).toString());
        return { success: true, message: 'uploaded', filePath: '/uploads/' + fileName, size: stored.get(fileName).length };
      },
    },
  });
  return { route, stored, failures };
}

function multipart(content, fileName = 'test.tif', complete = true, signal) {
  const body = new ReadableStream({
    start(controller) {
      if (fileName) {
        const header = `--sample\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
        controller.enqueue(Buffer.from(header));
        controller.enqueue(Buffer.from(content));
      }
      if (complete) controller.enqueue(Buffer.from('\r\n--sample--\r\n'));
      controller.close();
    },
  });
  const request = new Request('http://localhost/api/upload', {
    method: 'POST', body, duplex: 'half', signal,
    headers: { 'Content-Type': 'multipart/form-data; boundary=sample' },
  });
  request.formData = () => { throw new Error('Upload must consume the request as a stream'); };
  return request;
}

test('the upload limit comes from the runtime environment and requires a valid value', () => {
  const previous = process.env.UPLOAD_MAX_FILE_SIZE_GB;
  try {
    delete process.env.UPLOAD_MAX_FILE_SIZE_GB;
    assert.throws(() => config.getUploadConfig(), /UPLOAD_MAX_FILE_SIZE_GB/);
    process.env.UPLOAD_MAX_FILE_SIZE_GB = 'invalid';
    assert.throws(() => config.getUploadConfig(), /UPLOAD_MAX_FILE_SIZE_GB/);
    process.env.UPLOAD_MAX_FILE_SIZE_GB = '200';
    assert.equal(config.getUploadConfig().maxFileSizeBytes, 200 * 1024 ** 3);
    process.env.UPLOAD_MAX_FILE_SIZE_GB = '12';
    assert.equal(config.getUploadConfig().maxFileSizeGb, 12);
  } finally {
    if (previous === undefined) delete process.env.UPLOAD_MAX_FILE_SIZE_GB;
    else process.env.UPLOAD_MAX_FILE_SIZE_GB = previous;
  }
});

test('streams a multipart upload at the exact limit and preserves the response fields', async () => {
  const { route, stored } = setup();
  const response = await route.POST(multipart('12345678', 'test space.tif'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    success: true, message: 'uploaded', fileName: 'test_space.tif', filePath: '/uploads/test_space.tif', size: 8,
  });
  assert.equal(stored.get('test_space.tif'), '12345678');
});

test('rejects oversized, invalid-extension and truncated uploads before publishing', async () => {
  const { route, stored, failures } = setup();
  assert.equal((await route.POST(multipart('123456789'))).status, 413);
  assert.equal((await route.POST(multipart('12345', 'test.zip'))).status, 400);
  assert.equal((await route.POST(multipart('12345', 'test.tif', false))).status, 400);
  assert.equal(stored.size, 0);
  assert.equal(failures.length, 0);
});

test('rejects unauthenticated uploads and reports an operational SFTP failure', async () => {
  assert.equal((await setup({ loggedIn: false }).route.POST(multipart('12345'))).status, 401);
  const error = new Error('SFTP failed');
  const { route, failures } = setup({ upload: () => { throw error; } });
  assert.equal((await route.POST(multipart('12345'))).status, 500);
  assert.equal(failures[0][1], error);
});

test('the upload API is unavailable when its limit is missing', async () => {
  const configError = new config.UploadConfigurationError('Set UPLOAD_MAX_FILE_SIZE_GB');
  const { route, stored } = setup({ configError });
  assert.equal((await route.GET()).status, 503);
  assert.equal((await route.POST(multipart('12345'))).status, 503);
  assert.equal(stored.size, 0);
});

test('disconnecting during SSH setup closes the connection without waiting for a stalled command', { timeout: 2000 }, async (t) => {
  let commandStarted;
  const command = new Promise((resolve) => { commandStarted = resolve; });
  let closed = false;
  class StalledSSHClient extends EventEmitter {
    connect() { queueMicrotask(() => this.emit('ready')); }
    sftp(callback) { callback(null, {}); }
    exec() { commandStarted(); }
    end() { closed = true; }
  }

  for (const [key, value] of Object.entries({ SSH_HOST: 'fixture', SSH_USERNAME: 'fixture', SSH_PASSWORD: 'fixture', SSH_PRIVATE_KEY: '' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { uploadFileViaSSH } = loadTypeScript('../src/lib/ssh.ts', { ssh2: { Client: StalledSSHClient } });
  const controller = new AbortController();
  const upload = uploadFileViaSSH('test.tif', Readable.from([]), Promise.resolve(), controller.signal);
  await command;
  controller.abort(new Error('Client disconnected'));
  await assert.rejects(upload, /Client disconnected/);
  assert.equal(closed, true);
});
