import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
export function certificate(root) {
    const ssl = (...args) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
    const file = (name) => readFileSync(join(root, name), "utf8");
    const key = ["-newkey", "rsa:2048", "-nodes"];
    ssl(
        "req",
        "-x509",
        "-new",
        ...key,
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
        "-subj",
        "/CN=Dataset fixture",
        "-days",
        "1",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
    );
    ssl("req", "-new", ...key, "-keyout", "site.key", "-out", "site.csr", "-subj", "/CN=127.0.0.1");
    writeFileSync(
        join(root, "ext"),
        "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
    );
    ssl(
        "x509",
        "-req",
        "-in",
        "site.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        "site.pem",
        "-days",
        "1",
        "-extfile",
        "ext",
    );
    return file;
}
