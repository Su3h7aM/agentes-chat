# The build image for the desktop app's Linux AppImage (ADR 0328): Arch with everything the build needs installed and
# pinned, so build-appimage.sh runs in it without root. appimage.sh builds it and runs the build.
ARG BASE_IMAGE=ghcr.io/pkgforge-dev/archlinux:x86_64-v2026.12.16@sha256:479df477bfad80e59d068f0d4eafb69936d121d878adbd42d72060685efa54cc
FROM ${BASE_IMAGE}

# Bun: the version of the root package.json `packageManager` (build-appimage.sh fails if they differ), with the sha256
# of each release zip from the release's SHASUMS256.txt.
ARG BUN_VERSION=1.4.4
ARG BUN_SHA256_X64=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
ARG BUN_SHA256_AARCH64=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e
# pkgforge-dev/Anylinux-AppImages at one commit, never `main`. quick-sharun itself pins sharun, appimagetool and uruntime
# by sha256, so this commit pins those too.
ARG ANYLINUX_COMMIT=26534f93f244cf48fad76a5f0d0137da0be4b8ec
ARG QUICK_SHARUN_SHA256=ba66e4c3b7c31525a5c1aee65db2527f55dd0fc6cb1b99ff86ae0e6329a571c9
ARG GET_DEBLOATED_SHA256=ed6040110f3c5793be0cb577dc60f2922c90a32ba7e108e37cc1aa0e49fed43b
# What get-debloated-pkgs replaces: `--add-common` is GTK3, ICU, libxml2, opus, Qt, GTK4, glycin and Mesa;
# `webkit2gtk-4.1-mini` honours WEBKIT_EXEC_PATH, which an AppImage needs. Its packages carry the headers and .pc
# files, so the app is compiled against the same libraries it ships.
ARG DEBLOAT_ARGS="--add-common --prefer-nano webkit2gtk-4.1-mini"
# GStreamer plugins (`libgst<name>.so`) cut from the image. The app plays voice messages, audio and video through
# WebKitGTK, which needs the playback, demuxer, decoder and sink plugins that stay, and none of these: Vulkan (it drags
# libvulkan and every Vulkan driver in, ~44 MB), capture cards, hardware encoders, speech, ASCII-art sinks, tape and
# broadcast formats, and x265. build-appimage.sh checks they are gone, and that these are still there: the plugins
# playback, demuxing, decoding, audio and video paths, and microphone recording need. H.264, AAC, HEVC and AV1 (a phone's MP4 and a
# browser's recordings) are decoded by gst-plugins-bad: `openh264dec`, `faad`, `libde265dec` and `av1dec`; its
# `gst-plugins-bad-libs` half brings the parsers (`h264parse`, `aacparse`). gst-libav is not installed: Arch's ffmpeg
# links libavfilter, which links libplacebo and libvulkan, and the AppImage carries no Vulkan. VP8/VP9 WebM uses the
# good plugin `vpx`. Microphone capture and MediaRecorder need `audiornnoise` (`gst-plugin-rsaudiofx`), `deinterleave`
# (`interleave`) and `uritranscodebin` (`transcode`); pruning those made WebKit reject getUserMedia with no permission popup.
# MediaRecorder itself encodes through `GstTranscoder` (WebKit's `MediaRecorderPrivateGStreamer`), whose pipeline is
# `uritranscodebin` → `transcodebin` → `encodebin2`: without `encoding` (encodebin/encodebin2, gst-plugins-base) and
# `audiorate` (gst-plugins-base, which encodebin2 builds into every audio stream group) the transcoder fails to start
# and the recorder yields zero bytes while `isTypeSupported` still says yes, so the take uploads empty. Both stay.
ENV GST_PLUGINS_CUT="vulkan nvcodec decklink festival cacasink aasink jack dvb dv mxf x265 rist vmaf analyticsoverlay avtp bs2b chromaprint codec2json curl dc1394 dtsdec faac fdkaac fluidsynthmidi gme gsm ladspa lc3 ldac lv2 microdns modplug mpeg2enc mplex musepack neonhttpsrc openal openaptx openexr openjpeg openmpt qroverlay resindvd rsvg rtmp sbc sndfile soundtouch spandsp srt svtav1 timecode wildmidi zbar zxing 1394 accurip alpha alphacolor audiofx audiofxbad audiolatency audiomixer audiomixmatrix audiotestsrc audiovisualizers basedebug bayer camerabin cdparanoia codecalpha codectimestamper coloreffects compositor coretracers cutter dc1394 debug debugutilsbad deinterlace dtmf dvbsubenc dvbsuboverlay dvdspu effectv equalizer faceoverlay fbdevsink fieldanalysis frei0r gaudieffects gdp geometrictransform goom goom2k1 imagefreeze inter interlace ipcpipeline ivtc jp2kdecimator jpegformat kms lame level monoscope mpegpsdemux mpegpsmux mpegtsdemux mpegtsmux multifile multipart navigationtest netsim oss4 ossaudio pcapparse pnm proxy rawparse removesilence replaygain rfbsrc sdpelem segmentclip shapewipe shm shout2 siren smpte speed subenc subparse switchbin taglib teletext tensordecoders twolame uvcgadget uvch264 videobox videocrop videofilter videofiltersbad videoframe_audiolevel videomixer videosignal videotestsrc vmnc wavenc ximagesrc xingmux y4m"
ENV GST_PLUGINS_REQUIRED="playback coreelements typefindfunctions audioconvert audioresample audiorate volume autodetect isomp4 matroska vpx opus ogg vorbis audioparsers videoparsersbad openh264 faad de265 aom pulseaudio alsa app videoconvertscale webrtc webrtcdsp dtls srtp sctp opusparse interleave transcode rsaudiofx encoding"

# Build: rust and the headers Tauri compiles against (webkit2gtk-4.1 and gtk3 are replaced by the debloated builds
# below), xdotool for libxdo. Run: the stream plugins WebKit plays media with, bwrap and xdg-dbus-proxy (WebKit's
# sandbox). And what quick-sharun and its --test need: xvfb, dbus, file, patchelf, binutils and base-devel.
RUN pacman-key --init \
 && pacman -Syu --noconfirm --needed archlinux-keyring \
 && pacman -S --noconfirm --needed \
      base-devel binutils curl dbus file git jq patchelf perl pkgconf unzip wget xdotool xorg-server-xvfb \
      rust openssl librsvg libayatana-appindicator webkit2gtk-4.1 gtk3 \
      gst-plugins-base gst-plugins-good gst-plugins-bad gst-plugins-bad-libs gst-plugin-rsaudiofx bubblewrap xdg-dbus-proxy

# The metadata-sidecar check reads the small SquashFS image appimagetool puts before the DwarFS payload. Refresh the
# package databases here because the cached layer above can be older than the packages on the current Arch mirrors.
RUN pacman -Syy --noconfirm --needed squashfs-tools

RUN set -eu; \
    case "$(uname -m)" in \
      x86_64) zip=bun-linux-x64.zip; sha=$BUN_SHA256_X64 ;; \
      aarch64) zip=bun-linux-aarch64.zip; sha=$BUN_SHA256_AARCH64 ;; \
      *) echo "Unsupported architecture $(uname -m)" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$zip"; \
    echo "$sha  /tmp/bun.zip" | sha256sum -c -; \
    unzip -q /tmp/bun.zip -d /tmp/bun; \
    install -m 755 /tmp/bun/*/bun /usr/local/bin/bun; \
    rm -rf /tmp/bun /tmp/bun.zip

# Download to /tmp before installing: curl -o writing straight into /usr/local/bin fails on some overlay mounts.
RUN set -eu; \
    raw="https://raw.githubusercontent.com/pkgforge-dev/Anylinux-AppImages/$ANYLINUX_COMMIT/useful-tools"; \
    curl -fsSL -o /tmp/quick-sharun "$raw/quick-sharun.sh"; \
    echo "$QUICK_SHARUN_SHA256  /tmp/quick-sharun" | sha256sum -c -; \
    curl -fsSL -o /tmp/get-debloated-pkgs "$raw/get-debloated-pkgs.sh"; \
    echo "$GET_DEBLOATED_SHA256  /tmp/get-debloated-pkgs" | sha256sum -c -; \
    install -m 755 /tmp/quick-sharun /usr/local/bin/quick-sharun; \
    install -m 755 /tmp/get-debloated-pkgs /usr/local/bin/get-debloated-pkgs; \
    rm -f /tmp/quick-sharun /tmp/get-debloated-pkgs

# The debloated packages come from the latest release of pkgforge-dev/archlinux-pkgs-debloated, which can't be pinned
# (it has a single rolling release): they are fixed for as long as this layer is cached.
RUN get-debloated-pkgs $DEBLOAT_ARGS

# quick-sharun deploys whatever plugin files the system's GStreamer folder has, so the cut is made here.
RUN set -eu; \
    test -d /usr/lib/gstreamer-1.0; \
    for name in $GST_PLUGINS_CUT; do rm -f /usr/lib/gstreamer-1.0/libgst"$name".so*; done; \
    rm -f /usr/lib/gstreamer-1.0/gst-completion-helper /usr/lib/gstreamer-1.0/gst-hotdoc-plugins-scanner \
      /usr/lib/gstreamer-1.0/gst-ptp-helper

# anylinux.so, the library sharun preloads into the app, rebuilt from its own source with one change (ADR 0328, addendum
# of 2026-11-19): it forces glibc's `hosts` lookup to `files dns` and ignores the host's /etc/nsswitch.conf, so names
# resolve differently from how the host resolves them (glibc's own stub applies search domains where systemd-resolved
# doesn't). The source is Anylinux-sharun at the commit of the release quick-sharun downloads (`SHARUN_TAG`, which
# build-appimage.sh checks against quick-sharun), by sha256. Only the `hosts` row of the forced list is removed: every
# other database stays as upstream forces it.
ARG SHARUN_TAG=3.12.0
ARG SHARUN_COMMIT=1f5fc4b194a770e7b609b55fcf3836678825db95
ARG ANYLINUX_C_SHA256=b08f1e8a2acab8769e238d98ec871f6dbe9b72052a8ae18b926590fa2d345062
ENV SHARUN_TAG=$SHARUN_TAG
RUN set -eu; \
    mkdir /tmp/anylinux; cd /tmp/anylinux; \
    curl -fsSL -o anylinux.c "https://raw.githubusercontent.com/pkgforge-dev/Anylinux-sharun/$SHARUN_COMMIT/lib/anylinux.c"; \
    echo "$ANYLINUX_C_SHA256  anylinux.c" | sha256sum -c -; \
    test "$(grep -c '^[[:space:]]*{ "hosts", *"files dns" },$' anylinux.c)" = 1; \
    sed -i '/^[[:space:]]*{ "hosts", *"files dns" },$/d' anylinux.c; \
    ! grep -q '"hosts"' anylinux.c; \
    gcc -shared -fPIC -O2 -Wall -Wextra -s anylinux.c -o /usr/local/lib/anylinux-hosts.so -ldl; \
    cd /; rm -rf /tmp/anylinux

# The build runs as the user who started it, whatever the uid: it needs folders it can write, and the folders the host's
# caches are mounted into (appimage.sh) must already exist as writable parents.
RUN mkdir -m 1777 /build /cache /cache/cargo
