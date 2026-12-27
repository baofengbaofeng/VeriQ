#!/usr/bin/env bash
# Build the installation fixture independently of the Rust reader, checking every input
# before touching a throwaway database. The argument is the directory for assembly.
assemble_versions() {
    local out=$1 version checksum primary extra file index=0 ledger=schema_versions
    local -a dirs=(database/mysql/migrations/*) inputs
    mkdir -p "$out"
    while IFS=$'\t' read -r version checksum primary extra; do
        [[ $version == "$((index+1))" && $checksum =~ ^[0-9a-f]{64}$ ]]
        [[ $primary =~ ^migrations/[0-9]{4}_[a-z0-9_]+/up.sql$ ]]
        [[ $primary == migrations/"$(printf '%04d' "$version")"_* ]]
        [[ database/mysql/$primary == "${dirs[index]}/up.sql" ]]
        inputs=("$primary")
        if [[ $version == 1 ]]; then
            [[ $extra == $'assets.sql\tintelligence.sql\tidentity.sql\tdelivery.sql\tplans.sql' ]]
            inputs+=(assets.sql intelligence.sql identity.sql delivery.sql plans.sql)
        else
            [[ -z $extra ]]
        fi
        : > "$out/$version"
        for file in "${inputs[@]}"; do
            [[ $(realpath "database/mysql/$file") == "$PWD/database/mysql/$file" ]]
            if [[ -s $out/$version ]]; then printf '\n' >> "$out/$version"; fi
            cat "database/mysql/$file" >> "$out/$version"
        done
        [[ $(sha256sum < "$out/$version" | cut -d' ' -f1) == "$checksum" ]]
        if ((version >= 50)); then ledger=veriq_schema_versions; fi
        printf "INSERT INTO $ledger(version,digest) VALUES(%d,UNHEX('%s'));\n" \
            "$version" "$checksum" > "$out/$version.register"
        index=$version
    done < database/mysql/versions.tsv
    [[ $index == "${#dirs[@]}" ]]
}
