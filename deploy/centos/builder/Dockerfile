FROM docker.io/library/centos:8@sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc AS builder
COPY vault.repo /etc/yum.repos.d/VeriQ-Vault.repo
RUN dnf -y --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False install \
    gcc gcc-c++ make cmake perl-core file tar xz openssl-devel pkgconf-pkg-config && dnf clean all
RUN grep -Fx 'CentOS Linux release 8.4.2105' /etc/centos-release && test "$(uname -m)" = x86_64
ENV PATH="/toolchain/bin:${PATH}" CARGO_HOME=/tmp/cargo CARGO_TARGET_DIR=/tmp/target CARGO_INCREMENTAL=0 HOME=/tmp
WORKDIR /source
