# VeriQ Third-Party Dependency Notices

VeriQ follows the AGPL-3.0 project license. Third-party code continues to be governed by its respective licenses.

## Candidate distribution

The release builder writes a CycloneDX inventory, license notices and a file manifest for each product. Check the inventory of the exact archive being distributed. Cargo.lock and pnpm-lock.yaml also include build and development dependencies. The desktop host has its own Cargo.lock. Preserve the original SQLx licenses for [SQLite](third_party/sqlx-sqlite-0.8.6/) and [MySQL](third_party/sqlx-mysql-0.8.6/) and the [UI credits](apps/web/vendor/README.md). Node, Playwright, Chromium and system WebViews have separate distribution terms. Oracle Instant Client is operator supplied.

The MySQL driver uses RSA 0.10 for public-key encryption on Rust 1.93. The upstream 0.8.6 archive, [minimal change](third_party/sqlx-mysql-0.8.6.patch) and both upstream licenses are checked by [verify-mysql.sh](third_party/verify-mysql.sh). The [SQLite verifier](third_party/verify-sqlite.sh) checks the corresponding SQLite backport.

See the [dependency register](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev/依赖清单与合规审计) for per-product inventories and pending risk review.

## Historical notices and retained attributions

The following notices describe the source baseline at [49dd5d4b](https://github.com/baofengbaofeng/VeriQ/tree/49dd5d4b2da6aa91d94f5a3c6a580e3c34ea5e1d). They preserve credits, license text and earlier dependency choices. Use the current package inventory for inclusion decisions.

The `mysqlclient` wheel for the Linux server uses `GPL-2.0-or-later`; MariaDB Connector/C 3.4.8, which bundles the MySQL authentication plugin, comes from LGPL 2.1 upstream source. The build places the licenses or copyright notices of Connector/C, OpenSSL, and zlib into the wheel. Build recipes and locked input digests are stored in the source and release manifests and can be used to obtain and rebuild the corresponding libraries. [mysqlclient](https://pypi.org/project/mysqlclient/) · [MariaDB Connector/C 3.4.8 corresponding source](https://github.com/mariadb-corporation/mariadb-connector-c/tree/v3.4.8)

Database evidence connections use pg8000 1.31.8 (BSD-3-Clause), python-oracledb 3.4.2 (Apache-2.0 chosen), and PyMongo 4.20.2 (Apache-2.0). Newly resolved transitive dependencies are scramp 1.5.0 (MIT-0), asn1crypto 1.5.1 (MIT), and dnspython 2.9.2 (ISC). The release wheelhouse must retain the upstream license texts and notices distributed with these wheels. [pg8000](https://pypi.org/project/pg8000/1.31.8/) · [python-oracledb](https://pypi.org/project/oracledb/3.4.2/) · [PyMongo](https://pypi.org/project/pymongo/4.20.2/)

The OpenAPI compatibility check uses `oasdiff` 1.41.0 (Apache-2.0) and directly references `@redocly/openapi-core` 1.34.24 (MIT), already locked by the TypeScript generation chain, to merge local references. Both are for development and continuous integration use. Distributing the corresponding tools requires retaining the upstream licenses and accompanying notices. [oasdiff version source and license](https://github.com/oasdiff/oasdiff/tree/v1.41.0)

The Web Test Agent uses `@assistant-ui/react` 0.15.38 (MIT), copyright 2026 AgentbaseAI Inc. The Web production dependency inventory records the resolved versions and preserves upstream license texts. [assistant-ui source and license](https://github.com/assistant-ui/assistant-ui)

The Web suite editor uses `react-archer` 5.1.0 (MIT), copyright 2018 Pierre Poupin, to draw links between ordered cards. Its locked dependencies are `react-compiler-runtime` 1.0.0, `react-fast-compare` 3.2.4, and `resize-observer-polyfill` 1.5.1, all declared MIT. The React Compiler runtime npm package includes the Meta copyright header and refers to the upstream React MIT license. [react-archer package and license](https://www.npmjs.com/package/react-archer/v/5.1.0) · [React source license](https://github.com/facebook/react/blob/main/LICENSE)

Web report replay builds from the Trace Viewer assets distributed by `playwright-core` 1.65.0 (Apache-2.0), with VeriQ adaptations for the embedded worker and localization. The Web production dependency inventory retains the Playwright license, NOTICE, and third-party notices. [Playwright source and license](https://github.com/microsoft/playwright)

For web interface updates, `@radix-ui/react-dropdown-menu` 2.2.1, `@radix-ui/react-select` 2.4.1, and `@radix-ui/react-tooltip` 1.4.1 (MIT) were chosen, and the existing `@radix-ui/react-dialog` 1.3.1 (MIT) and `class-variance-authority` 0.7.1 (Apache-2.0) continue to be used. All 19 newly installed packages declare MIT, including the three newly added direct controls. Distribution must retain upstream copyright notices, the full license texts, and accompanying NOTICE files. For usage, attribution, retained metadata evidence, and the vulnerability advisory query against the production dependency graph on 2026-11-17, see [ADR-024](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-024-%E7%BD%91%E9%A1%B5%E7%AE%A1%E7%90%86%E5%8F%B0%E7%95%8C%E9%9D%A2%E4%BE%9D%E8%B5%96%E9%80%89%E5%9E%8B.md). The query results are limited to the records at that time; releases must still verify the software bill of materials (SBOM) separately.

For T01's dependency selection, exact versions, licenses declared by direct dependencies, replacement boundaries, and verification scope, see [ADR-003](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-003-%E5%B7%A5%E7%A8%8B%E5%B7%A5%E5%85%B7%E9%93%BE%E4%B8%8E%E5%85%B1%E4%BA%AB%E5%A5%91%E7%BA%A6%E5%9F%BA%E7%BA%BF.md). The machine-readable inventory records the metadata of actually installed dependencies, including development dependencies. The full resolved dependency versions and hashes are in the lock files. [npm license inventory](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/npm-license-inventory.json) · [Python license inventory](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/python-license-inventory.json) · [Dependency inventory and audit index](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/README.md)

For direct dependencies offering a choice of two licenses, DOMPurify uses Apache-2.0, cryptography uses BSD-3-Clause, and structlog uses MIT. Upstream copyright notices and the full license texts must still be retained; the specific terms are governed by the upstream package's license file.

The repository has not yet produced a complete VeriQ release. The existing inventory records the metadata of installed dependencies; the final native binary SBOM and installer notices must be prepared separately according to the actual delivered content of each supported platform. When assembling a release, include the full license texts and notices accompanying Python and npm dependencies, Node, Electron/Chromium, Playwright browsers, native tools, and the selected MySQL distribution version. Optional dependencies specific to target platforms that are not installed in the current Linux installation must also be included in the release check for the corresponding platform. Each dependency's attribution obligations must be fulfilled item by item, including notices accompanying transitive dependencies under CC-BY-4.0.

T04 uses `rfc8785 0.1.4` and `canonicalize 2.1.0` to implement RFC 8785/JCS canonicalization; both use Apache-2.0. The release must include the upstream LICENSE texts of both. The metadata inventory of installed dependencies and the lock files both record these two exact versions. [ADR-005](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-005-%E4%B8%8D%E5%8F%AF%E5%8F%98%E6%B5%8B%E8%AF%95%E8%B5%84%E4%BA%A7%E6%A0%A1%E9%AA%8C%E8%A7%84%E5%88%99.md)

T05's Node compiler continues to use the locked TypeScript 5.9.3, Ajv 8.18.0, and `ajv-formats` 3.0.1, and adds the Vitest V8 coverage tool 4.1.12 for development verification. The MIT and BSD-3-Clause license metadata for the new dependencies is recorded in the npm inventory. [ADR-006](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-006-%E7%A1%AE%E5%AE%9A%E6%80%A7%E7%BC%96%E8%AF%91%E4%B8%8E%E5%88%B6%E5%93%81%E7%94%9F%E6%88%90%E8%A7%84%E5%88%99.md)

T12 adds the following storage and streaming dependencies. Moto, Flask, and related server-side helper components are used only for simulators in development environments. The exact dependency graphs for production and development are stored in `srv/uv.lock` and `pnpm-lock.yaml`. When distributing `python-dateutil`, choose BSD-3-Clause, and the actual release must include the upstream license file. [ADR-014](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-014-%E6%B5%8B%E8%AF%95%E6%8A%A5%E5%91%8A%E4%B8%8E%E6%89%A7%E8%A1%8C%E8%AF%81%E6%8D%AE%E5%AD%98%E5%82%A8.md)

| Package | Version | License |
| --- | --- | --- |
| blinker | 1.9.0 | MIT |
| boto3 | 1.44.0 | Apache-2.0 |
| botocore | 1.44.0 | Apache-2.0 |
| charset-normalizer | 3.5.2 | MIT |
| click | 8.5.1 | BSD-3-Clause |
| flask | 3.1.3 | BSD-3-Clause |
| flask-cors | 6.0.5 | MIT |
| itsdangerous | 2.2.0 | BSD-3-Clause |
| jinja2 | 3.1.6 | BSD-3-Clause |
| jmespath | 1.1.0 | MIT |
| moto | 5.2.5 | Apache-2.0 |
| python-dateutil | 2.9.0.post0 | Apache-2.0 OR BSD-3-Clause |
| requests | 2.34.2 | Apache-2.0 |
| responses | 0.26.3 | Apache-2.0 |
| s3transfer | 0.19.3 | Apache-2.0 |
| urllib3 | 2.8.0 | MIT |
| werkzeug | 3.1.9 | BSD-3-Clause |
| xmltodict | 1.0.4 | MIT |
| eventsource-parser | 4.1.3 | MIT |

T13 adds the official model service SDKs and the following resolved Python dependencies, continuing to reuse the existing HTTPX, Pydantic, and cryptography. The OSV query against the new dependency graph on 2026-11-11 returned no vulnerability advisories; the results are limited to the time of the query. The release must retain the upstream license texts. `sniffio` chooses MIT. Under `tqdm`'s upstream license, the code uses MPL-2.0, with some contributions under MIT, and both notices must be retained when distributing. [ADR-015](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-015-%E6%A8%A1%E5%9E%8B%E6%9C%8D%E5%8A%A1%E6%8E%A5%E5%85%A5%E4%B8%8E%E8%BE%85%E5%8A%A9%E8%83%BD%E5%8A%9B%E8%BE%B9%E7%95%8C.md)

| Package | Version | License |
| --- | --- | --- |
| openai | 2.29.0 | Apache-2.0 |
| anthropic | 0.84.0 | MIT |
| distro | 1.9.0 | Apache-2.0 |
| docstring-parser | 0.18.0 | MIT |
| jiter | 0.19.0 | MIT |
| sniffio | 1.3.1 | MIT OR Apache-2.0 |
| tqdm | 4.70.1 | MPL-2.0 AND MIT |

T14 adds `yauzl` 3.4.0 (MIT), the resolved `pend` 1.2.0 (MIT), and `@types/yauzl` 3.4.0 (MIT) for development only. Python ZIP writing continues to use the existing standard library, and Ed25519 continues to reuse cryptography and Node crypto. The audit record adds the OSV query results for the exact versions of the new dependency graph and the hashes of the installed license files. The query returned no vulnerability advisories at the time of recording, the scope is limited to the newly added dependencies, and a separate check is still required at release. Distribution must include the upstream MIT notice. [Offline archive dependency audit](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/offline-archive-dependency-audit.json)

T18 adds Biome 2.6.7 (MIT chosen) and CycloneDX-bom 8.0.1 for development only; the Python dependency graph change involves 12 packages at exact versions. Existing runtime versions remain unchanged. The tool audit records licenses and the OSV query results from 2026-11-13, which returned no vulnerability advisories at that time. The server SBOM collects the full license texts of actually installed dependencies. The web bill of materials records the production dependency closure before bundling and retains upstream LICENSE, NOTICE, and README files. The control service's runtime wheelhouse does not install these build tools. [ADR-020](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-020-%E6%9C%8D%E5%8A%A1%E7%AB%AF%E5%8F%91%E5%B8%83%E6%B5%81%E7%A8%8B%E4%B8%8E%E5%BC%95%E6%93%8E%E6%99%8B%E5%8D%87.md) · [Server release tool audit](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/server-release-tools-audit.json)

T20 promotes the locked `@electron/fuses` 1.8.0 (MIT) to a direct desktop dependency for verifying the Cookie encryption fuse; dependency versions remain unchanged. The audit covers 13 exact versions in the actually installed closure, recording MIT and ISC licenses, integrity information consistent with the registry, and the OSV response from 2026-11-14. That query returned no vulnerability advisories for these versions, and the assessment scope is limited to the listed dependencies. The release must retain the full texts of all upstream licenses. [Electron Cookie fuse audit](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/electron-cookie-fuses-audit.json)

For recovery tests, R03 directly declares the resolved `undici` 7.30.2 (MIT) as a development-only dependency, and adds `tough-cookie` 6.1.0 (BSD-3-Clause) and its dependencies `tldts` 7.5.4 and `tldts-core` 7.5.4 (MIT). The unit test entry point also directly declares the existing `tsx` 4.23.15 (MIT), whose resolved closure remains unchanged. The only newly resolved packages are `tough-cookie`, `tldts`, and `tldts-core`. Distribution must retain each package's upstream LICENSE and copyright notice. These dependencies are used only for recovery tests; Runtime's production dependency closure and locked execution engine remain unchanged. For the single-origin transport boundary, the scope of Playwright automatic tracing, dependency release-time evidence, and the dated exact-version vulnerability advisory queries, see [ADR-025](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-025-%E7%BD%91%E9%A1%B5%E6%B5%8B%E8%AF%95%E6%81%A2%E5%A4%8D%E4%BC%A0%E8%BE%93%E4%B8%8E%E8%B7%9F%E8%B8%AA.md).

V09 adds `tree-sitter` 0.26.1, `tree-sitter-bash` 0.25.1, `tree-sitter-css` 0.25.0, and `tree-sitter-java` 0.23.5 for development only, all under MIT. The audit retains the full license texts in each wheel, the exact distribution source and SHA-256 hash of the wheel, and the dated exact-version OSV responses. The upstream copyright notices are as follows. [Source comment parser audit](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/source-comment-parsers-audit.json)

- `tree-sitter`: Copyright (c) 2019 Max Brunsfeld, GitHub
- `tree-sitter-bash`: Copyright (c) 2017 Max Brunsfeld
- `tree-sitter-css`: Copyright (c) 2018 Max Brunsfeld
- `tree-sitter-java`: Copyright (c) 2017 Ayman Nadeem

When distributing the development environment or these tools, retain the full MIT copyright notice, license notice, and warranty disclaimer. The control service's production `--no-dev` wheelhouse does not include these tools, and their code is not copied into the server wheel or Runtime. The retained OSV responses listed no vulnerability advisories at their respective evidence times, and the assessment scope is limited to the listed dependencies. For the usage boundary of comment parsing, ABI verification, and evidence that the production dependency closure is unchanged, see [ADR-026](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-026-%E5%8F%AF%E4%BF%A1%E6%BA%90%E7%A0%81%E6%B3%A8%E9%87%8A%E8%A7%A3%E6%9E%90%E5%99%A8%E9%80%89%E5%9E%8B.md).

At this stage the adapters support only eligible Shell, CSS, and Java source. The Java adapter rejects raw Unicode escape notation and bare CR bytes, even when they appear in otherwise valid input. The adapter accepts LF and CRLF. The pinned-version parser may classify code after a bare CR as a line comment, whereas JLS §3.4 and §3.7 define the corresponding line boundaries.

V09 adds four MIT distribution packages for development only to strictly check S3 types. The upstream copyright notices for `boto3-stubs[s3]` 1.44.0 and `mypy-boto3-s3` 1.44.0 are Copyright (c) 2026 Vlad Emelianov. The upstream copyright notices for `botocore-stubs` 1.43.126 and `types-s3transfer` 0.19.3 are Copyright (c) 2022 Vlad Emelianov. When distributing these tools, retain the original copyright notice, license notice, and warranty disclaimer. The audit saves the hashes of the official wheels, the MIT texts, and the exact-version OSV query from 2026-11-17. For the verification scope of the older core type stubs, see the ADR; the production `--no-dev` dependency export still contains the original 56 entries and distribution package hashes. [S3 SDK type stubs audit](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/s3-sdk-type-stubs-audit.json) · [ADR-027](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-027-%E5%AF%B9%E8%B1%A1%E5%AD%98%E5%82%A8%E5%BC%80%E5%8F%91%E7%B1%BB%E5%9E%8B%E5%AD%98%E6%A0%B9%E9%80%89%E5%9E%8B.md)

## V09 Eligible HTML Comment Parsers

V09 uses the development-only `tree-sitter-html` 0.23.2 to extend the comment adapter to eligible HTML. The package uses MIT, is used only for static source measurement, and is not included in the control service's production `--no-dev` dependencies. Distribution must retain the upstream notice below. For the Linux x86_64 wheel, exact-version OSV responses, and support scope, see the [source comment parser audit](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/source-comment-parsers-audit.json) and [ADR-026](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-026-%E5%8F%AF%E4%BF%A1%E6%BA%90%E7%A0%81%E6%B3%A8%E9%87%8A%E8%A7%A3%E6%9E%90%E5%99%A8%E9%80%89%E5%9E%8B.md).

### Upstream License Texts

```text
The MIT License (MIT)

Copyright (c) 2014 Max Brunsfeld

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Excel Dataset Import

Excel import uses `read-excel-file` 9.3.20, `fflate` 0.8.3, and the resolved `saxen` 11.2.0, `unzipper-esm` 0.13.3, and `worker-f` 0.1.25. All five packages use MIT, and distribution must retain the upstream license and copyright texts. The Web release SBOM collects these notices according to the actually installed closure. [ADR-032](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-032-%E7%94%B5%E5%AD%90%E8%A1%A8%E6%A0%BC%E6%95%B0%E6%8D%AE%E9%9B%86%E5%AF%BC%E5%85%A5%E8%A7%84%E5%88%99.md) · [Exact-version audit](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/7d8720fdb52a6bebf9554eb315eb203edbe6f6bc/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/excel-import-dependency-audit.json)

## TailAdmin React Free Interface Source

The web interface framework, navigation icons, resource cards, forms, and table layouts are adapted from TailAdmin React Free commit `9aaac11e9e6fa87d0afe0e976b5ac291e29eeeb9`. The responsive header, workspace and user menus, icons, and workspace form dialogs are also referenced and adapted from the v2.5.1 source. [TailAdmin React Free](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard) · [v2.5.1 source](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/tree/486ed748b21e032a4432effeca4ef3684fa223d3)

The top workspace searchable selector references `src/components/ui/combobox.tsx` and `src/pages/main/forms/form-elements/select-inputs/combobox-select-input.tsx` from the same v2.5.1 commit, adapted to the existing React 18, backend search, and batched loading interfaces, without introducing its Base UI dependencies.

Web and Electron form selection controls use the visual styles of `src/components/ui/checkbox.tsx` and `src/components/ui/radio-group.tsx` from the same MIT-licensed revision. The shared VeriQ components retain the form and keyboard behavior of HTML inputs.

The Web status pages use the free 404 layout and include its `public/images/shape/grid-01.svg` and the light and dark 404, 500, 503, and maintenance files from `public/images/error/` at the same MIT-licensed revision. [404 source](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/pages/main/pages/error-404/index.tsx) · [Illustration source](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/tree/486ed748b21e032a4432effeca4ef3684fa223d3/public/images/error)

### Upstream License Text

MIT License

Copyright (c) 2023 TailAdmin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## MIT License Translation

The license terms, retention conditions, and warranty disclaimers of the two MIT licenses above are identical. The following rendering is for reading; distribution must retain the corresponding upstream originals.

- `tree-sitter-html`: Copyright © 2014 Max Brunsfeld
- TailAdmin React Free: Copyright © 2023 TailAdmin

Subject to the following conditions, permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software") to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit recipients of the Software to exercise the same rights.

All copies or substantial portions of the Software must include the above copyright notice and this license notice.

The Software is provided "as is", without warranty of any kind, express or implied, including but not limited to the warranties of merchantability, fitness for a particular purpose, and non-infringement. In no event shall the authors or copyright holders be liable for any claim, damages, or other liability, whether in an action of contract, tort, or otherwise, arising from, out of, or in connection with the Software or the use or other dealings in the Software.

## Server requirement document XML parsing

VeriQ uses defusedxml 0.7.1 under the Python Software Foundation License. The server distribution retains the upstream license supplied in the installed package.
