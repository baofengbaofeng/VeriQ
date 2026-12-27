# Internal integration test only. Do not publish this image.
# Keep Oracle programs and their notices intact under the applicable Oracle
# terms. https://www.oracle.com/downloads/licenses/oracle-free-license.html
# Container scripts by Gerald Venzl, Apache-2.0, https://github.com/gvenzl/oci-oracle-free
FROM docker.io/library/centos:8@sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc AS runtime
COPY vault.repo /etc/yum.repos.d/VeriQ-Vault.repo
# Use the slim runtime's dependencies. Optional libnuma crashes Oracle startup
# on Docker VMs without NUMA sysfs nodes (ORA-07445 in numa_distance).
RUN set -eu; \
    grep -Fx 'CentOS Linux release 8.4.2105' /etc/centos-release; \
    test "$(uname -m)" = x86_64; \
    dnf --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False -y install \
        compat-openssl10 elfutils-libelf findutils gawk gzip libaio libgcc libgfortran \
        libnsl libstdc++ shadow-utils unzip; \
    dnf clean all

# The pinned 23-slim index maps linux/amd64 to Oracle AI Database Free 23.26.4.
# Only read this stage. Neither its OS nor its entrypoint runs during the build.
FROM docker.io/gvenzl/oracle-free:23.26.4-slim@sha256:48a3d9db7fa7c2a2fdbdf5fff7502c93e807349a2d625718fe61668cc3daa844 \
    AS software
FROM runtime AS fixture
LABEL org.opencontainers.image.title="VeriQ Oracle integration fixture (internal tests only)" \
org.opencontainers.image.description="Oracle AI Database Free 23.26.4 on CentOS Linux 8.4.2105. Do not redistribute." \
      io.veriq.oracle.terms="https://www.oracle.com/downloads/licenses/oracle-free-license.html" \
      io.veriq.oracle.scripts="Gerald Venzl (Apache-2.0), https://github.com/gvenzl/oci-oracle-free" \
      io.veriq.oracle.extractor="7-Zip, Igor Pavlov, https://www.7-zip.org/license.txt"
ENV ORACLE_BASE=/opt/oracle \
    ORACLE_BASE_CONFIG=/opt/oracle/product/26ai/dbhomeFree \
    ORACLE_BASE_HOME=/opt/oracle/product/26ai/dbhomeFree \
    ORACLE_HOME=/opt/oracle/product/26ai/dbhomeFree \
    ORACLE_SID=FREE \
    NLS_LANG=.AL32UTF8 \
    PATH="${PATH}:/opt/oracle/product/26ai/dbhomeFree/bin:/opt/oracle"

# Recreate the application identity on CentOS. Preserve numeric owners of the
# database files, including root-owned utilities. Never import a passwd database.
RUN --mount=type=bind,from=software,source=/etc,target=/mnt,ro \
    set -eu; \
    grep -Fx '23.26.4' /mnt/oci-image-version; \
    grep -Fxi 'slim' /mnt/oci-image-flavor; \
    cp /mnt/oci-image-version /mnt/oci-image-flavor /etc/; \
    for group in oinstall dba; do \
        gid=$(awk -F: -v name="$group" '$1==name {print $3}' /mnt/group); \
        test "$gid" -gt 0; \
        groupadd -g "$gid" "$group"; \
    done; \
    uid=$(awk -F: '$1=="oracle" {print $3}' /mnt/passwd); \
    test "$uid" -gt 0; \
    useradd -M -u "$uid" -g oinstall -G dba -d "$ORACLE_BASE" -s /bin/bash oracle; \
    install -d -o oracle -g oinstall /container-entrypoint-initdb.d /container-entrypoint-startdb.d /pdb-plug
COPY --from=software /usr/bin/7zzs /usr/bin/7zzs
COPY --from=software /opt/oracle/ /opt/oracle/
# COPY preserves each entry but creates the destination itself as root.
RUN chown oracle:oinstall "$ORACLE_BASE"
USER oracle
WORKDIR /opt/oracle
RUN set -eu; \
    test -w "$ORACLE_BASE"; \
    test "$(stat -c '%U:%G' "$ORACLE_HOME/bin/extjob")" = root:oinstall; \
    test -r FREE.7z; \
    test -x /usr/bin/7zzs; \
    for script in container-entrypoint.sh healthcheck.sh resetPassword; do \
        test -x "$script"; bash -n "$script"; \
    done; \
    for program in oracle sqlplus tnslsnr lsnrctl; do \
        libraries=$(ldd "$ORACLE_HOME/bin/$program" 2>&1) || { echo "$libraries" >&2; exit 1; }; \
        case "$libraries" in *"not found"*) echo "$libraries" >&2; exit 1 ;; esac; \
    done; \
    sqlplus -version
EXPOSE 1521
HEALTHCHECK CMD /opt/oracle/healthcheck.sh >/dev/null || exit 1
ENTRYPOINT ["/opt/oracle/container-entrypoint.sh"]
