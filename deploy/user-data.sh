#!/bin/bash
# EC2 first-boot setup for elon-musk-bot (Amazon Linux 2023 arm64).
set -euxo pipefail
exec > >(tee /var/log/emb-user-data.log) 2>&1

dnf install -y sqlite tar gzip xz libatomic

if ! /usr/local/bin/node -v >/dev/null 2>&1; then
  cd /tmp
  VER=$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v26\.[0-9]*\.[0-9]*"' | head -1 | cut -d'"' -f4)
  TARBALL="node-${VER}-linux-arm64.tar.xz"
  curl -fsSLO "https://nodejs.org/dist/${VER}/${TARBALL}"
  curl -fsSLO "https://nodejs.org/dist/${VER}/SHASUMS256.txt"
  grep " ${TARBALL}\$" SHASUMS256.txt | sha256sum -c -
  tar -xJf "${TARBALL}" -C /usr/local --strip-components=1 --no-same-owner
  rm -f "${TARBALL}" SHASUMS256.txt /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md
fi

id bot >/dev/null 2>&1 || useradd --system --home-dir /opt/elon-musk-bot --shell /sbin/nologin bot
mkdir -p /opt/elon-musk-bot/releases /opt/elon-musk-bot/data
chown -R bot:bot /opt/elon-musk-bot
chmod 700 /opt/elon-musk-bot/data
echo "user-data done"
