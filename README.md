# GeoBridge Uploader

GeoBridge Uploader is an open-source Next.js application for securely uploading geospatial files to a remote GeoServer data directory over SSH/SFTP.

## Highlights

- Secure web login with server-side session management
- Upload geospatial files directly from browser to remote Linux server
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
3. Server connects to remote host using SSH credentials from [`.env`](.env).
4. [`uploadFileViaSSH()`](src/lib/ssh.ts) streams the file to a temporary name in `TARGET_PATH`. If opening the file there fails and sudo is enabled, it streams to `TEMP_UPLOAD_PATH`. The complete file is then published under its final name.
5. File listing/deletion is handled via [`/api/files`](src/app/api/files/route.ts).
6. Upload constraints are resolved from [`.env`](.env) through [`getUploadConfig()`](src/lib/upload-config.ts:53).

## Requirements

- Node.js 20.9+
- Bun or npm
- SSH access to target Linux server
- Write access to `TARGET_PATH`, or sudo permissions for fallback flow

## Installation

```bash
bun install
```

or

```bash
npm install
```

## Environment Variables

Copy [`.env.example`](.env.example) to [`.env`](.env) and update values.

```env
# SSH Connection
SSH_HOST=your-server-ip
SSH_PORT=22
SSH_USERNAME=your-ssh-username
SSH_PASSWORD=your-ssh-password
SSH_PRIVATE_KEY=

# Remote target path
TARGET_PATH=~/workspace/geoserver-docker/geoserver_data/uploads

# Web authentication
AUTH_USERNAME=admin
AUTH_PASSWORD=your-secure-password

# Session secret (min 32 chars)
SESSION_SECRET=your-super-secret-key-for-session-encryption-min-32-chars

# Optional sudo fallback
SUDO_ENABLED=true
SUDO_PASSWORD=
TEMP_UPLOAD_PATH=/tmp

# Upload constraints
UPLOAD_MAX_FILE_SIZE_GB=200
UPLOAD_REQUEST_TIMEOUT_SECONDS=172800
UPLOAD_ALLOWED_EXTENSIONS=.tif,.tiff,.geotiff,.shp,.shx,.dbf,.prj,.cpg,.qix,.ecw,.jp2,.png,.jpg,.jpeg,.geojson,.json,.gml,.kml,.kmz,.zip
```

`UPLOAD_MAX_FILE_SIZE_GB` is required. The server converts the configured value to bytes using 1 GB = 1024³ bytes. The Docker server uses `UPLOAD_REQUEST_TIMEOUT_SECONDS` to extend the request timeout for long uploads. Configure any reverse proxy with a matching request-body timeout.

## Scripts

From [`package.json`](package.json):

```bash
bun run dev
bun run lint
bun run build
bun run start
```

npm equivalents:

```bash
npm run dev
npm run lint
npm run build
npm run start
```

## Docker (Port 2326)

Run with Docker Compose:

```bash
docker compose up -d --build
```

The application will be available at:

- `http://localhost:2326`

Stop container:

```bash
docker compose down
```

Notes:

- Port mapping is defined in [`docker-compose.yml`](docker-compose.yml): `2326:3000`.
- Production image is defined in [`Dockerfile`](Dockerfile) and uses Bun-based build steps.
- Runtime environment variables are loaded from [`.env`](.env).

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
