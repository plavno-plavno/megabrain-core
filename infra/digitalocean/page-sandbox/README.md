# Meridian page sandbox on DigitalOcean

This deployment runs one network-isolated gVisor container at a time. The Core
worker uses a Unix socket to request a session from a systemd broker. Only the
broker needs access to the Docker daemon.

## Build the overlay

The host already has the base image `megabrain/page-sandbox:0.1.0`. From the
repository root, build the JavaScript and layer the two updated modules onto
that image.

```sh
pnpm build
docker build --network none --pull=false \
  -f infra/digitalocean/page-sandbox/Dockerfile \
  -t megabrain/page-sandbox:page-fix-20261230-2 packages/page-sandbox/dist
```

The image sets `SANDBOX_MIN_HANG_MS=10000` for the one-CPU deployment. This
controls the renderer watchdog. The worker separately sends Temporal heartbeats
every ten seconds during long tools.

## Host layout

- Install the root-owned `page/` tree at `/opt/meridian/page/`. Keep the scripts
  and their parent directories writable only by root. The deployed
  `meridian` group has GID 987. Check that value in `broker.py` before using
  this configuration on another host.
- Install the two units in `/etc/systemd/system/`, reload systemd and enable
  `meridian-pages.socket`. Docker uses the configured `runsc-sandbox` runtime.
- Set Core sandbox mode to `container`, concurrency to 1 and the launch script to
  `/opt/meridian/page/start.sh`. Prepend `/opt/meridian/page/bin` to the Core
  service PATH only. Its docker wrapper accepts only a page container removal
  request with a validated session ID.
- The broker reuses an existing container only for the same session. The
  30-minute fallback timer targets the exact container ID. Normal release
  removes the container and session output. Core resolves container paths under
  `/workspace/out` against the session volume at `/srv/page-sandbox/out/<id>`.

Before restarting Core, check for active page workflows and containers. To
verify a deployment, build a test page, reconnect the worker to its session,
check all four viewports and verify the saved HTML digest.
