#!/usr/bin/env bash
# The CI runner needs a TCP client for retention, schema drift and evidence tests.
# Give each disposable server its own account, configuration and loopback port.
set -euo pipefail
umask 077
state="${RUNNER_TEMP:?}/veriq-mysql"

cleanup() {
    local name
    [[ -s $state/name ]] || return 0
    name=$(<"$state/name")
    [[ $name =~ ^veriq-ci-mysql-[0-9a-f]{24}$ ]] || return 1
    # Clear credentials even if the Docker daemon subsequently fails to remove the instance.
    rm -f "$state/client.cnf" "$state/fixture.cnf" "$state/bootstrap/init.sql"
    if docker container inspect "$name" >/dev/null 2>&1; then
        docker container rm --force --volumes "$name"
    fi
    if docker image inspect "$name" >/dev/null 2>&1; then
        docker image rm "$name"
    fi
    if [[ -d $state/bootstrap ]]; then rmdir "$state/bootstrap"; fi
    rm -f "$state/name"
    rmdir "$state"
}

if [[ $1 == stop ]]; then
    cleanup
    exit
fi
[[ $1 == start && ($2 == veriq_ci_test || $2 == veriq_install_ci_test) ]] || exit 2
command -v mysql >/dev/null
mkdir "$state"
name="veriq-ci-mysql-$(openssl rand -hex 12)"
printf '%s\n' "$name" > "$state/name"
trap cleanup EXIT
docker build --platform=linux/amd64 --file deploy/centos/mysql/Dockerfile --tag "$name" deploy/centos

mkdir -m 0755 "$state/bootstrap"
password=$(openssl rand -hex 32)
# The hosted job retains multiple migrated schemas until the final drift check.
memory=768m
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
    memory=1536m
    printf '::add-mask::%s\n' "$password"
fi
# Keep the root account locked. The application URL never carries fixture privileges.
cat > "$state/bootstrap/init.sql" <<SQL
ALTER USER 'root'@'localhost' ACCOUNT LOCK;
CREATE DATABASE $2 COLLATE utf8mb4_0900_as_cs;
CREATE USER 'veriq_ci'@'%' IDENTIFIED BY '$password';
SQL
if [[ $2 == veriq_ci_test ]]; then
    # The evidence fixture provisions a reader, observes its sessions and locks one test table.
    # Only the fault-injection client can install retention.sh's trigger with binary logging enabled.
    fixture_password=$(openssl rand -hex 32)
    if [[ ${GITHUB_ACTIONS:-} == true ]]; then printf '::add-mask::%s\n' "$fixture_password"; fi
    printf "CREATE USER 'veriq_fixture'@'%%' IDENTIFIED BY '%s';\n" "$fixture_password" >> "$state/bootstrap/init.sql"
    cat >> "$state/bootstrap/init.sql" <<'SQL'
GRANT ALL ON `veriq\_%\_test`.* TO 'veriq_ci'@'%';
GRANT SELECT, UPDATE, TRIGGER ON `veriq\_ci\_test`.* TO 'veriq_fixture'@'%';
GRANT CREATE, DROP, INSERT, LOCK TABLES ON `veriq\_vq\_reader\_%\_test`.* TO 'veriq_fixture'@'%';
GRANT SELECT ON `veriq\_vq\_reader\_%\_test`.* TO 'veriq_fixture'@'%' WITH GRANT OPTION;
GRANT CREATE USER, PROCESS, SUPER ON *.* TO 'veriq_fixture'@'%';
SQL
else
    cat >> "$state/bootstrap/init.sql" <<'SQL'
GRANT ALL ON `veriq\_install\_ci\_test`.* TO 'veriq_ci'@'%';
SQL
fi
# Mount the bootstrap directory alone, so removing the file also removes its container path.
chmod 0444 "$state/bootstrap/init.sql"
docker run --detach --platform=linux/amd64 --memory="$memory" --name "$name" --publish 127.0.0.1::3306 \
    --mount "type=bind,src=$state/bootstrap,dst=/run/veriq-init,readonly" "$name"
address=$(docker port "$name" 3306/tcp)
[[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]] || exit 1
client_config() {
    printf '[client]\nprotocol=tcp\nhost=127.0.0.1\nport=%s\nuser=%s\npassword=%s\n' "${address##*:}" "$1" "$2"
}
client_config veriq_ci "$password" > "$state/client.cnf"

# A ping can succeed before grants or the selected schema are usable.
for ((attempt = 0; attempt < 75; attempt++)); do
    if mysql --defaults-extra-file="$state/client.cnf" --connect-timeout=2 --database="$2" \
        --execute='SELECT VERSION(), DATABASE()' 2>/dev/null; then
        rm -f "$state/bootstrap/init.sql"
        docker exec "$name" test ! -e /run/veriq-init/init.sql
        url="mysql://veriq_ci:$password@$address/$2"
        printf 'VERIQ_DATABASE_URL=%s\nVERIQ_CI_MYSQL_DEFAULTS=%s\n' "$url" "$state/client.cnf" >> "$GITHUB_ENV"
        if [[ $2 == veriq_ci_test ]]; then
            client_config veriq_fixture "$fixture_password" > "$state/fixture.cnf"
            mysql --defaults-extra-file="$state/fixture.cnf" --database="$2" --execute='SELECT CURRENT_USER()'
            printf 'VERIQ_TEST_DATABASE_URL=%s\n' "$url" >> "$GITHUB_ENV"
        fi
        trap - EXIT
        exit 0
    fi
    [[ $(docker inspect --format '{{.State.Running}}' "$name") == true ]] || break
    sleep 2
done
echo 'MySQL failed to accept authenticated queries on the isolated schema' >&2
exit 1
