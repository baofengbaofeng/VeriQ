# VeriQ Third-Party Dependency Notices

VeriQ follows the AGPL-3.0 project license. Third-party code continues to be governed by its respective licenses.

## Candidate distribution

The release builder writes a CycloneDX inventory, license notices and a file manifest for each product. Check the inventory of the exact archive being distributed. Cargo.lock and pnpm-lock.yaml also include build and development dependencies. The desktop host has its own Cargo.lock. Preserve the original SQLx licenses for [SQLite](third_party/sqlx-sqlite-0.8.6/) and [MySQL](third_party/sqlx-mysql-0.8.6/) and the [UI credits](apps/web/vendor/README.md). Node, Playwright, Chromium and system WebViews have separate distribution terms. Oracle Instant Client is operator supplied.

The MySQL driver uses RSA 0.10 for public-key encryption on Rust 1.93. The upstream 0.8.6 archive, [minimal change](third_party/sqlx-mysql-0.8.6.patch) and both upstream licenses are checked by [verify-mysql.sh](third_party/verify-mysql.sh). The [SQLite verifier](third_party/verify-sqlite.sh) checks the corresponding SQLite backport.

See the [dependency register](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev/依赖清单与合规审计) for per-product inventories and pending risk review.

## Web and development dependencies

The OpenAPI compatibility check uses oasdiff 1.41.0 (Apache-2.0). Contract canonicalization uses canonicalize 2.1.0 (Apache-2.0). Retain their upstream licenses when redistributing them.

The Web Test Agent uses `@assistant-ui/react` 0.15.38 (MIT), copyright 2026 AgentbaseAI Inc. The Web production dependency inventory records the resolved versions and preserves upstream license texts. [assistant-ui source and license](https://github.com/assistant-ui/assistant-ui)

The Web suite editor uses `react-archer` 5.1.0 (MIT), copyright 2018 Pierre Poupin, to draw links between ordered cards. Its locked dependencies are `react-compiler-runtime` 1.0.0, `react-fast-compare` 3.2.4, and `resize-observer-polyfill` 1.5.1, all declared MIT. The React Compiler runtime npm package includes the Meta copyright header and refers to the upstream React MIT license. [react-archer package and license](https://www.npmjs.com/package/react-archer/v/5.1.0) · [React source license](https://github.com/facebook/react/blob/main/LICENSE)

Web report replay builds from the Trace Viewer assets distributed by `playwright-core` 1.65.0 (Apache-2.0), with VeriQ adaptations for the embedded worker and localization. The Web production dependency inventory retains the Playwright license, NOTICE, and third-party notices. [Playwright source and license](https://github.com/microsoft/playwright)

For web interface updates, `@radix-ui/react-dropdown-menu` 2.2.1, `@radix-ui/react-select` 2.4.1, and `@radix-ui/react-tooltip` 1.4.1 (MIT) were chosen, and the existing `@radix-ui/react-dialog` 1.3.1 (MIT) and `class-variance-authority` 0.7.1 (Apache-2.0) continue to be used.

DOMPurify uses Apache-2.0.

Account recovery tests use undici 7.30.2 (MIT) and tough-cookie 6.1.0 (BSD-3-Clause). Retain the upstream license texts for these packages and their dependencies when redistributing the tools.

## Source analysis

The optional comment checks use the following MIT-licensed parsers.

- `tree-sitter`: Copyright (c) 2019 Max Brunsfeld, GitHub
- `tree-sitter-bash`: Copyright (c) 2017 Max Brunsfeld
- `tree-sitter-css`: Copyright (c) 2018 Max Brunsfeld
- `tree-sitter-java`: Copyright (c) 2017 Ayman Nadeem

When distributing the development environment or these tools, retain the full MIT copyright notice, license notice, and warranty disclaimer.

The HTML adapter uses tree-sitter-html 0.23.2 under the following MIT license.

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

Web and desktop form selection controls use the visual styles of `src/components/ui/checkbox.tsx` and `src/components/ui/radio-group.tsx` from the same MIT-licensed revision. The shared VeriQ components retain the form and keyboard behavior of HTML inputs.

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

## Attachment preview

The Web and desktop bundles include @p10node/office-engine 0.23.0 (MIT, copyright 2026 p10node)
and pdfjs-dist 6.5.438 (Apache License 2.0, Mozilla PDF.js contributors). The distribution includes
the upstream license texts and the engine's bundled dependency notices in
`assets/veriq-preview-licenses.txt`. The build transforms the worker scripts for local execution.
