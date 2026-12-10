# GeoBridge AI agent installation guide

Use this runbook to install GeoBridge from scratch on the authorized Linux host with this repository's Docker Compose configuration. Run the commands in order and verify the resulting service. GeoBridge uses SSH/SFTP to upload and list files. It needs an existing GeoServer data directory or another SSH destination authorized by the operator.

## 1. Identify the host and installation inputs

| Input | Instructions |
| --- | --- |
| GeoBridge host | Verify the session on the Linux host provided by the operator with `hostname` and `id`. Verify the host key through a trusted channel before the first SSH connection. |
| Source revision | Use the Git ref specified by the operator or the latest commit on `main`. |
| SSH destination | Identify the SSH address, port, and limited-privilege account. The account must support SFTP and remote command execution. Verify that the container can reach the SSH server. |
| Data directory | Obtain the absolute path to the GeoServer data directory as seen by the SSH host. The default destination is its `uploads` subdirectory. |
| Web access | The default listener is localhost on port `2326`. If network access is requested, verify the HTTPS hostname, TLS configuration, and access scope. |

With separate hosts, the browser sends data to GeoBridge, which streams it to the destination over SFTP. To keep upload traffic on one server, run GeoBridge and its HTTPS entry point on the GeoServer host. The GeoBridge container still needs access to the SSH endpoint.

If the target or authorization is unclear, request only the missing information. If an existing GeoBridge deployment or occupied port is detected, choose a fresh directory and available port. Confirm with the operator before replacing an existing deployment. Limit file, DNS, and container changes to this installation.

## 2. Prepare Docker and the SSH destination

1. Check the host with `cat /etc/os-release`, `df -h`, `docker info`, and `docker compose version`. If Docker Engine or Compose is missing, follow the official package installation steps for the host distribution. [Docker Engine](https://docs.docker.com/engine/install/) and [Docker Compose](https://docs.docker.com/compose/install/)
2. Connect to the SFTP host using a trusted SSH key. If GeoServer runs in a container, use `docker inspect <geoserver-container>` on that host to find the mount source for the data directory. For example, if the mount source is `/srv/geoserver/data_dir`, the destination is `/srv/geoserver/data_dir/uploads`. Confirm the data directory and any backing disk are mounted. Check available space with `df -h` before large uploads.
3. If authorized, create a dedicated SSH account and ED25519 key pair for this installation. Confirm access with the operator before reusing an existing account. Save the private key on the GeoBridge host as `secrets/geobridge_ssh_key` inside the checkout with mode `0600`. Git ignores this path. Add only the public key to the SSH server and preserve existing `authorized_keys` entries. The account needs SFTP and permission to run `mkdir`, `stat`, `df`, `ls`, `chmod`, and the file commands used to publish an upload.
4. Create the `uploads` subdirectory on the SSH host if needed. Give the account traversal access to the parent directories and write and list access to the upload directory. Verify the GeoServer runtime account can read new files. Apply ACLs only to the required paths. Preserve existing files and ownership. On SELinux hosts, keep the existing GeoServer mount labels.

## 3. Configure and start GeoBridge

```bash
git clone https://github.com/barisariburnu/geobridge.git
cd geobridge
git rev-parse HEAD
umask 077
if [ ! -e .env ]; then cp .env.example .env; fi
chmod 600 .env
```

For a new installation, set the following values in `.env`. Keep passwords and keys in a secret store or protected local files. Keep credential values out of command arguments, terminal output, and Git. Treat `.env` as a settings file.

- Set `GEOSERVER_DATA_DIR` to the absolute data-directory path on the SSH host. Compose appends `/uploads`. Leave `TARGET_PATH` unset to use this destination. Set `SUDO_ENABLED=false` and grant the SSH account direct write access.
- Set `SSH_HOST`, `SSH_PORT`, and `SSH_USERNAME` to the verified connection details. On a shared Linux host, use `SSH_HOST=host.docker.internal` with the `extra_hosts` mapping below, or select a host address the container can reach.
- Set `AUTH_USERNAME` to the web login name. Generate separate values for `AUTH_PASSWORD` and `SESSION_SECRET` with `openssl rand -hex 32` and write them directly to the local file. Use `SECURE_COOKIES=false` for local HTTP testing and `SECURE_COOKIES=true` for HTTPS.
- Set `UPLOAD_MAX_FILE_SIZE_GB` and `UPLOAD_ALLOWED_EXTENSIONS` as needed. The proxy's request body limit must accommodate a browser chunk of up to 8 MiB or the full file for a multipart client.
- The defaults are `GEOBRIDGE_BIND_ADDRESS=127.0.0.1` and `GEOBRIDGE_PORT=2326`. Check availability with `ss -ltn`.

For SSH key authentication, leave `SSH_PASSWORD` empty and create the local `docker-compose.override.yml` below. Include `extra_hosts` only when connecting to the SSH service on the same Linux host. When password authentication is authorized, use `SSH_PASSWORD` in place of the key mount.

```yaml
services:
  geobridge:
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      SSH_PRIVATE_KEY: /run/secrets/geobridge_ssh_key
    secrets:
      - geobridge_ssh_key
secrets:
  geobridge_ssh_key:
    file: ./secrets/geobridge_ssh_key
```

```bash
docker compose config --quiet
SOURCE_COMMIT="$(git rev-parse HEAD)" docker compose up -d --build --wait --wait-timeout 180
docker compose ps
```

The Dockerfile uses the full Git commit to label the image. Supply `SOURCE_COMMIT` on rebuilds. If startup fails, inspect `docker compose logs --tail 100 geobridge`. With Docker enabled at boot, the configured restart policy can bring the application back after the host restarts.

### Enable HTTPS when requested

Configure an authorized Nginx or equivalent reverse proxy to route the root of a dedicated hostname to GeoBridge. The Compose image serves the application at the root URL. If Nginx and GeoBridge share a host, use `127.0.0.1:<GEOBRIDGE_PORT>` as the upstream. If the proxy runs in a container, attach it only to the required network and use an upstream it can reach. Forward `Host` and `X-Forwarded-Proto`, disable request body buffering, and size `client_max_body_size` and timeouts for at least one browser chunk. Multipart clients also need room for the whole file in one request. Verify HTTPS with a trusted certificate chain. Apply only authorized DNS and firewall changes.

## 4. Verify uploads end to end

1. Check the service with `docker compose ps` and `docker compose port geobridge 3000`. Confirm `GET /api` and `GET /api/upload` succeed at the configured URL. If HTTPS was requested, use the HTTPS URL and keep TLS verification enabled.
2. From the installation directory, run the test below. Set `GEOBRIDGE_TEST_URL` to the local or HTTPS address. The test uploads a randomly named synthetic GeoJSON. If GeoJSON is disabled, use an allowed synthetic file with the same API flow.

   ```bash
   python3 - <<'PY'
   import hashlib
   import http.cookiejar
   import json
   import os
   from pathlib import Path
   import secrets
   import time
   import urllib.request

   settings = {}
   for line in Path(".env").read_text().splitlines():
       if line and not line.lstrip().startswith("#") and "=" in line:
           key, value = line.split("=", 1)
           settings[key] = value.strip().strip("'\"")
   base = os.environ.get("GEOBRIDGE_TEST_URL", "http://127.0.0.1:2326").rstrip("/")
   client = urllib.request.build_opener(
       urllib.request.ProxyHandler({}),
       urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
   )

   def request(path, method="GET", body=None, headers=None):
       headers = dict(headers or {})
       if isinstance(body, dict):
           body = json.dumps(body).encode()
           headers["Content-Type"] = "application/json"
       req = urllib.request.Request(base + path, data=body, headers=headers, method=method)
       with client.open(req, timeout=45) as response:
           return response.status, json.load(response)

   payload = b'{"type":"FeatureCollection","features":[]}\n'
   name = f"geobridge-install-check-{secrets.token_hex(12)}.geojson"
   assert request("/api/auth/login", "POST", {
       "username": settings["AUTH_USERNAME"],
       "password": settings["AUTH_PASSWORD"],
   })[1]["success"]
   status, outcome = request("/api/upload", "PUT", {
       "fileName": name, "size": len(payload), "requestId": secrets.token_hex(16),
   })
   assert status == 201 and outcome["success"]
   upload = {"Upload-Id": outcome["id"]}
   offset = 0
   for part in (payload[:16], payload[16:]):
       status, outcome = request("/api/upload", "PATCH", part, {
           **upload, "Upload-Offset": str(offset), "Content-Type": "application/octet-stream",
       })
       offset += len(part)
       assert status == 200 and outcome["offset"] == offset
   for _ in range(30):
       _, outcome = request("/api/upload", headers=upload)
       if outcome["state"] == "complete":
           break
       assert outcome["state"] != "paused", outcome.get("issue")
       time.sleep(1)
   else:
       raise SystemExit("The test upload did not complete.")
   status, outcome = request("/api/files")
   assert status == 200 and outcome["success"]
   assert any(entry["name"] == name and entry["size"] == len(payload) for entry in outcome["files"])
   print(name, hashlib.sha256(payload).hexdigest())
   PY
   ```

3. Run `sha256sum` on the SSH host for the file printed by the test and compare the result with the expected checksum. If GeoServer is running, verify that its runtime account can read the new file. Remove only the test file after confirming its name and checksum.
4. Report the installation directory, source commit, verified web URL, SSH destination, upload results, and any remaining blockers. Keep credentials out of the report.
