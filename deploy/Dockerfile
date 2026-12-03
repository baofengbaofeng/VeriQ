# The control-plane image installs only the Python wheel and offline dependencies from the same release package, pins
# the base image digest, and runs as a non-privileged user. Neither the build phase nor the runtime phase copies Node,
# browsers, or the development repository; the target image startup is verified by independent CI.
FROM python:3.12.14-slim-bookworm@sha256:392307d22300de8b5986851a12d9176dfc0fc073e65bf6523ebd7dcbeb23564e
COPY wheelhouse /opt/veriq/wheelhouse
COPY veriq_server-*.whl /opt/veriq/
COPY release.json /opt/veriq/release.json
COPY deploy/release_admission.py /opt/veriq/release_admission.py
RUN python -I -B /opt/veriq/release_admission.py /opt/veriq \
    && python -m pip install --no-index --only-binary=:all: \
        --find-links /opt/veriq/wheelhouse /opt/veriq/veriq_server-*.whl \
    && python -I -B -c 'import MySQLdb; print(MySQLdb.get_client_info())' \
    && groupadd --gid 10001 veriq \
    && useradd --uid 10001 --gid veriq --no-create-home veriq \
    && mkdir -p /var/lib/veriq/artifacts /var/lib/veriq/issuer \
    && chown -R veriq:veriq /var/lib/veriq
ENV PYTHONDONTWRITEBYTECODE=1
USER 10001:10001
WORKDIR /var/lib/veriq
EXPOSE 8888 8890
HEALTHCHECK --interval=15s --timeout=3s CMD \
    python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8888/health/live', timeout=2)"
ENTRYPOINT ["python", "-B", "-m", "veriq_server", "--config", "/etc/veriq/veriq.json"]
CMD ["serve"]
