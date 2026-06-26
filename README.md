# 1pass-secret-transfer

Tiny one-time secret/file handoff over a Tailscale tailnet.

This is meant for cases where you need to hand off a small secret or a 1Password import helper without making a Slack URL useful to outsiders. The CLI binds to your local Tailscale IPv4 address by default, prints a long random URL, and consumes the URL after one successful transfer.

## Requirements

- Node.js 20+
- Tailscale installed, logged in, and reachable from the intended recipient
- The `tailscale` command on `PATH` for default tailnet binding

No runtime npm dependencies.

## Install / run

From the public GitHub repo without installing globally:

```bash
npx github:ralphkrauss/1pass-secret-transfer --help
```

PowerShell:

```powershell
npx github:ralphkrauss/1pass-secret-transfer --help
```

Or clone locally:

```bash
git clone https://github.com/ralphkrauss/1pass-secret-transfer.git
cd 1pass-secret-transfer
npm test
node ./bin/1pass-secret-transfer.js --help
```

PowerShell:

```powershell
git clone https://github.com/ralphkrauss/1pass-secret-transfer.git
cd 1pass-secret-transfer
npm test
node .\bin\1pass-secret-transfer.js --help
```

## Send a file once

macOS/Linux bash:

```bash
npx github:ralphkrauss/1pass-secret-transfer send ./1password-import.zip
```

Windows PowerShell:

```powershell
npx github:ralphkrauss/1pass-secret-transfer send .\1password-import.zip
```

The command prints a URL like:

```text
URL: http://100.x.y.z:49152/s/<long-random-token>/1password-import.zip
```

Send the URL to the recipient. They must be on the same tailnet and able to reach your Tailscale IP. The first successful download consumes the URL and the process exits shortly after.

For local testing only:

```bash
node ./bin/1pass-secret-transfer.js send ./secret.txt --host 127.0.0.1
```

## Receive a secret once

Run this on the machine that should receive the secret. It hosts a tiny form and writes the submitted text to a new local file.

macOS/Linux bash:

```bash
npx github:ralphkrauss/1pass-secret-transfer receive --out ./received-secret.txt
```

Windows PowerShell:

```powershell
npx github:ralphkrauss/1pass-secret-transfer receive --out .\received-secret.txt
```

The output file must not already exist. On POSIX systems the tool creates it with `0600` permissions where possible.

## Optional PIN / challenge

If someone inside the same tailnet sees the URL first, they can race the intended recipient. Add a small out-of-band challenge when that matters:

```bash
npx github:ralphkrauss/1pass-secret-transfer send ./1password-import.zip --pin "six words or digits"
```

PowerShell:

```powershell
npx github:ralphkrauss/1pass-secret-transfer send .\1password-import.zip --pin "six words or digits"
```

Share the PIN through a different channel than the URL. Do **not** put the PIN in Slack next to the URL. The PIN is a race-reduction challenge, not a replacement for Tailscale access control.

## Threat model

- The URL uses a Tailscale private IP by default (`tailscale ip -4`). Outsiders who only see a Slack message should not be able to reach it.
- The tool refuses wildcard binds such as `0.0.0.0`; use `--host 127.0.0.1` only for local tests.
- Transfers are plain HTTP on the tailnet. Tailscale encrypts tailnet traffic between nodes; this tool does not add TLS.
- The long random URL token is single-use. After one successful send/download or receive/submit, later requests fail or return `410 Gone`.
- Anyone already on the same tailnet who sees the URL can try to use it before the intended recipient. Use `--pin` for an extra challenge and share that challenge out of band.
- Do not paste actual secrets into Slack. Send only the generated URL, and optionally a separately shared challenge.
- The CLI does not log request bodies. It avoids temp files; `receive` writes only to the `--out` path you choose.

## CLI

```text
1pass-secret-transfer send <file> [--host <ip>] [--port <port>] [--pin <pin>]
1pass-secret-transfer receive --out <file> [--host <ip>] [--port <port>] [--pin <pin>] [--max-bytes <bytes>]
```

Defaults:

- `--host`: first IPv4 from `tailscale ip -4`
- `--port`: `0`, which asks the OS for a free port
- `--once`: always on
- `--max-bytes`: 1 MiB for received form submissions

## Development

```bash
npm test
```

The smoke tests bind to `127.0.0.1`, transfer once, and verify that a second request fails or returns `410 Gone`.
