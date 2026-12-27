# Temporary PostgreSQL fixture. Build from deploy/centos for linux/amd64.
FROM docker.io/library/centos:8@sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc
COPY vault.repo /etc/yum.repos.d/VeriQ-Vault.repo

# Verify the PGDG key and all three RPMs before the local package transaction.
RUN set -eu; cd /tmp; \
    pgdg=https://download.postgresql.org/pub/repos/yum; \
    curl -fsSL --proto '=https' --retry 3 "$pgdg/keys/PGDG-RPM-GPG-KEY-RHEL" -o pgdg.asc; \
    echo 'a70c9527426017d00fa4e6f9d2941d515357a27a7be82e155248ece53bbe5453  pgdg.asc' | sha256sum -c -; \
    rpm --import pgdg.asc; \
    for package in postgresql17 postgresql17-libs postgresql17-server; do \
        curl -fsSL --proto '=https' --retry 3 \
            "$pgdg/17/redhat/rhel-8-x86_64/$package-17.12-2PGDG.rhel8.10.x86_64.rpm" -o "$package.rpm"; \
    done; \
    echo 'dcb2907e9b679ca1a1802a3dbce49ae57bb1f7486b0f3b4cddea7f06fbf3b21c  postgresql17.rpm' | sha256sum -c -; \
    echo '696e8799956ad1ff773cb90ed9cec50f4dbca6dcec2d2fc9a0d4568b6a29bd9e  postgresql17-libs.rpm' | sha256sum -c -; \
    echo 'e62b57a36e4717b614fc1608ef5282129ad174dc8f5b6d1c534b8d214810c360  postgresql17-server.rpm' | sha256sum -c -; \
    dnf --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False \
        --setopt=localpkg_gpgcheck=True -y install ./postgresql17*.rpm; \
    dnf clean all; rm pgdg.asc postgresql17*.rpm; \
    /usr/pgsql-17/bin/postgres --version; /usr/pgsql-17/bin/psql --version
ENV PATH="/usr/pgsql-17/bin:${PATH}" PGDATA=/var/lib/pgsql/17/data PGHOST=/tmp
USER postgres
WORKDIR /var/lib/pgsql
COPY postgres/start.sh /usr/local/bin/veriq-postgres
ENTRYPOINT ["/bin/bash", "/usr/local/bin/veriq-postgres"]
