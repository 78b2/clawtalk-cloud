# syntax=docker/dockerfile:1
# AZID TALK - rtpengine (Sipwise), built from source, userspace only (spec 19 D8, ADR-0001).
# No kernel module (table=-1) and no transcoding (with_transcoding=no): FreeSWITCH transcodes.

ARG DEBIAN_IMAGE=debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2

# ---------------------------------------------------------------------------
# Stage 1: build daemon/ and utils/rtpengine-ctl
# ---------------------------------------------------------------------------
FROM ${DEBIAN_IMAGE} AS build

ARG RTPENGINE_VERSION=mr13.5.1.32
# Commit the tag points at; checked after clone so a moved tag fails the build.
ARG RTPENGINE_COMMIT=4e857e1214dd521537eb2c3c297690fb7833e6ff

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch "${RTPENGINE_VERSION}" https://github.com/sipwise/rtpengine.git /src \
 && test "$(git -C /src rev-parse HEAD)" = "${RTPENGINE_COMMIT}"

WORKDIR /src

# Build deps come straight from the source's debian/control (adds build-essential too).
RUN apt-get update \
 && apt-get build-dep -y --no-install-recommends ./ \
 && rm -rf /var/lib/apt/lists/*

# Only the daemon binary target: no man pages (pandoc), no kernel module, no recording daemon.
RUN make -C daemon -j"$(nproc)" with_transcoding=no RTPENGINE_VERSION="${RTPENGINE_VERSION}" rtpengine \
 && ./daemon/rtpengine --version

# Work out the runtime shared-library packages from the binary itself.
RUN mkdir -p /out \
 && for lib in $(ldd daemon/rtpengine | awk '/=> \// {print $3}'); do \
      dpkg -S "$lib" 2>/dev/null \
        || dpkg -S "$(realpath "$lib")" 2>/dev/null \
        || dpkg -S "/usr$lib" 2>/dev/null \
        || { echo "no package owns $lib" >&2; exit 1; }; \
    done | cut -d: -f1 | sort -u > /out/runtime-packages \
 && cat /out/runtime-packages \
 && install -m 0755 daemon/rtpengine /out/rtpengine \
 && install -m 0755 utils/rtpengine-ctl /out/rtpengine-ctl

# ---------------------------------------------------------------------------
# Stage 2: slim runtime
# ---------------------------------------------------------------------------
FROM ${DEBIAN_IMAGE} AS runtime

ARG RTPENGINE_VERSION=mr13.5.1.32
LABEL org.opencontainers.image.title="azidtalk/rtpengine" \
      org.opencontainers.image.version="${RTPENGINE_VERSION}" \
      org.opencontainers.image.source="https://github.com/sipwise/rtpengine"

ENV DEBIAN_FRONTEND=noninteractive

COPY --from=build /out/runtime-packages /tmp/runtime-packages

# rtpengine-ctl is Perl: needs IO::Socket::IP (core) and Config::Tiny.
RUN apt-get update \
 && apt-get install -y --no-install-recommends $(cat /tmp/runtime-packages) perl libconfig-tiny-perl \
 && rm -rf /var/lib/apt/lists/* /tmp/runtime-packages \
 && groupadd --system --gid 498 rtpengine \
 && useradd --system --uid 498 --gid rtpengine --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin rtpengine

COPY --from=build /out/rtpengine /usr/bin/rtpengine
COPY --from=build /out/rtpengine-ctl /usr/bin/rtpengine-ctl
COPY rtpengine.conf /etc/rtpengine/rtpengine.conf

# Userspace only, every port is > 1024: no root and no extra capabilities needed.
USER rtpengine

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD ["rtpengine-ctl", "-ip", "127.0.0.1", "-port", "9900", "list", "totals"]

ENTRYPOINT ["/usr/bin/rtpengine", "--config-file=/etc/rtpengine/rtpengine.conf", "--foreground"]
CMD []
