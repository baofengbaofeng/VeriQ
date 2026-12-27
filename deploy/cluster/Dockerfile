# Context: the unpacked, verified Linux amd64 Server release, never a working tree.
FROM docker.io/library/centos:8@sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc AS centos
COPY deploy/centos/vault.repo /etc/yum.repos.d/VeriQ-Vault.repo
RUN grep -Fx 'CentOS Linux release 8.4.2105' /etc/centos-release && test "$(uname -m)" = x86_64
LABEL org.opencontainers.image.base.name="docker.io/library/centos:8" \
      org.opencontainers.image.base.digest="sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc"

# Build and approve this target separately. The Runtime builder takes its local
# registry digest and adds the signed engines without package or network access.
FROM centos AS executor-base
LABEL org.veriq.image.role="executor-base"
RUN dnf -y --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False install \
        alsa-lib atk at-spi2-atk cups-libs dbus-libs fontconfig gtk3 libdrm libXcomposite \
        libXdamage libXfixes libXrandr libxcb libxkbcommon mesa-libgbm nss pango \
        liberation-sans-fonts google-noto-sans-cjk-ttc-fonts \
    && dnf clean all

# A separate opt-in image for the gVisor skill runner. No server or client data.
FROM centos AS skill
LABEL org.veriq.image.role="skill"
RUN dnf -y --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False install python39 \
    && dnf clean all && ln -s /usr/bin/python3.9 /usr/local/bin/python3
COPY --chmod=0555 engines/node/bin/node /usr/local/bin/node
USER 65534:65534
WORKDIR /tmp
RUN python3 -I -B -c 'import json' && node --input-type=module -e 'import "node:fs"'

FROM centos AS server
LABEL org.veriq.image.role="server"
RUN dnf -y --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False install \
        ca-certificates libstdc++ libaio git-core openssh-clients \
    && dnf clean all
WORKDIR /opt/veriq/current
COPY . .
# Restrictive unpacking umasks must not prevent the runtime UID reading public release files.
RUN chmod -R a+rX . && chmod 0555 bin/veriq-* libexec/veriq-compiler engines/node/bin/node
USER 65534:65534
RUN test -r web/index.html && engines/node/bin/node --version && bin/veriq-server --help >/dev/null \
    && for role in bin/veriq-scheduler bin/veriq-worker libexec/veriq-compiler; do \
        test -x "$role" && /lib64/ld-linux-x86-64.so.2 --list "$role" >/dev/null || exit 1; \
    done
# Direct Compose starts also recheck expiry and RPMs before admitting any role.
ENTRYPOINT ["/bin/sh", "-ec", \
    "/opt/veriq/current/engines/node/bin/node /opt/veriq/current/deploy/centos/images.mjs entrypoint && exec \"$@\"", \
    "--"]
CMD ["/opt/veriq/current/bin/veriq-server"]
