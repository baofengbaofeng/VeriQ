# Context is the verified Linux Runtime release directory, with no host
# credentials. Supply an approved amd64 OS digest with Chromium dependencies,
# fonts, and an empty image environment. No package install or network at build.
ARG BASE
FROM ${BASE}
COPY --chown=0:0 engines/ /opt/veriq/engines/
COPY --chown=0:0 --chmod=0444 deploy/linux/isolation/guest.mjs /opt/veriq/guest.mjs
USER 65532:65532
WORKDIR /work
ENTRYPOINT ["/opt/veriq/engines/node/bin/node"]
CMD ["/opt/veriq/guest.mjs"]
