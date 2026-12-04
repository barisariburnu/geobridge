import { Client, ConnectConfig, SFTPWrapper } from 'ssh2';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { existsSync, readFileSync } from 'fs';

interface SSHConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  sudoEnabled: boolean;
  sudoPassword?: string;
  tempUploadPath: string;
}

interface UploadResult {
  success: boolean;
  message: string;
  filePath?: string;
}

interface FileListItem {
  name: string;
  size: number;
  modifiedDate: string;
  isDirectory: boolean;
}

function cleanEnv(value?: string): string | undefined {
  const cleaned = value?.trim();
  return cleaned ? cleaned : undefined;
}

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (!value) return defaultValue;
  const normalized = value.trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(normalized);
}

function resolvePrivateKey(rawPrivateKey?: string): string | undefined {
  const keyValue = cleanEnv(rawPrivateKey);
  if (!keyValue) return undefined;

  const normalized = keyValue.replace(/\\n/g, '\n');

  if (normalized.includes('BEGIN OPENSSH PRIVATE KEY') || normalized.includes('BEGIN RSA PRIVATE KEY')) {
    return normalized;
  }

  if (existsSync(normalized)) {
    return readFileSync(normalized, 'utf8');
  }

  return normalized;
}

function getSSHConfig(): SSHConfig {
  const sshPassword = cleanEnv(process.env.SSH_PASSWORD);
  return {
    host: cleanEnv(process.env.SSH_HOST) || '',
    port: parseInt(cleanEnv(process.env.SSH_PORT) || '22', 10),
    username: cleanEnv(process.env.SSH_USERNAME) || '',
    password: sshPassword,
    privateKey: resolvePrivateKey(process.env.SSH_PRIVATE_KEY),
    sudoEnabled: parseBoolean(cleanEnv(process.env.SUDO_ENABLED), true),
    sudoPassword: cleanEnv(process.env.SUDO_PASSWORD) || sshPassword,
    tempUploadPath: cleanEnv(process.env.TEMP_UPLOAD_PATH) || '/tmp',
  };
}

function validateSSHConfig(config: SSHConfig) {
  if (!config.host) {
    throw new Error('SSH_HOST tanımlı değil');
  }

  if (!config.username) {
    throw new Error('SSH_USERNAME tanımlı değil');
  }

  if (!config.password && !config.privateKey) {
    throw new Error('SSH_PASSWORD veya SSH_PRIVATE_KEY tanımlı olmalı');
  }
}

function expandPath(path: string, username: string): string {
  if (!path) return `/home/${username}`;
  if (path === '~') return `/home/${username}`;
  if (path.startsWith('~/')) return `/home/${username}/${path.slice(2)}`;
  return path;
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildConnectConfig(config: SSHConfig): ConnectConfig {
  const connectConfig: ConnectConfig = {
    host: config.host,
    port: config.port,
    username: config.username,
    readyTimeout: 30000,
    keepaliveInterval: 10000,
    keepaliveCountMax: 3,
    tryKeyboard: true,
  };

  if (config.privateKey) connectConfig.privateKey = config.privateKey;
  if (config.password) connectConfig.password = config.password;

  return connectConfig;
}

function attachKeyboardInteractiveHandler(conn: Client, config: SSHConfig) {
  conn.on('keyboard-interactive', (_name, _instructions, _lang, _prompts, finish) => {
    if (config.password) return finish([config.password]);
    finish([]);
  });
}

function parseLsOutput(output: string): FileListItem[] {
  const lines = output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith('total '));

  const files: FileListItem[] = [];

  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 9) continue;

    const permissions = parts[0];
    const isDirectory = permissions.startsWith('d');
    const size = parseInt(parts[4], 10) || 0;
    const date = `${parts[5]} ${parts[6]} ${parts[7]}`;
    const name = parts.slice(8).join(' ');

    if (name !== '.' && name !== '..' && !/^\.geobridge-upload-[\da-f-]{36}(?:-copy-[\da-f-]{36})?\.part$/.test(name)) {
      files.push({ name, size, modifiedDate: date, isDirectory });
    }
  }

  return files;
}

function buildSudoCommand(command: string, config: SSHConfig): string {
  if (!config.sudoEnabled) return command;
  if (config.sudoPassword) {
    return `echo ${shellEscape(config.sudoPassword)} | sudo -S bash -lc ${shellEscape(command)}`;
  }
  return `sudo -n bash -lc ${shellEscape(command)}`;
}

function executeCommand(conn: Client, command: string): Promise<{ code: number; output: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, stream) => {
      if (err) return reject(err);

      let output = '';
      let stdout = '';
      stream.on('data', (data: Buffer) => {
        const text = data.toString();
        output += text;
        stdout += text;
      });
      stream.stderr.on('data', (data: Buffer) => {
        output += data.toString();
      });
      stream.on('error', reject);
      stream.on('close', (code: number) => {
        resolve({ code: code ?? 1, output, stdout });
      });
    });
  });
}

async function waitForSSH<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {};
  const canceled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([operation, canceled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function openUploadStream(sftp: SFTPWrapper, path: string, signal: AbortSignal) {
  // Check write permissions before attaching the non-replayable HTTP stream.
  const opening = new Promise<Buffer>((resolve, reject) => {
    sftp.open(path, 'wx', 0o600, (error, handle) => error ? reject(error) : resolve(handle));
  });
  const handle = await waitForSSH(opening, signal);
  return sftp.createWriteStream(path, { handle });
}

interface UploadConnection {
  conn: Client;
  sftp: SFTPWrapper;
  lost: AbortSignal;
}

async function connectUpload(config: SSHConfig, signal: AbortSignal): Promise<UploadConnection> {
  signal.throwIfAborted();
  const conn = new Client();
  const lost = new AbortController();
  attachKeyboardInteractiveHandler(conn, config);
  conn.on('error', (error) => lost.abort(error));
  conn.once('close', () => lost.abort(new Error('SSH connection closed')));
  const connected = AbortSignal.any([signal, lost.signal]);
  const ready = once(conn, 'ready', { signal: connected });
  try {
    conn.connect(buildConnectConfig(config));
    await ready;
    const opening = new Promise<SFTPWrapper>((resolve, reject) => {
      conn.sftp((error, channel) => error ? reject(error) : resolve(channel));
    });
    const sftp = await waitForSSH(opening, connected);
    return { conn, sftp, lost: lost.signal };
  } catch (error) {
    lost.abort(error);
    await ready.catch(() => {});
    conn.destroy();
    throw error;
  }
}

function sftpOperation<T>(signal: AbortSignal, run: (callback: (error?: Error | null, result?: T) => void) => void) {
  signal.throwIfAborted();
  return waitForSSH(new Promise<T>((resolve, reject) => {
    run((error, result) => error ? reject(error) : resolve(result as T));
  }), signal);
}

export function createChunkedSftpUpload(fileName: string, stageId: string, totalBytes: number) {
  const config = getSSHConfig();
  validateSSHConfig(config);
  const targetPath = expandPath(process.env.TARGET_PATH || '~/workspace/geoserver-docker/geoserver_data/uploads', config.username);
  const stageName = `.geobridge-upload-${stageId}.part`;
  const targetStage = `${targetPath.replace(/\/$/, '')}/${stageName}`;
  const tempStage = `${config.tempUploadPath.replace(/\/$/, '')}/${stageName}`;
  const finalPath = `${targetPath.replace(/\/$/, '')}/${fileName}`;
  let remote: UploadConnection | undefined;
  let stagePath: string | undefined;
  let finalIdentity: string | undefined;
  let openedStage = false;
  let uncertainOpen: string | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const copies = new Set<string>();

  function close() {
    clearTimeout(idleTimer);
    remote?.conn.destroy();
    remote = undefined;
  }

  async function withConnection<T>(
    signal: AbortSignal,
    operation: (connection: UploadConnection, signal: AbortSignal) => Promise<T>,
  ) {
    clearTimeout(idleTimer);
    try {
      signal.throwIfAborted();
      if (!remote || remote.lost.aborted) {
        remote = await connectUpload(config, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      }
      return await operation(remote, AbortSignal.any([signal, remote.lost]));
    } catch (error) {
      close();
      throw error;
    } finally {
      if (remote) {
        idleTimer = setTimeout(close, 60_000);
        idleTimer.unref();
      }
    }
  }

  async function command(conn: Client, line: string, signal: AbortSignal, sudo = false) {
    signal.throwIfAborted();
    const localized = `export LC_ALL=C; ${line}`;
    const result = await waitForSSH(executeCommand(conn, sudo ? buildSudoCommand(localized, config) : localized), signal);
    if (result.code !== 0 && /no space left on device|disk quota exceeded/i.test(result.output)) {
      throw Object.assign(new Error('SFTP filesystem has insufficient space'), { code: 'ENOSPC' });
    }
    return result;
  }

  async function checkSpace(conn: Client, directory: string, bytesNeeded: number, signal: AbortSignal, sudo = false) {
    const result = await command(conn, `df -Pk -- ${shellEscape(directory)}`, signal, sudo);
    const columns = result.stdout.trimEnd().split('\n').at(-1)?.trim().split(/\s+/);
    if (result.code === 0 && columns && /^\d+$/.test(columns[3] ?? '') &&
      Number(columns[3]) * 1024 < bytesNeeded) {
      throw Object.assign(new Error('SFTP filesystem has insufficient space'), { code: 'ENOSPC' });
    }
  }

  async function openStage(connection: UploadConnection, signal: AbortSignal) {
    const { conn, sftp } = connection;
    if (!stagePath) {
      const prepared = await command(conn, `mkdir -p -- ${shellEscape(targetPath)}`, signal);
      if (prepared.code === 0) {
        await checkSpace(conn, targetPath, totalBytes, signal);
        stagePath = targetStage;
      } else if (!config.sudoEnabled) {
        throw Object.assign(new Error('SFTP target is not writable'), { code: 'EACCES' });
      } else {
        stagePath = tempStage;
      }
    }

    if (openedStage) {
      return sftpOperation<Buffer>(signal, callback => sftp.open(stagePath!, 'r+', callback));
    }
    try {
      if (stagePath === tempStage && tempStage !== targetStage) {
        const prepared = await command(conn, `mkdir -p -- ${shellEscape(config.tempUploadPath)}`, signal);
        if (prepared.code !== 0) throw Object.assign(new Error('SFTP staging directory is not writable'), { code: 'EACCES' });
        const target = await command(conn, `mkdir -p -- ${shellEscape(targetPath)}`, signal, true);
        if (target.code !== 0) throw Object.assign(new Error('SFTP target is not writable with sudo'), { code: 'EACCES' });
        await checkSpace(conn, targetPath, totalBytes, signal, true);
        await checkSpace(conn, config.tempUploadPath, totalBytes, signal);
      }
      let handle: Buffer;
      try {
        handle = await sftpOperation<Buffer>(signal, callback => sftp.open(stagePath!, 'wx+', 0o600, callback));
      } catch (error) {
        if (signal.aborted) uncertainOpen = stagePath;
        signal.throwIfAborted();
        // The earlier OPEN may have succeeded before its connection broke.
        if (uncertainOpen !== stagePath) throw error;
        const existing = await sftpOperation<{ size: number; mode: number; uid: number }>(
          signal, callback => sftp.lstat(stagePath!, callback),
        )
          .catch(() => undefined);
        const ownUid = await command(conn, 'id -u', signal);
        if (existing?.size !== 0 || (existing.mode & 0o170000) !== 0o100000 || ownUid.code !== 0 ||
          !/^\d+$/.test(ownUid.stdout.trim()) || existing.uid !== Number(ownUid.stdout.trim())) throw error;
        handle = await sftpOperation<Buffer>(signal, callback => sftp.open(stagePath!, 'r+', callback));
      }
      uncertainOpen = undefined;
      openedStage = true;
      return handle;
    } catch (error) {
      signal.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (stagePath === targetStage && tempStage !== targetStage && config.sudoEnabled && (Number(code) === 3 || code === 'EACCES')) {
        stagePath = tempStage;
        return openStage(connection, signal);
      }
      throw error;
    }
  }

  async function publishOn(connection: UploadConnection, signal: AbortSignal, sudo: boolean) {
    const { conn } = connection;
    if (finalIdentity) {
      const final = await command(conn, `stat -c '%d:%i' -- ${shellEscape(finalPath)}`, signal, sudo);
      if (final.code === 0 && final.stdout.trim() === finalIdentity) return true;
    }
    if (stagePath === tempStage && tempStage !== targetStage) {
      const copy = targetStage.replace(/\.part$/, `-copy-${randomUUID()}.part`);
      copies.add(copy);
      const source = shellEscape(tempStage);
      const destination = shellEscape(targetStage);
      const candidate = shellEscape(copy);
      const prepare = [
        `trap ${shellEscape(`rm -f -- ${candidate}`)} EXIT`,
        `if command -v flock >/dev/null && [ -e ${source} ]; then`,
        `  exec 9<${source} && flock -x 9 || exit 1`,
        'fi',
        `if [ -e ${source} ]; then`,
        `  if [ "$(stat -c %d -- ${source})" = "$(stat -c %d -- ${shellEscape(targetPath)})" ]; then`,
        `    mv -fT -- ${source} ${destination}`,
        `  elif cp -p -- ${source} ${candidate} && chmod 600 -- ${candidate} && mv -fT -- ${candidate} ${destination}; then`,
        `    rm -f -- ${source}`,
        `  else rm -f -- ${candidate}; exit 1; fi`,
        'fi',
      ].join('\n');
      const copied = await command(conn, prepare, signal, sudo);
      if (copied.code === 0) copies.delete(copy);
      if (copied.code !== 0) return false;
    }
    const staged = await command(conn, `stat -c '%d:%i:%s' -- ${shellEscape(targetStage)}`, signal, sudo);
    const parts = /^(\d+:\d+):(\d+)$/.exec(staged.stdout.trim());
    if (staged.code !== 0 || !parts || Number(parts[2]) !== totalBytes) return false;
    finalIdentity = parts[1];
    const publish = `chmod 644 -- ${shellEscape(targetStage)} && mv -fT -- ${shellEscape(targetStage)} ${shellEscape(finalPath)}`;
    return (await command(conn, publish, signal, sudo)).code === 0;
  }

  return {
    async write(offset: number, bytes: Buffer, signal: AbortSignal) {
      await withConnection(AbortSignal.any([signal, AbortSignal.timeout(35_000)]), async (connection, active) => {
        const { conn, sftp } = connection;
        const handle = await openStage(connection, active);
        const attrs = await sftpOperation<{ size: number }>(active, callback => sftp.fstat(handle, callback));
        if (attrs.size < offset) {
          throw Object.assign(new Error('SFTP staging file is shorter than the acknowledged offset'), { code: 'UPLOAD_STAGE_LOST' });
        }
        try {
          await sftpOperation<number>(active, callback => sftp.write(handle, bytes, 0, bytes.length, offset, callback));
          await sftpOperation<void>(active, callback => sftp.close(handle, callback));
        } catch (error) {
          active.throwIfAborted();
          const directory = stagePath === tempStage ? config.tempUploadPath : targetPath;
          await checkSpace(conn, directory, Math.max(1, offset + bytes.length - attrs.size), active);
          throw error;
        }
      });
    },
    async publish(signal: AbortSignal) {
      try {
        await withConnection(signal, async (connection, active) => {
          const direct = stagePath === targetStage && await publishOn(connection, active, false);
          if (!direct && !(config.sudoEnabled && await publishOn(connection, active, true))) {
            throw Object.assign(new Error('SFTP target file could not be published'), { code: 'UPLOAD_PUBLISH_FAILED' });
          }
          if (copies.size > 0) {
            const cleanup = `rm -f -- ${[...copies].map(shellEscape).join(' ')}`;
            await command(connection.conn, cleanup, active, !direct).catch(() => {});
          }
        });
      } finally {
        close();
      }
    },
    async discard() {
      try {
        if (!stagePath) return;
        await withConnection(AbortSignal.timeout(15_000), async ({ conn }, active) => {
          const result = await command(conn, `rm -f -- ${shellEscape(stagePath!)}`, active);
          if (result.code !== 0 && !config.sudoEnabled) throw new Error('SFTP staging file could not be removed');
          if (config.sudoEnabled && (result.code !== 0 || (stagePath === tempStage && tempStage !== targetStage))) {
            const cleanup = `rm -f -- ${[stagePath!, targetStage, ...copies].map(shellEscape).join(' ')}`;
            if ((await command(conn, cleanup, active, true)).code !== 0) {
              throw new Error('SFTP staging file could not be removed');
            }
          }
        });
      } finally {
        close();
      }
    },
  };
}

export async function uploadFileViaSSH(
  fileName: string,
  source: Readable,
  multipartComplete: Promise<void>,
  requestSignal: AbortSignal,
): Promise<UploadResult & { size: number }> {
  const config = getSSHConfig();
  validateSSHConfig(config);

  const targetPathRaw = process.env.TARGET_PATH || '~/workspace/geoserver-docker/geoserver_data/uploads';
  const targetPath = expandPath(targetPathRaw, config.username);
  const stageName = `.geobridge-upload-${randomUUID()}.part`;
  const targetDirectory = targetPath.replace(/\/$/, '');
  const targetFilePath = `${targetDirectory}/${fileName}`;
  const targetStagePath = `${targetDirectory}/${stageName}`;
  const tempStagePath = `${config.tempUploadPath.replace(/\/$/, '')}/${stageName}`;
  const conn = new Client();
  const connectionLost = new AbortController();
  const signal = AbortSignal.any([requestSignal, connectionLost.signal]);
  const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const attemptedStagePaths = new Set<string>();
  let openedStagePath: string | undefined;
  let targetStageNeedsSudoCleanup = false;
  let published = false;

  attachKeyboardInteractiveHandler(conn, config);
  conn.on('error', (error) => connectionLost.abort(new Error(`SSH bağlantı hatası: ${error.message}`)));
  conn.once('close', () => connectionLost.abort(new Error('SSH bağlantısı kapandı')));

  try {
    signal.throwIfAborted();
    const ready = once(conn, 'ready', { signal: setupSignal });
    try {
      conn.connect(buildConnectConfig(config));
    } catch (error) {
      connectionLost.abort(error);
      await ready.catch(() => {});
      throw error;
    }
    await ready;
    const sftpOpening = new Promise<SFTPWrapper>((resolve, reject) => {
      conn.sftp((error, channel) => error ? reject(error) : resolve(channel));
    });
    const sftp = await waitForSSH(sftpOpening, setupSignal);

    let destination: Awaited<ReturnType<typeof openUploadStream>>;
    try {
      const mkdir = await waitForSSH(executeCommand(conn, `mkdir -p -- ${shellEscape(targetPath)}`), setupSignal);
      if (mkdir.code !== 0) throw new Error(`Hedef dizin oluşturulamadı. ${mkdir.output}`);
      attemptedStagePaths.add(targetStagePath);
      destination = await openUploadStream(sftp, targetStagePath, setupSignal);
      openedStagePath = targetStagePath;
    } catch (error) {
      setupSignal.throwIfAborted();
      if (!config.sudoEnabled) throw error;
      const mkdir = await waitForSSH(executeCommand(conn, `mkdir -p -- ${shellEscape(config.tempUploadPath)}`), setupSignal);
      if (mkdir.code !== 0) throw new Error(`Geçici dizin oluşturulamadı. ${mkdir.output}`);
      attemptedStagePaths.add(tempStagePath);
      destination = await openUploadStream(sftp, tempStagePath, setupSignal);
      openedStagePath = tempStagePath;
    }

    // ssh2 finishes writes before the SFTP server acknowledges closing the file.
    await Promise.all([pipeline(source, destination, { signal }), once(destination, 'close', { signal })]);
    await multipartComplete;
    signal.throwIfAborted();

    const publish = `chmod 644 -- ${shellEscape(targetStagePath)} && mv -fT -- ${shellEscape(targetStagePath)} ${shellEscape(targetFilePath)}`;
    let usedSudo = openedStagePath !== targetStagePath;
    if (!usedSudo) {
      const result = await waitForSSH(executeCommand(conn, publish), signal);
      if (result.code !== 0 && !config.sudoEnabled) {
        throw new Error(`Dosya hedefe taşınamadı. ${result.output}`);
      }
      usedSudo = result.code !== 0;
    }
    if (usedSudo) {
      signal.throwIfAborted();
      targetStageNeedsSudoCleanup = true;
      if (openedStagePath !== targetStagePath) {
        const prepare = `mkdir -p -- ${shellEscape(targetPath)} && mv -fT -- ${shellEscape(openedStagePath)} ${shellEscape(targetStagePath)}`;
        const result = await waitForSSH(executeCommand(conn, buildSudoCommand(prepare, config)), signal);
        if (result.code !== 0) throw new Error(`Dosya hedef dizinde hazırlanamadı. ${result.output}`);
        signal.throwIfAborted();
      }
      const result = await waitForSSH(executeCommand(conn, buildSudoCommand(publish, config)), signal);
      if (result.code !== 0) throw new Error(`Dosya sudo ile taşınamadı. ${result.output}`);
    }
    published = true;
    return {
      success: true,
      message: usedSudo ? 'Dosya sudo ile hedef klasöre taşındı' : 'Dosya başarıyla hedef klasöre yüklendi',
      filePath: targetFilePath,
      size: destination.bytesWritten,
    };
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    if (!published && !connectionLost.signal.aborted) {
      try {
        const cleanupSignal = AbortSignal.any([connectionLost.signal, AbortSignal.timeout(10_000)]);
        for (const path of attemptedStagePaths) {
          await waitForSSH(executeCommand(conn, `rm -f -- ${shellEscape(path)}`), cleanupSignal);
        }
        if (targetStageNeedsSudoCleanup) {
          const cleanup = buildSudoCommand(`rm -f -- ${shellEscape(targetStagePath)}`, config);
          await waitForSSH(executeCommand(conn, cleanup), cleanupSignal);
        }
      } catch { /* If SSH failed, the incomplete file retains its staging name. */ }
    }
    conn.end();
  }
}

export async function listUploadedFiles(): Promise<FileListItem[]> {
  const config = getSSHConfig();
  validateSSHConfig(config);

  const targetPathRaw = process.env.TARGET_PATH || '~/workspace/geoserver-docker/geoserver_data/uploads';
  const targetPath = expandPath(targetPathRaw, config.username);

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const finishResolve = (value: FileListItem[]) => {
      if (!settled) {
        settled = true;
        conn.end();
        resolve(value);
      }
    };
    const finishReject = (error: Error) => {
      if (!settled) {
        settled = true;
        conn.end();
        reject(error);
      }
    };

    attachKeyboardInteractiveHandler(conn, config);

    conn.on('ready', async () => {
      try {
        const normal = await executeCommand(conn, `ls -la ${shellEscape(targetPath)}`);
        if (normal.code === 0) {
          return finishResolve(parseLsOutput(normal.output));
        }

        if (!config.sudoEnabled) {
          return finishReject(new Error(`Dosya listeleme komutu başarısız oldu. ${normal.output}`));
        }

        const sudoList = await executeCommand(conn, buildSudoCommand(`ls -la ${shellEscape(targetPath)}`, config));
        if (sudoList.code !== 0) {
          return finishReject(new Error(`Dosya listeleme komutu başarısız oldu. ${sudoList.output}`));
        }

        finishResolve(parseLsOutput(sudoList.output));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Bilinmeyen hata';
        finishReject(new Error(message));
      }
    });

    conn.on('error', (err) => {
      finishReject(new Error(`SSH bağlantı hatası: ${err.message}`));
    });

    conn.connect(buildConnectConfig(config));
  });
}

export async function deleteFileFromServer(fileName: string): Promise<UploadResult> {
  const config = getSSHConfig();
  validateSSHConfig(config);

  const targetPathRaw = process.env.TARGET_PATH || '~/workspace/geoserver-docker/geoserver_data/uploads';
  const targetPath = expandPath(targetPathRaw, config.username);
  const filePath = `${targetPath.replace(/\/$/, '')}/${fileName}`;

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const finishResolve = (value: UploadResult) => {
      if (!settled) {
        settled = true;
        conn.end();
        resolve(value);
      }
    };
    const finishReject = (error: Error) => {
      if (!settled) {
        settled = true;
        conn.end();
        reject(error);
      }
    };

    attachKeyboardInteractiveHandler(conn, config);

    conn.on('ready', async () => {
      try {
        const normal = await executeCommand(conn, `rm -f ${shellEscape(filePath)}`);
        if (normal.code === 0) {
          return finishResolve({ success: true, message: 'Dosya başarıyla silindi' });
        }

        if (!config.sudoEnabled) {
          return finishResolve({ success: false, message: `Dosya silme başarısız. ${normal.output}` });
        }

        const sudoDelete = await executeCommand(conn, buildSudoCommand(`rm -f ${shellEscape(filePath)}`, config));
        if (sudoDelete.code === 0) {
          return finishResolve({ success: true, message: 'Dosya sudo ile başarıyla silindi' });
        }

        finishResolve({ success: false, message: `Dosya silme başarısız. ${sudoDelete.output}` });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Bilinmeyen hata';
        finishReject(new Error(message));
      }
    });

    conn.on('error', (err) => {
      finishReject(new Error(`SSH bağlantı hatası: ${err.message}`));
    });

    conn.connect(buildConnectConfig(config));
  });
}

export async function testSSHConnection(): Promise<{ success: boolean; message: string }> {
  const config = getSSHConfig();

  try {
    validateSSHConfig(config);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'SSH yapılandırması geçersiz';
    return { success: false, message };
  }

  return new Promise((resolve) => {
    const conn = new Client();
    attachKeyboardInteractiveHandler(conn, config);

    conn.on('ready', () => {
      conn.end();
      resolve({ success: true, message: 'SSH bağlantısı başarılı' });
    });

    conn.on('error', (err) => {
      resolve({ success: false, message: `SSH bağlantı hatası: ${err.message}` });
    });

    conn.connect(buildConnectConfig(config));
  });
}
