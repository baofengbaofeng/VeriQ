# Temporary MongoDB fixture. Build from deploy/centos for linux/amd64.
FROM docker.io/library/centos:8@sha256:a1801b843b1bfaf77c501e7a6d3f709401a1e0c83863037fa3aab063a7fdb9dc
COPY vault.repo /etc/yum.repos.d/VeriQ-Vault.repo

# Use the vendor's EL8 packages. Pin the signing key and the two payloads.
RUN set -eu; cd /tmp; \
    repo=https://repo.mongodb.org/yum/redhat/8/mongodb-org/8.0/x86_64/RPMS; \
    curl -fsSL --proto '=https' --retry 3 https://pgp.mongodb.com/server-8.0.asc -o mongo.asc; \
    echo '8c467ea138207ee8d0cbbce3e005c82c73c81b3263e7909bdc36b9a1feff14f6  mongo.asc' | sha256sum -c -; \
    rpm --import mongo.asc; \
    curl -fsSL --proto '=https' --retry 3 "$repo/mongodb-org-server-8.0.12-1.el8.x86_64.rpm" -o mongod.rpm; \
    echo '62a3fdfa0176226e7476777740ba315c3296097e47e8734fea2914e2d34c7e43  mongod.rpm' | sha256sum -c -; \
    curl -fsSL --proto '=https' --retry 3 "$repo/mongodb-mongosh-2.5.6.x86_64.rpm" -o mongosh.rpm; \
    echo 'ad096bf848f75774b02bc86044639fd21474a58af923b3b93efd3791749d7fc1  mongosh.rpm' | sha256sum -c -; \
    dnf --disablerepo='*' --enablerepo='veriq-*' --setopt=install_weak_deps=False \
        --setopt=localpkg_gpgcheck=True -y install ./mongod.rpm ./mongosh.rpm; \
    dnf clean all; rm mongo.asc mongod.rpm mongosh.rpm; \
    mongod --version; mongosh --version
ENV HOME=/var/lib/mongo MONGOSH_DISABLE_TELEMETRY=1
USER mongod
WORKDIR /var/lib/mongo
# Only a local shell inside this fresh container can create the first user.
ENTRYPOINT ["mongod", "--auth", "--bind_ip_all", "--dbpath", "/var/lib/mongo", "--wiredTigerCacheSizeGB", "0.25"]
