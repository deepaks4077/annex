# Third-party notices

Annex is licensed under the Apache License 2.0 (see `LICENSE`). It is built from, and runs,
software made by other people. This file lists those parts and their licences.

Items marked **[verify]** still need a check or a decision before a public release.

## Alex's computer (the sandbox)

`bun run setup` downloads these from their makers and checks each one against a pinned fingerprint.
Annex doesn't change them.

| Part                                           | Version             | Licence                                                                                             | Notes                                                                                                                                                                                          |
| ---------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| smolvm (the program that runs Alex's computer) | 1.34.1              | Apache-2.0 **[verify]**                                                                             | Downloaded from the smol-machines/smolvm GitHub release. The release archive has no licence file; check the project's repository.                                                              |
| libkrun (`lib/libkrun.dylib`)                  | as in smolvm 1.34.1 | Apache-2.0 **[verify]**                                                                             | Part of the smolvm archive.                                                                                                                                                                    |
| libkrunfw (`lib/libkrunfw.5.dylib`)            | as in smolvm 1.34.1 | LGPL-2.1 for the library; the Linux kernel inside it is GPL-2.0 **[verify]**                        | Includes a Linux kernel. The GPL requires offering the kernel's source when it is passed on; decide how (a link to the exact source, or a copy) before shipping it inside an app. **[verify]** |
| libvirglrenderer, libepoxy (`lib/`)            | as in smolvm 1.34.1 | MIT **[verify]**                                                                                    | Part of the smolvm archive.                                                                                                                                                                    |
| MoltenVK (`lib/libMoltenVK.dylib`)             | as in smolvm 1.34.1 | Apache-2.0 **[verify]**                                                                             | Part of the smolvm archive.                                                                                                                                                                    |
| smolvm's Linux helper files (`agent-rootfs/`)  | as in smolvm 1.34.1 | Mostly BusyBox (GPL-2.0) and musl (MIT) **[verify]**                                                | Runs inside the virtual machine only. GPL source offer as for the kernel. **[verify]**                                                                                                         |
| Debian 13 base system (`python:3.12-slim`)     | pinned by digest    | Many licences, some GPL (each package's `/usr/share/doc/*/copyright` inside the image) **[verify]** | Downloaded from Docker Hub. GPL source offer: Debian publishes the source of every package; decide whether a link is enough. **[verify]**                                                      |
| Python                                         | 3.12                | PSF License                                                                                         | Part of the base system.                                                                                                                                                                       |
| ripgrep                                        | 14.1.1 (Debian)     | MIT or Unlicense                                                                                    | Added from Debian.                                                                                                                                                                             |
| git                                            | 2.47.3 (Debian)     | GPL-2.0                                                                                             | Added from Debian, with its dependencies (about 30 packages: perl, curl, gnutls, kerberos libraries; mixed licences, some GPL/LGPL) **[verify]**.                                              |
| Tesseract English data (`tesseract-ocr-eng`)   | 4.1.0 (Debian)      | Apache-2.0                                                                                          | Added from Debian.                                                                                                                                                                             |
| LiteParse                                      | 2.18.0              | **[verify]**                                                                                        | Added from PyPI (`liteparse`). Check its licence.                                                                                                                                              |

## Source code for the GPL parts (to decide before the image is published) [verify]

Publishing the finished sandbox image on GitHub Container Registry passes on GPL-licensed programs
(git, BusyBox and others in Debian and in smolvm's helper files, and the Linux kernel inside
libkrunfw). The GPL then asks for their source code to be offered. Options, still to decide:

- **[verify]** Debian: a link to the exact source packages on snapshot.debian.org, at the snapshot
  time the image is built from (`debianSnapshot` in `apps/server/src/tools/sandbox/image.ts`), with
  the list of installed packages and versions; or a copy of those source packages published next
  to the image.
- **[verify]** smolvm's Linux kernel (libkrunfw) and helper files: a link to the matching source
  release of libkrunfw and smolvm; check whether upstream's offer covers people who get them from
  us.
- **[verify]** Where the offer is written: this file, the image's package page on GitHub, and the
  release notes.

## Used to build and run Annex

| Part | Licence                                                    | Notes                                           |
| ---- | ---------------------------------------------------------- | ----------------------------------------------- |
| Bun  | MIT (it bundles parts under other licences, listed by Bun) | Installed by each person; not shipped by Annex. |

## npm packages

Installed by `bun install` from npm (exact versions in `bun.lock`); some are bundled into the web
page by `bun run build`. These are the packages Annex's server and web page use, with
everything they depend on. KaTeX's fonts are covered by KaTeX's MIT licence. The full licence text
of each package is in its folder under `node_modules/` after `bun install`.

### MIT (170 packages)

`@anthropic-ai/sdk 0.129.0`, `@babel/runtime 7.29.13`, `@earendil-works/chord 1.5.2`, `@earendil-works/pi-ai 1.5.2`, `@earendil-works/pi-codemode 1.5.2`, `@earendil-works/pi-durable 1.5.2`, `@earendil-works/pi-schema 1.5.2`, `@earendil-works/pi-telemetry 1.5.2`, `@hono/bun 1.0.1`, `@stablelib/base64 1.0.1`, `@types/debug 4.1.13`, `@types/estree 1.0.10`, `@types/estree-jsx 1.0.5`, `@types/hast 3.0.5`, `@types/katex 0.16.8`, `@types/mdast 4.0.4`, `@types/ms 2.1.0`, `@types/node 26.6.6`, `@types/retry 0.12.0`, `@types/unist 2.0.11`, `@types/unist 3.0.3`, `agent-base 7.1.4`, `agent-base 9.0.0`, `bail 2.0.2`, `base64-js 1.5.1`, `bignumber.js 9.3.1`, `bowser 2.15.0`, `ccount 2.0.1`, `character-entities 2.0.2`, `character-entities-html4 2.1.0`, `character-entities-legacy 3.0.0`, `character-reference-invalid 2.0.1`, `clsx 2.1.1`, `comma-separated-tokens 2.0.3`, `commander 8.3.0`, `data-uri-to-buffer 4.0.1`, `debug 4.4.3`, `decode-named-character-reference 1.3.0`, `dequal 2.0.3`, `devlop 1.1.0`, `escape-string-regexp 5.0.0`, `estree-util-is-identifier-name 3.0.0`, `extend 3.0.2`, `fetch-blob 3.2.0`, `formdata-polyfill 4.0.10`, `hast-util-from-html 2.1.0`, `hast-util-from-html-isomorphic 2.0.0`, `hast-util-from-parse5 8.0.4`, `hast-util-parse-selector 4.0.0`, `hast-util-raw 9.2.0`, `hast-util-sanitize 5.0.2`, `hast-util-to-jsx-runtime 2.3.7`, `hast-util-to-parse5 8.0.1`, `hast-util-to-text 4.0.3`, `hast-util-whitespace 3.0.0`, `hastscript 9.0.3`, `hono 4.13.18`, `html-url-attributes 3.0.1`, `html-void-elements 3.0.0`, `http-proxy-agent 9.1.0`, `https-proxy-agent 7.0.6`, `https-proxy-agent 9.1.0`, `inline-style-parser 0.2.9`, `is-alphabetical 2.0.1`, `is-alphanumerical 2.0.1`, `is-decimal 2.0.1`, `is-hexadecimal 2.0.1`, `is-plain-obj 4.1.0`, `json-bigint 1.0.0`, `json-schema-to-ts 3.1.1`, `jwa 2.0.1`, `jws 4.0.1`, `katex 0.16.47`, `longest-streak 3.1.0`, `markdown-table 3.1.0`, `marked 18.2.0`, `mdast-util-find-and-replace 3.0.4`, `mdast-util-from-markdown 2.1.0`, `mdast-util-gfm 3.1.0`, `mdast-util-gfm-autolink-literal 2.1.0`, `mdast-util-gfm-footnote 2.1.0`, `mdast-util-gfm-strikethrough 2.0.1`, `mdast-util-gfm-table 2.0.1`, `mdast-util-gfm-task-list-item 2.0.1`, `mdast-util-math 3.0.0`, `mdast-util-mdx-expression 2.0.1`, `mdast-util-mdx-jsx 3.2.1`, `mdast-util-mdxjs-esm 2.0.1`, `mdast-util-phrasing 4.1.0`, `mdast-util-to-hast 13.2.1`, `mdast-util-to-markdown 2.2.3`, `mdast-util-to-string 4.0.0`, `micromark 4.0.3`, `micromark-core-commonmark 2.0.4`, `micromark-extension-gfm 3.0.0`, `micromark-extension-gfm-autolink-literal 2.1.0`, `micromark-extension-gfm-footnote 2.1.0`, `micromark-extension-gfm-strikethrough 2.1.0`, `micromark-extension-gfm-table 2.1.2`, `micromark-extension-gfm-tagfilter 2.0.0`, `micromark-extension-gfm-task-list-item 2.1.0`, `micromark-extension-math 3.1.0`, `micromark-factory-destination 2.0.1`, `micromark-factory-label 2.0.1`, `micromark-factory-space 2.1.0`, `micromark-factory-title 2.0.1`, `micromark-factory-whitespace 2.0.1`, `micromark-util-character 2.1.1`, `micromark-util-chunked 2.0.1`, `micromark-util-classify-character 2.0.1`, `micromark-util-combine-extensions 2.0.1`, `micromark-util-decode-numeric-character-reference 2.0.2`, `micromark-util-decode-string 2.0.1`, `micromark-util-edit-map 1.0.0`, `micromark-util-encode 2.0.1`, `micromark-util-html-tag-name 2.0.1`, `micromark-util-normalize-identifier 2.0.1`, `micromark-util-resolve-all 2.0.1`, `micromark-util-sanitize-uri 2.0.1`, `micromark-util-subtokenize 2.1.0`, `micromark-util-symbol 2.0.1`, `micromark-util-types 2.0.3`, `ms 2.1.3`, `node-domexception 1.0.0`, `node-fetch 3.3.2`, `p-retry 4.6.2`, `parse-entities 4.0.2`, `parse5 8.1.1`, `partial-json 0.1.7`, `property-information 7.2.0`, `proxy-agent-negotiate 1.1.0`, `quickjs-wasi 3.6.2`, `react 19.3.1`, `react-dom 19.3.1`, `rehype-harden 1.1.9`, `rehype-katex 7.0.1`, `rehype-raw 7.0.0`, `rehype-sanitize 6.0.0`, `remark-gfm 4.0.1`, `remark-math 6.0.0`, `remark-parse 11.0.0`, `remark-rehype 11.1.2`, `remark-stringify 11.0.0`, `retry 0.13.1`, `safe-buffer 5.2.1`, `scheduler 0.28.0`, `space-separated-tokens 2.0.2`, `standardwebhooks 1.1.1`, `stringify-entities 4.0.4`, `style-to-object 2.0.2`, `tailwind-merge 3.7.0`, `trim-lines 3.0.1`, `trough 2.2.0`, `ts-algebra 2.0.0`, `undici-types 8.9.0`, `unified 11.0.5`, `unist-util-is 6.0.1`, `unist-util-position 5.0.0`, `unist-util-remove-position 5.0.0`, `unist-util-stringify-position 4.0.0`, `unist-util-visit 5.2.0`, `unist-util-visit-parents 6.1.0`, `vfile 6.0.3`, `vfile-location 5.0.4`, `vfile-message 4.0.4`, `web-namespaces 2.0.1`, `web-streams-polyfill 3.3.3`, `ws 8.22.2`, `zod 4.6.7`, `zwitch 2.0.4`

### Apache-2.0 (39 packages)

`@aws-sdk/client-bedrock-runtime 3.1127.0`, `@aws-sdk/core 3.981.0`, `@aws-sdk/credential-provider-env 3.972.84`, `@aws-sdk/credential-provider-http 3.972.86`, `@aws-sdk/credential-provider-ini 3.973.29`, `@aws-sdk/credential-provider-login 3.972.91`, `@aws-sdk/credential-provider-node 3.972.96`, `@aws-sdk/credential-provider-process 3.972.84`, `@aws-sdk/credential-provider-sso 3.973.28`, `@aws-sdk/credential-provider-web-identity 3.972.90`, `@aws-sdk/eventstream-handler-node 3.972.42`, `@aws-sdk/middleware-eventstream 3.972.38`, `@aws-sdk/middleware-websocket 3.972.66`, `@aws-sdk/nested-clients 3.998.3`, `@aws-sdk/signature-v4-multi-region 3.996.52`, `@aws-sdk/token-providers 3.1127.0`, `@aws-sdk/token-providers 3.1166.0`, `@aws-sdk/types 3.975.1`, `@aws-sdk/xml-builder 3.972.43`, `@aws/lambda-invoke-store 0.3.0`, `@google/genai 2.21.0`, `@silvia-odwyer/photon 0.3.3`, `@smithy/core 3.40.0`, `@smithy/credential-provider-imds 4.5.2`, `@smithy/fetch-http-handler 5.8.1`, `@smithy/node-http-handler 4.12.1`, `@smithy/node-http-handler 4.14.2`, `@smithy/signature-v4 5.7.5`, `@smithy/types 4.20.0`, `@streamdown/math 1.0.3`, `ecdsa-sig-formatter 1.0.11`, `gaxios 7.3.1`, `gcp-metadata 8.1.2`, `google-auth-library 10.9.1`, `google-logging-utils 1.1.3`, `long 5.3.2`, `openai 7.19.0`, `remend 1.4.0`, `streamdown 2.7.1`

### BSD-3-Clause (12 packages)

`@protobufjs/aspromise 1.1.2`, `@protobufjs/base64 1.1.2`, `@protobufjs/codegen 2.0.5`, `@protobufjs/eventemitter 1.1.1`, `@protobufjs/fetch 1.1.1`, `@protobufjs/float 1.0.2`, `@protobufjs/path 1.1.2`, `@protobufjs/pool 1.1.0`, `@protobufjs/utf8 1.1.2`, `buffer-equal-constant-time 1.0.1`, `diff 8.0.4`, `protobufjs 7.6.6`

### ISC (2 packages)

`@ungap/structured-clone 1.4.0`, `hast-util-from-dom 5.0.1`

### Unlicense (1 packages)

`fast-sha256 1.3.0`

### 0BSD (1 packages)

`tslib 2.9.1`

### BSD-2-Clause (1 packages)

`entities 9.0.0`
