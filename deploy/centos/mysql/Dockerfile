# Disposable Linux CI database. Build with deploy/centos as the context.
FROM docker.io/library/centos:8@sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc
COPY vault.repo /etc/yum.repos.d/VeriQ-Vault.repo
RUN dnf --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False -y install \
        libaio numactl-libs ncurses-compat-libs && \
    dnf clean all

# Pin the official minimal x86_64 distribution and verify it before extracting.
RUN curl --fail --silent --show-error --location --proto '=https' --retry 3 \
        https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.10-linux-glibc2.28-x86_64-minimal.tar.xz \
        -o /tmp/mysql.tar.xz && \
    echo '88ac9cc85bed076c4c8c6e816c3369a6febfbb5db13e6e174f1d8971161e0b77  /tmp/mysql.tar.xz' | sha256sum -c - && \
    mkdir /opt/mysql && tar -xJf /tmp/mysql.tar.xz -C /opt/mysql --strip-components=1 --no-same-owner && \
    rm /tmp/mysql.tar.xz && \
    /opt/mysql/bin/mysql --version && /opt/mysql/bin/mysqld --version && \
    useradd --system --create-home --home-dir /var/lib/mysql --shell /sbin/nologin mysql
ENV PATH="/opt/mysql/bin:${PATH}"
USER mysql
WORKDIR /var/lib/mysql
COPY mysql/start.sh /opt/mysql/start.sh
ENTRYPOINT ["/bin/bash", "/opt/mysql/start.sh"]
