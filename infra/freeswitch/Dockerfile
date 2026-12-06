# azidtalk/freeswitch:1.11.4 - FreeSWITCH built from source (spec 19 D3, §3).
# No SignalWire apt repo (it needs a token): libks, sofia-sip, spandsp and FreeSWITCH
# are built from their GitHub tags. Only the modules in ./modules.conf are compiled.

# ---------------------------------------------------------------------------
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS build

ARG FREESWITCH_VERSION=v1.11.4
ARG SOFIA_SIP_VERSION=v1.13.19
ARG SPANDSP_VERSION=v3.1.1
ARG LIBKS_VERSION=v2.1.0
# Commits the tags point at (`git ls-remote`, annotated tags dereferenced with ^{}); checked after
# each clone so a moved tag fails the build. Bump tag and commit together.
ARG FREESWITCH_COMMIT=795228ad43ecc8ebd679d15fc189e66de94c252a
ARG SOFIA_SIP_COMMIT=6dce59d35535e6dd3945c7b0f76dbf1ba884202d
ARG SPANDSP_COMMIT=8f1e1646bdec99eac5fd2cd92c35563f736b9b89
ARG LIBKS_COMMIT=e0d99b6cce169718903753fb183a9e3bff6700b6

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates git build-essential autoconf automake libtool libtool-bin pkg-config cmake \
      libssl-dev zlib1g-dev uuid-dev libsqlite3-dev libcurl4-openssl-dev libpcre2-dev \
      libspeex-dev libspeexdsp-dev libedit-dev libldns-dev libopus-dev libsndfile1-dev \
      libtiff-dev libjpeg-dev libminiupnpc-dev libnatpmp-dev \
 && rm -rf /var/lib/apt/lists/*

# Everything is installed twice: into / (so the next configure finds it) and into /staging
# (which is all the runtime stage copies).
WORKDIR /src

RUN git clone --depth 1 --branch "${LIBKS_VERSION}" https://github.com/signalwire/libks.git libks \
 && test "$(git -C libks rev-parse HEAD)" = "${LIBKS_COMMIT}" \
 && cd libks \
 && cmake . -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local -DWITH_PACKAGING=OFF \
 && make -j"$(nproc)" \
 && make install && make install DESTDIR=/staging

RUN git clone --depth 1 --branch "${SOFIA_SIP_VERSION}" https://github.com/freeswitch/sofia-sip.git sofia-sip \
 && test "$(git -C sofia-sip rev-parse HEAD)" = "${SOFIA_SIP_COMMIT}" \
 && cd sofia-sip \
 && ./bootstrap.sh \
 && ./configure --prefix=/usr/local --disable-static \
 && make -j"$(nproc)" \
 && make install && make install DESTDIR=/staging

RUN git clone --depth 1 --branch "${SPANDSP_VERSION}" https://github.com/freeswitch/spandsp.git spandsp \
 && test "$(git -C spandsp rev-parse HEAD)" = "${SPANDSP_COMMIT}" \
 && cd spandsp \
 && ./bootstrap.sh \
 && ./configure --prefix=/usr/local --disable-static \
 && make -j"$(nproc)" \
 && make install && make install DESTDIR=/staging

RUN ldconfig \
 && git clone --depth 1 --branch "${FREESWITCH_VERSION}" https://github.com/signalwire/freeswitch.git freeswitch \
 && test "$(git -C freeswitch rev-parse HEAD)" = "${FREESWITCH_COMMIT}"

COPY modules.conf /src/freeswitch/modules.conf

RUN cd freeswitch \
 && ./bootstrap.sh -j \
 && cp /src/freeswitch/modules.conf /tmp/modules.conf.ours \
 && ./configure --enable-fhs --prefix=/usr --sysconfdir=/etc --localstatedir=/var \
      --disable-libvpx --disable-libyuv --disable-debug \
 && cmp modules.conf /tmp/modules.conf.ours \
 && make -j"$(nproc)" \
 && make install DESTDIR=/staging \
 && rm -rf /staging/etc/freeswitch /staging/usr/share/freeswitch/sounds /staging/usr/local/share/doc \
      /staging/var/run /staging/run \
 && find /staging -name '*.la' -delete \
 && find /staging -name '*.a' -delete \
 && rm -rf /staging/usr/local/include /staging/usr/include

# Strip ELF files only (scripts would make strip fail, which is harmless).
RUN find /staging -type f \( -name '*.so*' -o -perm -u+x \) -exec sh -c 'strip --strip-unneeded "$1" 2>/dev/null || true' _ {} \;

# ---------------------------------------------------------------------------
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS runtime

ENV DEBIAN_FRONTEND=noninteractive
# bash + coreutils (timeout) are required by the stack smoke test's isolation probe.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates \
      libssl3t64 zlib1g libuuid1 libsqlite3-0 libcurl4t64 libpcre2-8-0 \
      libspeex1 libspeexdsp1 libedit2 libldns3t64 libopus0 libsndfile1 libtiff6 libjpeg62-turbo \
      libminiupnpc18 libnatpmp1t64 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 499 freeswitch \
 && useradd --system --uid 499 --gid 499 --home-dir /var/lib/freeswitch --no-create-home \
      --shell /usr/sbin/nologin freeswitch

COPY --from=build /staging/ /

# Fail the build if any binary or module has an unresolved shared library.
RUN ldconfig \
 && ! ( ldd /usr/bin/freeswitch /usr/bin/fs_cli /usr/lib/freeswitch/mod/*.so | grep 'not found' )

# Our own config only (never vanilla). Compose mounts ./conf over /etc/freeswitch read-only,
# so every runtime-writable path lives outside /etc/freeswitch (see CMD).
COPY conf/ /etc/freeswitch/
COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN mkdir -p /var/lib/freeswitch/db /var/lib/freeswitch/certs /var/lib/freeswitch/storage \
      /var/lib/freeswitch/recordings /var/log/freeswitch /var/run/freeswitch /var/cache/freeswitch \
      /usr/share/freeswitch/sounds/music \
 && chown -R freeswitch:freeswitch /var/lib/freeswitch /var/log/freeswitch /var/run/freeswitch /var/cache/freeswitch \
 && chmod -R a-w /etc/freeswitch

USER freeswitch:freeswitch
WORKDIR /var/lib/freeswitch

# 5060 SIP (internal profile), 8021 ESL, 16384-16484 RTP (internal only).
EXPOSE 5060/udp 5060/tcp 8021/tcp 16384-16484/udp

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
# -nf: no fork (foreground). -c: keep the console logger on stdout so `docker compose logs` shows
# FS logs (with -nc mod_console prints nothing); stdin is /dev/null, and FS idles on EOF.
# The entrypoint adds `-log <0700 tmpfs dir>` and line-buffers stdout (spec 20 D11, §15).
CMD ["freeswitch", "-nonat", "-nf", "-c", "-certs", "/var/lib/freeswitch/certs"]
