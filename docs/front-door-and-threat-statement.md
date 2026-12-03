# Front door and threat statement (host broker + slim container)

Applies to the deployment where RemoteCLI runs in the slim container and reaches the host through the ssh forced-command broker (`deploy/broker/`, `deploy/slim/`).

## What is true, stated plainly

- **Anyone who can log in to RemoteCLI, or take over its agent, is root on the host.** The agent has full control of docker through the broker, which is root-equivalent, and the container holds the ssh key that reaches the broker.
- The broker's grammar, policy, audit log and the shim layer reduce the chance and the blast radius of a mistake or a prompt injection. They are **not a sandbox**.
- The public login page is the **only barrier** against strangers. The front door was deliberately left unchanged (public through nginx, app login only: no VPN, mTLS, Cloudflare Access or IP allowlist).
- The agent and the server share the uid `node` inside the container: the agent can read the app's own secrets (master key, `auth.db`), the mounted ssh key and the shared Claude config (`~/.claude`, `~/.claude.json`, including `.credentials.json`). Several server code paths pass the full process environment to child processes (see the list in the review notes); only the interactive PTY filters the app secrets out.

## Recommended hardening (not required by the plan)

These are recommendations the operator may adopt; none is enforced by the plan.

1. Enable TOTP for every account that can use the agent (opt-in in the server today) and confirm the deployment is **not** in platform mode (MFA is bypassed there).
2. Rate-limit and fail2ban the login routes in nginx.
3. Keep the session-lock / recent-MFA behaviour for sensitive actions enabled.
4. Prefer a long random password manager password; rotate it if it ever appears in a log.

## What was verified (2026-12-03, from inside the live container)

- The live container runs `HOST=127.0.0.1` with `TRUST_PROXY=2` and listens only on `127.0.0.1:3001`. The image default (`HOST=0.0.0.0`, `deploy/vps/Dockerfile`, `server/index.ts`) is overridden by the container environment. The new image bakes `HOST=127.0.0.1` and the deploy script refuses an environment with another value, so a recreate cannot reopen the port.
- The Remote tab cannot sit behind Cloudflare Access (sandboxed tab origin `null` sends no Access cookie): `deploy/vps/remote-vps-deploy-guide.md`, `relay/README.md`.

## Checklist to run on the host (cannot be done from inside the container)

- [ ] From an external machine: `curl -m 5 http://<public-ip>:3001` fails (no listener on the public address).
- [ ] On the host: `ss -ltn | grep 3001` shows `127.0.0.1:3001` only.
- [ ] Record whether TOTP is enabled for the live user and whether the deployment is in platform mode.
- [ ] Break-glass access works: `ssh -L 3001:127.0.0.1:3001 <host>` then open `http://127.0.0.1:3001`.
- [ ] After any recreate, repeat the first two checks.

## Remote tab paths (for any future bypass list)

`/api/remote`, `/api/remote/ping`, `/api/remote/echo`, `/api/remote/host/status`, `/api/remote/peers`, `/api/remote/peers/join`, `/api/remote/relay-config`, `/api/remote/sensitive`, and the relay prefix `/r/...` (from `server/modules/remote`).
