# Context is the verified Linux Runtime release directory, with no host
# credentials. Use the approved CentOS 8.4 executor-base by registry digest.
# The final build is offline and deliberately cannot install software.
ARG BASE
FROM ${BASE}
LABEL org.veriq.image.role="executor"
RUN grep -Fx 'CentOS Linux release 8.4.2105' /etc/centos-release && test "$(uname -m)" = x86_64
COPY --chown=0:0 engines/ /opt/veriq/engines/
COPY --chown=0:0 --chmod=0444 deploy/linux/isolation/guest.mjs /opt/veriq/guest.mjs
RUN chmod -R a+rX /opt/veriq && chmod 0555 /opt/veriq/engines/node/bin/node
USER 65532:65532
WORKDIR /work
RUN /opt/veriq/engines/node/bin/node --check /opt/veriq/guest.mjs
ENTRYPOINT ["/opt/veriq/engines/node/bin/node"]
CMD ["/opt/veriq/guest.mjs"]
