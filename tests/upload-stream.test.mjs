import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

function setup({ maxFileSizeBytes = 8, loggedIn = true, upload, configError, chunkedUpload } = {}) {
  const stored = new Map();
  const failures = [];
  const ssh = {
    createChunkedSftpUpload: chunkedUpload ?? ((fileName, _id, size) => {
      const staged = Buffer.alloc(size);
      return {
        async write(offset, bytes) { bytes.copy(staged, offset); },
        async publish() { stored.set(fileName, staged.toString()); },
        async discard() {},
        close() {},
      };
    }),
    async uploadFileViaSSH(fileName, source, complete, signal) {
      assert.ok(source instanceof Readable);
      if (upload) return upload();
      const chunks = [];
      for await (const chunk of source) chunks.push(chunk);
      await complete;
      signal.throwIfAborted();
      stored.set(fileName, Buffer.concat(chunks).toString());
      return { success: true, message: 'uploaded', filePath: '/uploads/' + fileName, size: stored.get(fileName).length };
    },
  };
  const monitoring = { reportError: (...error) => failures.push(error) };
  const route = loadTypeScript('../src/app/api/upload/route.ts', {
    '@/lib/monitoring.cjs': monitoring,
    '@/lib/session': { getSession: async () => ({ isLoggedIn: loggedIn }) },
    '@/lib/upload-config': {
      ...config,
      getUploadConfig() {
        if (configError) throw configError;
        return { allowedExtensions: ['.tif'], maxFileSizeGb: 200, maxFileSizeBytes };
      },
    },
    '@/lib/ssh': ssh,
    get '@/lib/chunked-upload'() {
      return loadTypeScript('../src/lib/chunked-upload.ts', { './ssh': ssh, './monitoring.cjs': monitoring });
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
  assert.equal((await route.GET(chunkRequest('GET'))).status, 503);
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

function chunkRequest(method, { id, offset, body } = {}) {
  const headers = {};
  if (id) headers['Upload-Id'] = id;
  if (offset !== undefined) headers['Upload-Offset'] = String(offset);
  return new Request('http://localhost/api/upload', { method, headers, body, duplex: 'half' });
}

test('authenticates chunk creation, enforces total and assembles ordered chunks exactly once', async () => {
  const start = (size) => chunkRequest('PUT', { body: JSON.stringify({ fileName: 'büyük.tif', size }) });
  assert.equal((await setup({ loggedIn: false }).route.PUT(start(8))).status, 401);
  const { route, stored } = setup();
  assert.equal((await route.PUT(start(9))).status, 413);
  const created = await route.PUT(start(8));
  assert.equal(created.status, 201);
  const { id } = await created.json();

  const send = (offset, body) => route.PATCH(chunkRequest('PATCH', { id, offset, body }));
  assert.equal((await send(4, '5678')).status, 409);
  assert.equal((await send(0, '123456789')).status, 413);
  assert.equal((await (await send(0, '1234')).json()).offset, 4);
  assert.equal((await (await send(0, '1234')).json()).offset, 4);
  const checksum = createHash('sha256').update(createHash('sha256').update('1234').digest()).digest('hex');
  const checkpoint = await (await route.GET(chunkRequest('GET', { id }))).json();
  assert.equal(checkpoint.checksum, checksum);
  assert.equal(stored.size, 0);
  assert.equal((await (await send(4, '5678')).json()).offset, 8);

  const readStatus = async () => (await route.GET(chunkRequest('GET', { id }))).json();
  let status = await readStatus();
  for (let attempt = 0; attempt < 10 && status.state === 'finalizing'; attempt++) {
    await new Promise(setImmediate);
    status = await readStatus();
  }
  assert.equal(status.state, 'complete');
  assert.equal(stored.get('büyük.tif'), '12345678');
  assert.equal((await (await send(4, '5678')).json()).offset, 8);
  assert.equal((await route.DELETE(chunkRequest('DELETE', { id }))).status, 409);
});

test('cancellation releases a stalled chunk request without publishing a partial file', { timeout: 2000 }, async () => {
  const { route, stored } = setup();
  const created = await route.PUT(chunkRequest('PUT', { body: JSON.stringify({ fileName: 'canceled.tif', size: 8 }) }));
  const { id } = await created.json();
  const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('1234')); } });
  const pending = route.PATCH(chunkRequest('PATCH', { id, offset: 0, body }));
  await new Promise(setImmediate);
  assert.equal((await route.DELETE(chunkRequest('DELETE', { id }))).status, 200);
  assert.equal((await pending).status, 410);
  assert.equal((await route.GET(chunkRequest('GET', { id }))).status, 404);
  assert.equal(stored.size, 0);
});

test('a failed SFTP write preserves the preceding confirmed offset and the same upload can continue', async () => {
  const bytes = Buffer.alloc(8);
  const offsets = [];
  let published = false;
  const { route } = setup({
    chunkedUpload: () => ({
      async write(offset, chunk) {
        offsets.push(offset);
        if (offsets.length === 2) {
          chunk.copy(bytes, offset, 0, 2);
          throw new Error('Connection reset after a partial remote write');
        }
        chunk.copy(bytes, offset);
      },
      async publish() { published = true; },
      async discard() { assert.fail('A connection failure must preserve staging'); },
      close() {},
    }),
  });
  const created = await route.PUT(chunkRequest('PUT', { body: JSON.stringify({ fileName: 'resume.tif', size: 8 }) }));
  const { id } = await created.json();
  const write = (offset, body) => route.PATCH(chunkRequest('PATCH', { id, offset, body }));
  assert.equal((await write(0, '1234')).status, 200);
  assert.equal((await write(4, '5678')).status, 503);
  const checkpoint = await (await route.GET(chunkRequest('GET', { id }))).json();
  assert.equal(checkpoint.offset, 4);
  assert.equal(checkpoint.state, 'receiving');
  assert.equal(published, false);
  assert.equal((await write(4, '5678')).status, 200);
  await new Promise(setImmediate);
  assert.equal(published, true);
  assert.equal(bytes.toString(), '12345678');
  assert.deepEqual(offsets, [0, 4, 4]);
});

test('retrying finalization publishes the staged file without asking for its bytes again', async () => {
  let writes = 0;
  let publishes = 0;
  const { route } = setup({
    chunkedUpload: () => ({
      async write() { writes++; },
      async publish() {
        if (++publishes === 1) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
      async discard() { assert.fail('A publish failure must preserve staging'); },
    }),
  });
  const creation = await route.PUT(chunkRequest('PUT', { body: JSON.stringify({ fileName: 'pending.tif', size: 8 }) }));
  const { id } = await creation.json();
  assert.equal((await route.PATCH(chunkRequest('PATCH', { id, offset: 0, body: '12345678' }))).status, 200);
  await new Promise(setImmediate);
  const readStatus = async () => (await route.GET(chunkRequest('GET', { id }))).json();
  const paused = await readStatus();
  assert.equal(paused.state, 'paused');
  assert.equal(paused.offset, 8);
  assert.match(paused.issue, /yeterli boş alan yok/);
  assert.equal((await route.PATCH(chunkRequest('PATCH', { id, offset: 8 }))).status, 200);
  await new Promise(setImmediate);
  assert.equal((await readStatus()).state, 'complete');
  assert.equal(writes, 1);
  assert.equal(publishes, 2);
});

test('browser resumes from the acknowledged byte after a lost response and shrinks a timed-out chunk', async () => {
  const { uploadInChunks } = loadTypeScript('../src/lib/browser-upload.ts');
  const file = new File([new Uint8Array(4 * 1024 ** 2)], 'fixture.ecw');
  let committed = 0;
  let starts = 0;
  let checks = 0;
  const attempts = [];
  const fetchUpload = async (_url, options) => {
    const method = options.method ?? 'GET';
    if (method === 'PUT') {
      starts++;
      return Response.json({ success: true, id: 'fixture' });
    }
    if (method === 'GET') {
      checks++;
      return Response.json({ success: true, state: committed === file.size ? 'complete' : 'receiving', offset: committed });
    }
    assert.equal(method, 'PATCH');
    const offset = Number(options.headers['Upload-Offset']);
    attempts.push({ offset, size: options.body.size });
    assert.equal(offset, committed);
    if (attempts.length === 2) return new Response('', { status: 524 });
    committed += options.body.size;
    if (attempts.length === 1) throw new TypeError('response lost');
    return Response.json({ success: true, offset: committed });
  };
  await uploadInChunks(file, 8 * 1024 ** 2, new AbortController().signal, () => {}, {
    fetchUpload, wait: async () => {}, storage: new Map(),
  });
  assert.equal(starts, 1);
  assert.ok(checks >= 2);
  assert.equal(attempts[1].offset, attempts[0].size);
  assert.equal(attempts[2].offset, attempts[1].offset);
  assert.ok(attempts[2].size < attempts[1].size);
  assert.equal(committed, file.size);
});

test('a new page resumes an interrupted file using the saved transfer without restarting it', async () => {
  const loadClient = () => loadTypeScript('../src/lib/browser-upload.ts').uploadInChunks;
  const bytes = new Uint8Array(4 * 1024 ** 2);
  const file = () => new File([bytes], 'fixture.ecw', { lastModified: 123456 });
  let committed = 0;
  let offline = true;
  let starts = 0;
  const storage = new Map();
  const fetchUpload = async (_url, options) => {
    const method = options.method ?? 'GET';
    if (method === 'PUT') {
      starts++;
      return Response.json({ success: true, id: 'fixture' });
    }
    if (method === 'GET') {
      const prefix = createHash('sha256').update(bytes.subarray(0, committed)).digest();
      const checksum = createHash('sha256').update(prefix).digest('hex');
      return Response.json({
        success: true, offset: committed, state: committed === bytes.length ? 'complete' : 'receiving',
        checksum, checksumBlockBytes: 8 * 1024 ** 2,
      });
    }
    assert.equal(method, 'PATCH');
    assert.equal(Number(options.headers['Upload-Offset']), committed);
    if (offline && committed > 0) throw new TypeError('Connection unavailable');
    committed += options.body.size;
    return Response.json({ success: true, offset: committed });
  };
  const upload = () => loadClient()(file(), 8 * 1024 ** 2, new AbortController().signal, () => {}, {
    fetchUpload, wait: async () => {}, storage,
  });
  await assert.rejects(upload(), /Upload paused at 50\.0%/);
  assert.equal(committed, 2 * 1024 ** 2);
  assert.equal(storage.size, 1);
  offline = false;
  const differentBytes = bytes.slice();
  differentBytes[128 * 1024] = 1;
  const different = new File([differentBytes], 'fixture.ecw', { lastModified: 123456 });
  await assert.rejects(
    loadClient()(different, 8 * 1024 ** 2, new AbortController().signal, () => {}, {
      fetchUpload, wait: async () => {}, storage,
    }),
    /differs from the saved upload/,
  );
  assert.equal(committed, 2 * 1024 ** 2);
  await upload();
  assert.equal(committed, bytes.length);
  assert.equal(starts, 1);
  assert.equal(storage.size, 0);
});

test('browser accepts a newer acknowledged offset that falls inside the requested chunk', async () => {
  const { uploadInChunks } = loadTypeScript('../src/lib/browser-upload.ts');
  const bytes = new Uint8Array(3 * 1024 ** 2);
  const file = new File([bytes], 'fixture.ecw');
  let committed = 0;
  let parts = 0;
  const fetchUpload = async (_url, options) => {
    if (options.method === 'PUT') return Response.json({ success: true, id: 'fixture' });
    if (!options.method) return Response.json({ success: true, state: 'complete', offset: committed });
    assert.equal(Number(options.headers['Upload-Offset']), committed);
    committed += parts++ === 0 ? 256 * 1024 : options.body.size;
    return Response.json({ success: true, offset: committed });
  };
  await uploadInChunks(file, 8 * 1024 ** 2, new AbortController().signal, () => {}, {
    fetchUpload, wait: async () => {}, storage: new Map(),
  });
  assert.equal(committed, bytes.length);
});

test('retrying an upload start reuses the transfer even when its first response was lost', async () => {
  const { route } = setup();
  const start = () => route.PUT(chunkRequest('PUT', { body: JSON.stringify({
    fileName: 'fixture.tif', size: 8, requestId: '0123456789abcdef0123456789abcdef',
  }) }));
  const { id } = await (await start()).json();
  assert.equal((await (await start()).json()).id, id);
  assert.equal((await route.DELETE(chunkRequest('DELETE', { id }))).status, 200);
});
