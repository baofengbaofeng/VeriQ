"""Run one fixed read in a short-lived process with no inherited driver configuration."""

from __future__ import annotations

from collections.abc import Iterable
from contextlib import closing
import json
from pathlib import Path
import re
import socket
import ssl
import sys
from typing import Any

ROW_LIMIT = 20
CELL_CHARS = 512
_BYTE_LIMIT = 32768
_TIMEOUT = 5
_MASK = "[REDACTED]"
_MONGO_SCALAR_TYPES = ["string", "bool", "date", "int", "long", "double", "decimal", "objectId"]


def identifier(value: object) -> str:
    """Accept one catalog identifier without any driver or expression syntax."""
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", value):
        raise ValueError("Invalid database identifier")
    return value


def _quoted(engine: str, name: str) -> str:
    quote = "`" if engine == "MYSQL" else '"'
    return f"{quote}{identifier(name)}{quote}"


def _column(engine: str, field: str, masked: set[str]) -> str:
    if field.casefold() in masked:
        return f"'{_MASK}'"
    column = _quoted(engine, field)
    if engine == "ORACLE":
        return f"CAST(SUBSTR({column}, 1, {CELL_CHARS + 1}) AS VARCHAR2(3000 BYTE))"
    cast = "CHAR" if engine == "MYSQL" else "TEXT"
    return f"LEFT(CAST({column} AS {cast}), {CELL_CHARS + 1})"


def _predicates(engine: str, obj: dict[str, Any], key: str) -> tuple[str, list[str]]:
    filters = [(obj["key"], key)]
    if "tenantField" in obj:
        filters.append((obj["tenantField"], obj["tenantValue"]))
    predicates = []
    values: list[str] = []
    for name, value in filters:
        col = _quoted(engine, name)
        # The first equality can use the ordinary column index. The residual equality
        # enforces exact textual identity on case-insensitive or coercing column types.
        if engine == "MYSQL":
            predicates.append(f"{col} = %s AND BINARY CAST({col} AS CHAR) = BINARY %s")
        elif engine == "POSTGRESQL":
            predicates.append(f'{col} = %s AND CAST({col} AS TEXT) COLLATE "C" = %s')
        else:
            start = len(values) + 1
            predicates.append(f"{col} = :{start} AND TO_CHAR({col}) COLLATE BINARY = :{start + 1}")
        values.extend([value, value])
    return " AND ".join(predicates), values


def sql_query(
    config: dict[str, Any], obj: dict[str, Any], key: str, fields: list[str]
) -> tuple[str, list[str]]:
    """Construct a single bounded SELECT with placeholders for every filter value."""
    engine = config["engine"]
    table = _quoted(engine, obj["name"])
    if schema := config.get("schema"):
        table = f"{_quoted(engine, schema)}.{table}"
    masked = {name.casefold() for name in obj.get("maskedFields", [])}
    # Unique aliases also allow Oracle row limiting for multiple masked columns.
    columns = ", ".join(
        f"{_column(engine, field, masked)} AS evidence_{index}"
        for index, field in enumerate(fields)
    )
    where, values = _predicates(engine, obj, key)
    limit = (
        f"FETCH FIRST {ROW_LIMIT + 1} ROWS ONLY" if engine == "ORACLE" else f"LIMIT {ROW_LIMIT + 1}"
    )
    hint = "/*+ MAX_EXECUTION_TIME(5000) */ " if engine == "MYSQL" else ""
    return f"SELECT {hint}{columns} FROM {table} WHERE {where} {limit}", values


def mongo_pipeline(obj: dict[str, Any], key: str, fields: list[str]) -> list[dict[str, Any]]:
    """Match scalar keys and tenant, then project bounded scalar strings on the server."""
    filters = [{identifier(obj["key"]): key}]
    if "tenantField" in obj:
        filters.append({identifier(obj["tenantField"]): obj["tenantValue"]})
    types = [
        {"$eq": [{"$type": "$" + name}, "string"]} for predicate in filters for name in predicate
    ]
    projection: dict[str, Any] = {"_id": 0}
    for name in fields:
        identifier(name)
        if name in obj.get("maskedFields", []):
            projection[name] = {"$literal": _MASK}
        else:
            source = "$" + name
            text = {
                "$cond": [
                    {"$in": [{"$type": source}, _MONGO_SCALAR_TYPES]},
                    {
                        "$convert": {
                            "input": source,
                            "to": "string",
                            "onError": None,
                            "onNull": None,
                        }
                    },
                    None,
                ]
            }
            projection[name] = {
                "$let": {
                    "vars": {"v": text},
                    "in": {
                        "$cond": [
                            {"$eq": ["$$v", None]},
                            None,
                            {"$substrCP": ["$$v", 0, CELL_CHARS + 1]},
                        ]
                    },
                }
            }
    return [
        {"$match": {"$and": filters}},
        {"$match": {"$expr": {"$and": types}}},
        {"$limit": ROW_LIMIT + 1},
        {"$project": projection},
    ]


def bounded_rows(rows: Iterable[dict[str, Any]], redactions: list[str]) -> dict[str, Any]:
    """Limit the complete JSON result and redact credentials before crossing the pipe."""
    result: list[dict[str, Any]] = []
    size = len('{"rows":[],"truncated":false,"redacted":false}')
    redacted = False
    truncated = False
    for row in rows:
        if len(result) >= ROW_LIMIT:
            truncated = True
            break
        clean = {}
        for name, value in row.items():
            if value is not None:
                if not isinstance(value, str):
                    raise ValueError("Unexpected database scalar")
                if len(value) > CELL_CHARS:
                    truncated = True
                for protected in redactions:
                    if protected in value:
                        redacted = True
                        value = value.replace(protected, _MASK)
                value = value[:CELL_CHARS]
            clean[name] = value
        size += len(json.dumps(clean, ensure_ascii=False, separators=(",", ":")).encode()) + 1
        if size > _BYTE_LIMIT:
            truncated = True
            break
        result.append(clean)
    return {"rows": result, "truncated": truncated, "redacted": redacted}


def _oracle_single_socket(host: str, port: int) -> None:
    """Block additional Oracle listener sockets, including redirects on the same host."""
    allowed = {item[4][:2] for item in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)}
    allowed_hosts = {host, *(str(address[0]) for address in allowed)}
    opened = False

    def check(event: str, args: tuple[Any, ...]) -> None:
        nonlocal opened
        if event == "socket.getaddrinfo" and (args[0] not in allowed_hosts or args[1] != port):
            raise PermissionError("Database redirect denied")
        if event == "socket.connect":
            address = args[1]
            if opened or not isinstance(address, tuple) or address[:2] not in allowed:
                raise PermissionError("Database redirect denied")
            opened = True

    sys.addaudithook(check)


class _OracleTLSContext(ssl.SSLContext):
    """Verify the configured DNS or IP SAN on every thin driver TLS handshake."""

    evidence_host: str

    def wrap_socket(self, sock: socket.socket, *args: Any, **kwargs: Any) -> ssl.SSLSocket:
        # python-oracledb 3.4 disables the context hostname check before each handshake.
        # Use OpenSSL's identity verification on the actual socket, including IP SANs.
        self.check_hostname = True
        kwargs["server_hostname"] = self.evidence_host
        return super().wrap_socket(sock, *args, **kwargs)


def _sql_connection(config: dict[str, Any], secret: str, ca: str | None) -> Any:
    connection = {
        "host": config["host"],
        "port": config["port"],
        "user": config["username"],
        "password": secret,
    }
    db = config["database"]
    if config["engine"] == "MYSQL":
        import MySQLdb  # type: ignore[import-untyped]  # pylint: disable=import-outside-toplevel

        return MySQLdb.connect(
            **connection,
            database=db,
            charset="utf8mb4",
            local_infile=0,
            multi_statements=False,
            ssl_mode="VERIFY_IDENTITY",
            ssl={"ca": ca} if ca else True,
            connect_timeout=_TIMEOUT,
            read_timeout=_TIMEOUT,
            write_timeout=_TIMEOUT,
        )
    if config["engine"] == "POSTGRESQL":
        import pg8000.dbapi  # type: ignore[import-untyped]  # pylint: disable=import-outside-toplevel

        return pg8000.dbapi.connect(
            **connection,
            database=db,
            ssl_context=ssl.create_default_context(cafile=ca),
            timeout=_TIMEOUT,
        )
    # Load the Oracle driver only when the selected evidence source requires it.
    import oracledb  # pylint: disable=import-outside-toplevel

    _oracle_single_socket(config["host"], config["port"])
    oracle_context = _OracleTLSContext(ssl.PROTOCOL_TLS_CLIENT)
    oracle_context.evidence_host = config["host"]
    oracle_context.hostname_checks_common_name = False
    if ca:
        oracle_context.load_verify_locations(cafile=ca)
    else:
        oracle_context.load_default_certs()
    conn = oracledb.connect(
        **connection,
        service_name=db,
        protocol="tcps",
        server_type="dedicated",
        ssl_context=oracle_context,
        ssl_server_dn_match=False,
        retry_count=0,
        tcp_connect_timeout=_TIMEOUT,
    )
    conn.call_timeout = _TIMEOUT * 1000
    return conn


def _mongo_read(
    config: dict[str, Any],
    secret: str,
    ca: str | None,
    query: dict[str, Any] | None,
    redactions: list[str],
) -> dict[str, Any]:
    # Load the MongoDB driver only for a MongoDB evidence query.
    from pymongo import MongoClient  # pylint: disable=import-outside-toplevel

    with MongoClient[dict[str, Any]](
        host=f"[{config['host']}]" if ":" in config["host"] else config["host"],
        port=config["port"],
        username=config["username"],
        password=secret,
        authSource=config.get("authDatabase", config["database"]),
        directConnection=True,
        replicaSet=config.get("replicaSet"),
        tls=True,
        tlsCAFile=ca,
        retryReads=False,
        retryWrites=False,
        maxPoolSize=1,
        timeoutMS=_TIMEOUT * 1000,
        serverSelectionTimeoutMS=_TIMEOUT * 1000,
    ) as client:
        db = client[config["database"]]
        if query is None:
            db.command("ping")
            return {"status": "OK"}
        obj, fields = query["obj"], query["fields"]
        with db[identifier(obj["name"])].aggregate(
            mongo_pipeline(obj, query["key"], fields),
            maxTimeMS=_TIMEOUT * 1000,
            allowDiskUse=False,
            collation={"locale": "simple"},
        ) as results:
            return bounded_rows(
                ({name: row.get(name) for name in fields} for row in results), redactions
            )


def run(
    config: dict[str, Any],
    secret: str,
    ca: str | None,
    query: dict[str, Any] | None,
    redactions: list[str],
) -> dict[str, Any]:
    """Execute a constant probe or approved lookup, closing every driver and cursor."""
    engine = config["engine"]
    ca = ca or ssl.get_default_verify_paths().cafile
    # Python.org macOS installations can omit the OpenSSL bundle symlink.
    if ca is None and sys.platform == "darwin" and Path("/etc/ssl/cert.pem").is_file():
        ca = "/etc/ssl/cert.pem"
    if engine == "MONGODB":
        return _mongo_read(config, secret, ca, query, redactions)
    with closing(_sql_connection(config, secret, ca)) as conn, closing(conn.cursor()) as cursor:
        cursor.execute(
            "START TRANSACTION READ ONLY" if engine == "MYSQL" else "SET TRANSACTION READ ONLY"
        )
        if engine == "POSTGRESQL":
            cursor.execute("SET LOCAL statement_timeout = '5s'")
        if query is None:
            cursor.execute("SELECT 1 FROM DUAL" if engine == "ORACLE" else "SELECT 1")
            if cursor.fetchone()[0] != 1:
                raise ValueError("Unexpected database probe")
            return {"status": "OK"}
        statement, params = sql_query(config, query["obj"], query["key"], query["fields"])
        cursor.execute(statement, params)
        return bounded_rows(
            (dict(zip(query["fields"], row, strict=True)) for row in cursor), redactions
        )


if __name__ == "__main__":
    try:
        answer = run(**json.load(sys.stdin))
        print(json.dumps(answer, ensure_ascii=False, separators=(",", ":")))
    # Keep driver details and connection credentials out of the worker response.
    except Exception:  # pylint: disable=broad-exception-caught
        # Native driver diagnostics can contain credentials, row data and query text.
        sys.exit(1)
