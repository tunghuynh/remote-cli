# syntax=docker/dockerfile:1
#
# Slim RemoteCLI image: the PUBLISHED npm package, no source build.
#
#   docker build -f Dockerfile --build-arg REMOTECLI_VERSION=1.3.3 --build-arg CLAUDE_CODE_VERSION=<x.y.z> -t remotecli:1.3.3 .
#
# Build context = this directory (deploy/slim): it only needs `hostexec` and `PATH-matrix-check.sh`.
# Normally built by build-image.sh, which checks free disk first.
#
# Layout (derived, not guessed): in the official node image npm's global prefix is /usr/local, so
# `npm root -g` = /usr/local/lib/node_modules and the package lives in
# /usr/local/lib/node_modules/@tunghuynh/remotecli. package.json says main = dist-server/server/index.js, which is
# exactly what deploy/vps/Dockerfile runs from /app (`node dist-server/server/index.js`). /app is a symlink to the
# package dir so existing tooling that reads /app/package.json keeps working. The RUN below fails the build when
# the entry file is not where this comment says it is.
#
# No real gh / glab / docker / wrangler here: host CLIs are reached through hostexec shims (see docs/slim-container.md).
# The code is root-owned (installed as root); only ~/.remotecli and the home volume are writable for `node`.

ARG NODE_VERSION=22
FROM node:${NODE_VERSION}-bookworm-slim

# Exact published version, no default: a build without it must fail rather than install "latest".
ARG REMOTECLI_VERSION
RUN test -n "${REMOTECLI_VERSION}" || { echo "pass --build-arg REMOTECLI_VERSION=<x.y.z>" >&2; exit 1; }
# Claude Code is pinned too (exact version, no default): an unpinned install makes two builds of the same RemoteCLI
# version differ. The published @tunghuynh/remotecli has no npm-shrinkwrap.json, so ITS dependency tree is still resolved
# at build time; shipping a shrinkwrap in the package would make builds fully reproducible (follow-up, not done here).
ARG CLAUDE_CODE_VERSION
RUN test -n "${CLAUDE_CODE_VERSION}" || { echo "pass --build-arg CLAUDE_CODE_VERSION=<x.y.z>" >&2; exit 1; }

# git: project/git features; ca-certificates: outbound TLS; ripgrep: session search; curl: used by Claude Code;
# procps: `ps` feeds the agent monitor; openssh-client: git over ssh URLs and the hostexec bridge.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ripgrep curl procps openssh-client \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && rm -rf /var/lib/apt/lists/* /root/.npm

# RemoteCLI from npm. Scripts are skipped first because @vscode/ripgrep's postinstall downloads from GitHub (blocked
# behind some proxies): bin/rg is linked to Debian's ripgrep (as deploy/vps/Dockerfile does), then the install
# scripts run (npm rebuild, plus the package's own postinstall). Native modules are expected to come as prebuilds
# (node-pty linux x64/arm64, sharp) or pure JS (bcryptjs): no compiler in this image.
ENV HUSKY=0
RUN set -eu; \
    npm install -g --ignore-scripts "@tunghuynh/remotecli@${REMOTECLI_VERSION}"; \
    PKG="$(npm root -g)/@tunghuynh/remotecli"; \
    test -f "$PKG/dist-server/server/index.js"; \
    test -f "$PKG/node_modules/@vscode/ripgrep/package.json"; \
    mkdir -p "$PKG/node_modules/@vscode/ripgrep/bin"; \
    ln -sf /usr/bin/rg "$PKG/node_modules/@vscode/ripgrep/bin/rg"; \
    cd "$PKG"; npm rebuild; node scripts/fix-node-pty.js; \
    test "$(node -p "require('$PKG/package.json').version")" = "${REMOTECLI_VERSION}"; \
    ln -s "$PKG" /app; \
    rm -rf /root/.npm /tmp/*

# Bridge: hostexec (single ESM file; an extensionless file is not guaranteed to load as ESM, hence .mjs + wrapper).
COPY hostexec /usr/local/lib/hostexec/hostexec.mjs
COPY PATH-matrix-check.sh /usr/local/bin/path-matrix-check
RUN set -eu; \
    printf '#!/bin/sh\nexec node /usr/local/lib/hostexec/hostexec.mjs "$@"\n' > /usr/local/bin/hostexec; \
    chmod 755 /usr/local/bin/hostexec /usr/local/bin/path-matrix-check; \
    mkdir -p /usr/local/shims; \
    for c in gh glab wrangler docker; do hostexec --install-shim "$c"; done; \
    chown -R root:root /usr/local/shims /usr/local/lib/hostexec; \
    chmod -R go-w /usr/local/shims /usr/local/lib/hostexec; \
    # Real binaries must not exist anywhere but behind the shims (shims dir excluded from the lookup).
    for c in gh glab docker; do \
      if PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin command -v "$c" >/dev/null; then \
        echo "real $c found in the image: refusing" >&2; exit 1; fi; done

# PATH: shims first for the container env (ENV), login shells (/etc/profile.d; Debian's /etc/profile resets PATH)
# and interactive non-login bash (/etc/bash.bashrc). NOT enforcement: the PTY code may put ~/.npm-global/bin
# before it, the real binaries being absent is what holds.
ENV PATH=/usr/local/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN set -eu; \
    line='case ":$PATH:" in ":/usr/local/shims:"*) ;; *) PATH="/usr/local/shims:$PATH"; export PATH ;; esac'; \
    printf '%s\n' "$line" > /etc/profile.d/00-hostexec-shims.sh; \
    printf '\n%s\n' "$line" >> /etc/bash.bashrc

# Data dir (auth.db, remote-master.key when no env key is used, uploads). The home itself (/home/node) is a named
# volume created and seeded by deploy-container.sh (one-shot root chown to 1000:1000); ~/.claude and ~/.claude.json
# are bind mounts from the host. No VOLUME instruction on purpose: it would create anonymous volumes on every recreate.
RUN mkdir -p /home/node/.remotecli && chown -R node:node /home/node

LABEL org.opencontainers.image.version="${REMOTECLI_VERSION}"

WORKDIR /app
USER node
# HOST stays loopback: the container runs with --network host behind nginx, so 0.0.0.0 would publish 3001 on every
# interface (docker/firewalld bypass). deploy-container.sh refuses any other value.
ENV HOME=/home/node \
    HOST=127.0.0.1 \
    SERVER_PORT=3001 \
    REMOTECLI_DISABLE_SELF_UPDATE=1 \
    RX_KEY=/run/rx/rx-key \
    RX_KNOWN_HOSTS=/run/rx/rx-known_hosts

EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.SERVER_PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/usr/local/lib/node_modules/@tunghuynh/remotecli/dist-server/server/index.js"]
