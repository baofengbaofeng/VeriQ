# Build context is the root of a verified Server archive.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 git openssh-client && apt-get clean
WORKDIR /opt/veriq/current
COPY . .
USER 65534:65534
CMD ["/opt/veriq/current/bin/veriq-server"]
