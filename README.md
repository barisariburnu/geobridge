# GeoBridge

GeoBridge is an open-source Next.js application for securely uploading geospatial files to a remote GeoServer data directory over SSH/SFTP.

## Highlights

- Secure web login with server-side session management
- Upload geospatial files from the browser to a GeoServer data directory via SSH/SFTP
- Optional sudo fallback for restricted target directories
- File listing and file deletion from the web UI
- Mandatory confirmation dialog before file deletion
- Environment-based upload rules (`.env`) for max file size and allowed extensions
- Environment-based configuration (`.env`)

## Tech Stack

- Next.js (App Router)
- TypeScript
- Tailwind CSS + Radix UI components
- `ssh2` for SSH/SFTP operations
- `iron-session` for authentication sessions

## How It Works

1. User signs in from the web interface.
2. The browser sends large files in chunks of up to 8 MiB. The upload API acknowledges each byte offset and reports when the assembled file is published. Smaller files and existing multipart API clients can use [`POST /api/upload`](src/app/api/upload/route.ts).
3. Server connects to remote host using SSH credentials configured in `.env`.
4. [`uploadFileViaSSH()`](src/lib/ssh.ts) streams the file to a temporary name in `TARGET_PATH`. If opening the file there fails and sudo is enabled, it streams to `TEMP_UPLOAD_PATH`. The complete file is then published under its final name.
5. File listing/deletion is handled via [`/api/files`](src/app/api/files/route.ts).
6. Upload constraints are resolved from `.env` through [`getUploadConfig()`](src/lib/upload-config.ts:53).

[AI agent installation guide](AGENT_INSTALL.md) for provisioning a fresh host and verifying uploads.

## Docker Compose

The `geobridge` Compose project runs the web application. It connects over SSH/SFTP to a Linux host that already has a GeoServer data directory. GeoBridge requires no database. To keep uploaded files on a single host, run GeoBridge and its HTTPS entry point on the GeoServer host.

1. Install Docker Engine with the Docker Compose plugin. Clone the repository and create your local configuration file.

   ```bash
   git clone https://github.com/barisariburnu/geobridge.git
   cd geobridge
   cp .env.example .env
   chmod 600 .env
   ```

2. Find the **actual GeoServer data directory on the SSH host**. GeoServer's file browser displays `data_dir` as a starting location. If GeoServer runs in a container, inspect its mounts on the GeoServer host and use the host-side source corresponding to the container's data directory. [GeoServer data directory documentation](https://docs.geoserver.org/stable/en/user/datadirectory/location/)

   ```bash
   docker inspect geoserver --format '{{range .Mounts}}{{println .Source "->" .Destination}}{{end}}'
   ```

   Replace `geoserver` with the container name. For example, if the data directory maps from `/srv/geoserver/data_dir` on the SSH host, Compose uses `/srv/geoserver/data_dir/uploads`. Create the `uploads` directory if needed. Give the SSH account write access to that directory and the GeoServer runtime account read access to new files.

3. Edit `.env` using [the example file](.env.example) as a reference.

   | Setting | Value |
   | --- | --- |
   | `GEOSERVER_DATA_DIR` | Absolute path to the GeoServer data directory on the SSH host. The default upload target is `GEOSERVER_DATA_DIR/uploads`. |
   | `SSH_HOST`, `SSH_PORT`, `SSH_USERNAME` | The SSH endpoint reachable from the GeoBridge container and the account used to write uploads. |
   | `SSH_PASSWORD` or `SSH_PRIVATE_KEY` | Credentials for that SSH account. For better separation, use a read-only private key mount and set `SSH_PRIVATE_KEY` to its path inside the container. |
   | `AUTH_USERNAME`, `AUTH_PASSWORD`, `SESSION_SECRET` | Web login and a separate session secret of at least 32 characters. You can generate a session secret with `openssl rand -hex 32`. |
   | `UPLOAD_MAX_FILE_SIZE_GB` | Maximum file size in units of 1024³ bytes. |

   Set `TARGET_PATH` explicitly to retain a custom destination. Keep credentials and site-specific settings in your local configuration. For key-based authentication, you can put the private key in `secrets/geobridge_ssh_key` and use this local `docker-compose.override.yml`.

   ```yaml
   services:
     geobridge:
       environment:
         SSH_PRIVATE_KEY: /run/secrets/geobridge_ssh_key
       secrets:
         - geobridge_ssh_key
   secrets:
     geobridge_ssh_key:
       file: ./secrets/geobridge_ssh_key
   ```

   When using the mounted key, leave `SSH_PASSWORD` empty.

4. Build and start GeoBridge. The source commit is recorded in the image for release tracking.

   ```bash
   SOURCE_COMMIT="$(git rev-parse HEAD)" docker compose up -d --build
   docker compose ps
   ```

5. Open [http://localhost:2326](http://localhost:2326), sign in, and upload a small file. Verify that it appears in GeoBridge's file list and in `data_dir/uploads` on the SSH host.

### Use `data_dir/uploads` as the persistent destination

In the local `.env`, set the absolute path on the **SSH host** and leave `TARGET_PATH` unset. With this example, GeoBridge writes to `/srv/geoserver/data_dir/uploads`. In the GeoServer file browser, that location appears as `data_dir/uploads`.

```dotenv
GEOSERVER_DATA_DIR=/srv/geoserver/data_dir
SUDO_ENABLED=false
```

Use the host-side source of the GeoServer data-directory mount when GeoServer runs in a container. Give the SFTP account traversal access to the parent path and write access to `uploads`. Give the GeoServer runtime read access to the files created there. With direct SFTP access, partial and completed uploads stay in the same directory. `TEMP_UPLOAD_PATH` is the fallback directory for deployments that explicitly enable sudo.

After changing the destination of an existing Compose deployment, apply the local settings with `docker compose up -d --force-recreate geobridge`. GeoBridge then lists files from the new directory. Files at the previous destination stay on the SSH host. The [Coolify manifest](.coolify/compose.yaml) also derives `data_dir/uploads` from `GEOSERVER_DATA_DIR` when neither target override is set.

### Network and lifecycle

Compose binds to loopback by default. Use `GEOBRIDGE_BIND_ADDRESS` and `GEOBRIDGE_PORT` if the web listener needs a different address or port. For an HTTPS reverse proxy, route to GeoBridge at the root of its hostname and set `SECURE_COOKIES=true`. Allow enough time to receive each upload chunk. Multipart clients send the whole file in one request, so configure the proxy's body limit and timeout for that flow.

`docker compose down` stops and removes the application resources. Uploaded files persist in the GeoServer data directory.

## Local development

Install Node.js 20.9 or later and Bun or npm. Copy [`.env.example`](.env.example) to `.env`, configure SSH and web authentication, and set `TARGET_PATH` to the absolute `uploads` path on the SSH host. Compose computes this setting automatically when it starts the application.

```bash
bun install
bun run dev
```

The repository also provides `lint`, `build`, and `start` scripts in [`package.json`](package.json). Use `npm install` and `npm run dev` to run locally with npm.

## API Endpoints

- Login: [`POST /api/auth/login`](src/app/api/auth/login/route.ts)
- Logout: [`POST /api/auth/logout`](src/app/api/auth/logout/route.ts)
- Session: [`GET /api/auth/session`](src/app/api/auth/session/route.ts)
- Upload config: [`GET /api/upload`](src/app/api/upload/route.ts)
- Upload file: [`POST /api/upload`](src/app/api/upload/route.ts)
- Chunked upload: `PUT /api/upload` starts a transfer for a signed-in user. Send the returned transfer ID in `Upload-Id` on subsequent requests, and send `Upload-Offset` with each binary `PATCH`. Use `GET` with the ID to check completion or `DELETE` to cancel before the last chunk is accepted.
- Files list: [`GET /api/files`](src/app/api/files/route.ts)
- File delete: [`DELETE /api/files`](src/app/api/files/route.ts)

Chunked transfers use a single running application instance. The server acknowledges a chunk after SFTP confirms its write and close. If the SFTP connection drops, a retry reopens the same staged file and rewrites from the last confirmed byte. If publication fails after all bytes are staged, retrying runs only the publication step. On HTTPS, reopen the app in the same browser and select the original file to resume within 24 hours. The browser verifies the uploaded prefix after a reload. Keep the tab open for automatic retry. An application restart clears active transfer sessions.

## Security Notes

- Use strong values for `AUTH_PASSWORD` and `SESSION_SECRET`.
- Prefer SSH key authentication (`SSH_PRIVATE_KEY`) in production.
- Restrict SSH user permissions to minimum required scope.
- Keep `TARGET_PATH` limited to intended upload directory.

## Open Source

This project is licensed under the terms of the [MIT License](LICENSE).

Please read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes.
If you discover a vulnerability, see [SECURITY.md](SECURITY.md).
