# syntax=docker/dockerfile:1
#
# RemoteCLI from the published npm package, for running it in Docker.
# This folder (Dockerfile + docker-compose.yml) is the whole build context: no source tree is needed.
#
#   docker compose up -d --build                                   # build and start
#   REMOTECLI_VERSION=1.3.5 docker compose build && docker compose up -d   # pin / update a version
#
# Build arguments (all optional):
#   REMOTECLI_VERSION     the @tunghuynh/remotecli version to install ("latest" follows npm; pin an exact version
#                         for reproducible builds)
#   CLAUDE_CODE_VERSION   the @anthropic-ai/claude-code version ("latest" or an exact version)
#   DOCKER_CLI_VERSION    e.g. 27.3.1: installs the docker CLI. Only useful with the docker.sock mount that
#                         docker-compose.yml leaves commented out. Empty = no docker CLI in the image.
#   COMPOSE_VERSION       e.g. 2.29.7: installs the `docker compose` plugin (same condition). Empty = not installed.
#   NODE_VERSION          Node major (default 22)

ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim

ARG REMOTECLI_VERSION=latest
ARG CLAUDE_CODE_VERSION=latest
ARG DOCKER_CLI_VERSION=
ARG COMPOSE_VERSION=

# git: project and git features; ca-certificates: outbound TLS; ripgrep: session search (the package also bundles
# its own); curl: used by Claude Code and by the optional downloads below; procps: `ps` feeds the agent monitor;
# openssh-client: git over ssh.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ripgrep curl procps openssh-client \
 && rm -rf /var/lib/apt/lists/*

# The app is installed from npm exactly as on a normal machine. node-pty and sharp come as prebuilds for linux
# x64/arm64 and bcryptjs is pure JS, so no compiler is needed. Behind a TLS-inspecting proxy the @vscode/ripgrep
# download can fail: the server then falls back to the `rg` installed above, but set npm's `cafile` if npm itself fails.
RUN npm install -g "@tunghuynh/remotecli@${REMOTECLI_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && node -e "require('/usr/local/lib/node_modules/@tunghuynh/remotecli/package.json')" \
 && test -f /usr/local/lib/node_modules/@tunghuynh/remotecli/dist-server/server/index.js

# Optional docker CLI and compose plugin (static binaries from Docker and GitHub releases).
RUN if [ -n "${DOCKER_CLI_VERSION}" ]; then \
      arch="$(uname -m)"; \
      curl -fsSL "https://download.docker.com/linux/static/stable/${arch}/docker-${DOCKER_CLI_VERSION}.tgz" \
        | tar -xz --strip-components=1 -C /usr/local/bin docker/docker; \
    fi; \
    if [ -n "${COMPOSE_VERSION}" ]; then \
      arch="$(uname -m)"; \
      mkdir -p /usr/local/lib/docker/cli-plugins; \
      curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
        "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-${arch}"; \
      chmod +x /usr/local/lib/docker/cli-plugins/docker-compose; \
    fi

# The data directory (auth.db, master key, uploads), owned by the unprivileged user so a fresh named volume
# inherits it.
RUN mkdir -p /home/node/.remotecli && chown -R node:node /home/node/.remotecli

USER node
ENV HOME=/home/node \
    HOST=0.0.0.0 \
    SERVER_PORT=3001 \
    REMOTECLI_DISABLE_SELF_UPDATE=1
# HOST=0.0.0.0 is needed INSIDE the container so the published port reaches it; the outside is limited by the
# "ports" mapping in docker-compose.yml (127.0.0.1 only).
# REMOTECLI_DISABLE_SELF_UPDATE=1: the in-app update would install into the container layer and be lost on
# recreate. Update by rebuilding the image (see docker-compose.yml).

EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.SERVER_PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# package.json: main = dist-server/server/index.js
CMD ["node", "/usr/local/lib/node_modules/@tunghuynh/remotecli/dist-server/server/index.js"]
