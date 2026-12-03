#!/usr/bin/env bash
# The Linux x64 AppImage, as .github/workflows/desktop.yml builds it (the `server` job and the `linux` job), run on
# Ubuntu 22.04 for its glibc 2.35. /src is a copy of the repository, /out receives the AppImage.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
# AppImage tools (linuxdeploy, appimagetool) are AppImages themselves: they run without FUSE here.
export APPIMAGE_EXTRACT_AND_RUN=1 CI=true

apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl unzip xz-utils file patchelf build-essential \
  pkg-config libssl-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev git >/dev/null

# The Bun the repository pins (package.json: packageManager).
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4" >/dev/null
export PATH="$HOME/.bun/bin:$PATH"
bun --version

curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable >/dev/null
. "$HOME/.cargo/env"
rustc --version

cd /src
bun install --frozen-lockfile

# The server's files: `native-package.ts folders` writes agentes/<version>/, which the job renames to native/.
rm -rf /tmp/native-out apps/desktop/src-tauri/native
bun scripts/native-package.ts folders --out /tmp/native-out
mv /tmp/native-out/agentes/* apps/desktop/src-tauri/native
test -s apps/desktop/src-tauri/native/server/native.js
test -s apps/desktop/src-tauri/native/web/index.html
test -d apps/desktop/src-tauri/native/licenses/npm

# The runner, compiled for the x64 baseline Bun (some x64 CPUs lack AVX2).
mkdir -p apps/desktop/src-tauri/binaries
TRIPLE=x86_64-unknown-linux-gnu
bun build --compile --target=bun-linux-x64-baseline apps/server/runner/main.ts \
  --outfile "apps/desktop/src-tauri/binaries/agentes-runner-$TRIPLE"
chmod +x "apps/desktop/src-tauri/binaries/agentes-runner-$TRIPLE"

# agent-browser, pinned with its SHA-256 in the repository.
read -r AB_VERSION ASSET SHA < <(bun -e '
  import { AGENT_BROWSER_SHA256, AGENT_BROWSER_VERSION, agentBrowserAsset } from "./packages/adapters/src/machine-protocol.ts";
  console.log([AGENT_BROWSER_VERSION, agentBrowserAsset("linux-x64"), AGENT_BROWSER_SHA256["linux-x64"]].join(" "));
')
OUT="apps/desktop/src-tauri/binaries/agent-browser-$TRIPLE"
curl -fsSL --retry 3 -o "$OUT" \
  "https://github.com/vercel-labs/agent-browser/releases/download/v$AB_VERSION/$ASSET"
echo "$SHA  $OUT" | sha256sum -c -
chmod +x "$OUT"

cd apps/desktop
bun scripts/icons.ts
bun run tauri icon app-icon-tile.png

# The release build with the native resources. The updater's signature needs the CI's private key, which is not
# here: its artifacts are left out, so the AppImage itself is built and nothing in it is claimed to be signed.
bun run tauri build \
  --config src-tauri/tauri.native.conf.json \
  --config '{"bundle":{"createUpdaterArtifacts":false,"resources":{"native/server":"server","native/web":"web","native/licenses/npm":"licenses/npm"}}}' \
  --bundles appimage --verbose

APPIMAGE=$(ls src-tauri/target/release/bundle/appimage/*.AppImage | head -1)
cp "$APPIMAGE" /out/agentes-x86_64.AppImage
sha256sum /out/agentes-x86_64.AppImage > /out/agentes-x86_64.AppImage.sha256
ls -l /out
