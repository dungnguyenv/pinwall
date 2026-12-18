# Contributing to Pinwall

Thank you for wanting to change Pinwall. This page is what you need to build it, test it and send
a change. To report a security problem, do not open an issue: follow [SECURITY.md](SECURITY.md).

## Set up

Pinwall is a TypeScript monorepo that uses pnpm workspaces: the server (`apps/server`, Node.js and
Hono), the web app (`apps/web`, React and Vite), shared code and the page annotator (`packages/`),
the release tooling (`tools/`) and the end-to-end suites (`e2e/`).

You need Node.js 24, and Docker for the integration and acceptance tests. pnpm comes with Node
through corepack:

```sh
corepack enable
pnpm install
```

## Check your change

Run what fits the change while you work, and run the first three before you send it:

```sh
pnpm lint          # Biome: formatting and lint rules
pnpm typecheck     # TypeScript, strict, for every package and the end-to-end suites
pnpm test          # unit tests of every package, with Vitest
```

`pnpm format` fixes what Biome can fix. The heavier suites:

```sh
pnpm test:integration   # starts PostgreSQL and an S3-compatible store with Docker, then runs pnpm test against them
pnpm test:e2e           # Playwright, in a browser, against a real server; run `pnpm exec playwright install chromium firefox` once
pnpm test:acceptance    # builds the image and checks the acceptance list of the design, end to end
```

[docs/acceptance.md](docs/acceptance.md) says which suite proves each acceptance item, and holds the
checks that are done by hand, such as signing in through a real identity provider.

Write the test first, watch it fail for the reason you expect, then make it pass. A test should
check what the code does, not what a mock returns. A change to the Helm chart needs
`pnpm chart:check`, which uses `helm` and `kubeconform`.

## Configuration changes

Every setting is an environment variable, described once in `apps/server/src/config/catalog.ts`.
`docs/configuration.md` is generated from that catalog, so after you add, change or remove a setting,
regenerate it and commit the result:

```sh
pnpm docs:config
```

A test fails when the catalog, the code that reads the settings and the generated page disagree.
Another test checks the links, the anchors and every `PINWALL_` name in the documents, so use real
setting names when you write about them.

## Translations

The web app can show its pages in other languages; English is the original. A translation is one
JSON file beside the English one, `packages/shared/src/i18n/en.json`, named by the language's
[BCP 47 tag](https://www.w3.org/International/articles/language-tags/): `zh-CN.json` for Chinese
as written in mainland China, `pt-BR.json` for Brazilian Portuguese. Adding that file is all it
takes. The app finds it when it is built, starts in that language for every browser that asks for
it, and lists it under Settings → Profile → Language, where anyone can pick another.

**What to translate.** The file is one flat object of keys and strings, as en.json is. Translate
the keys that start with `web.`, and the few others the web app also shows, which
`packages/shared/src/i18n/translatable.ts` lists. Everything else in en.json stays English: API
errors, the descriptions agents read through MCP, the pages the server renders and the command
line. The documentation stays English too.

**A translation can be partial.** A key your file does not have, or leaves as `""`, shows in
English. So you can send a translation before it is complete, and it stays usable while Pinwall
gains strings, which show in English until someone translates them. To update a language, run the
check below: it lists every string the file does not have yet.

**Keep what the app fills in.** Copy these from the English string as they are, and move them
where your sentence needs them:

- placeholders such as `{{name}}` or `{{count}}`, with anything after a comma: `{{when, datetime}}`;
- tags such as `<code>…</code>`, around the words they mark;
- `$t(web.some.key)`, which puts another string in this one.

Dates, times, sizes and numbers that Pinwall formats follow the language by themselves, so there is
nothing to translate for them.

**Plurals.** English writes a counted string twice, `web.artifact.comments_one` ("{{count}}
comment") and `web.artifact.comments_other` ("{{count}} comments"). Write the forms your language
has, by the [CLDR plural rules](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html):
Chinese, Japanese and Vietnamese only `_other`; German `_one` and `_other`; French and Spanish
`_one`, `_many` and `_other`; Russian and Polish `_one`, `_few`, `_many` and `_other`. Any form
may say `{{count}}`, even where English does not. A `_zero` form is also used for a count of 0.

**Check it.** Run:

```sh
pnpm i18n:check
```

It fails, and CI with it, when a file is not valid JSON, has a value that is not a string or a key
written twice, is not named by a language tag written the canonical way (`zh-CN`, not `zh-cn`),
has a key English does not have or that stays English, has a plural form the language does not
use, or changes the placeholders, tags or `$t()` of a string. It also lists the strings still
missing, with a count.
To see your language on the pages, run Pinwall from your checkout (`docker build -t pinwall:local .`
then `docker run -v pinwall-local:/data -p 8080:8080 pinwall:local`) and choose it in Settings.

Pinwall's layout has not been checked for right-to-left scripts such as Arabic or Hebrew yet; open
an issue before you start one.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/): a type, an optional scope and a
short summary in the imperative, such as `fix(server): refuse anchor pages with dot segments` or
`docs: explain content domains`. Keep a commit to one change that builds and passes its tests, and
say why in the body when the reason is not obvious. Add changes that users will notice under
`## Unreleased` in [CHANGELOG.md](CHANGELOG.md), creating the section when needed.

## Release versions

Pinwall follows [Semantic Versioning](https://semver.org/). Each full release asks the people who
run Pinwall to read its changelog, take a backup and upgrade, so full releases come on a steady
schedule and carry a set of changes. Pre-releases let anyone try a change as soon as it merges.

- **Minor (`1.10.x` → `1.11.0`): about every four weeks.** A feature merges into the default
  branch and waits under `## Unreleased` for the next minor release. A release that changes the
  database schema is always a minor release, never a patch.
- **Patch (`1.11.0` → `1.11.1`): when fixes are ready.** Backward-compatible fixes to existing
  behavior, including UI, accessibility and translation fixes. Group routine fixes. Ship a
  regression or security fix as soon as it is verified. When the default branch already holds new
  features, ship the fix from `release/1.11` instead.
- **Major (`1.x.y` → `2.0.0`): only for a change that breaks a supported interface.** These are
  the REST API under `/api/v1`, the MCP tools, the `PINWALL_*` settings, the Helm chart's values,
  the `pinwall` command line, and upgrading a database or restoring a backup of an earlier 1.x
  release. Explain the impact and the upgrade steps in the changelog.
- **Pre-release (`1.11.0-beta.1`, `1.11.0-beta.2`, then `1.11.0-rc.1`): whenever a change should
  be tried.** For example, run one on a staging instance, or point the person who opened an issue
  to it. A pre-release gets its own image and chart, and the GitHub release is marked as a
  pre-release. It does not move the `latest`, `1` or `1.11` image tags, and the install commands
  in the docs keep naming the newest full release. Cut an `rc` a few days before a minor release,
  once nothing more is meant to go in.

To prepare a release, set every version with `pnpm release:bump <version>`, such as
`pnpm release:bump 1.11.0-beta.1`. For a full release it also sets the version that the install
commands and the Compose examples name. Then write the changelog:

- **A pre-release** needs no changelog edit: its notes are the `## Unreleased` section, unless you
  add a `## 1.11.0-beta.1` section of its own.
- **A full release** needs a `## 1.11.0` section. Move only the entries that are shipping from
  `## Unreleased` into it, and leave the rest for a later release.

Commit as `chore: release <version>`. When that commit is on the default branch (or on
`release/<major>.<minor>` for a patch to an older line), push the tag `v<version>`. The release
workflow checks the tag against the repository before it builds anything.

When a change ships first in a pre-release, say so on its issue, for example "in 1.11.0-beta.2,
and in 1.11.0 when it is released".

## Original work only

Write your own code, tests, documentation and text. Do not copy from another project, whether it is
a repository, a gist or a blog, and not even lightly edited, because Pinwall can only be offered
under its license when everything in it is the contributors' own work. Learn from standards and from
the documentation of the libraries you use, then write it yourself. Using a library through its
public API is fine.

## Licenses of dependencies

Pinwall is licensed under the Apache License 2.0, and what ships in the image has to be compatible
with it. `pnpm licenses:check` reads which packages end up in the server bundle, the web app, the
annotator, the PDF viewer and the image's `node_modules`, and fails for any package whose license
is not one of:

`MIT`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `0BSD`, `BlueOak-1.0.0`, `CC0-1.0`,
`Unlicense`, `Unicode-3.0`, `Unicode-DFS-2016`, `Python-2.0` and `PSF-2.0`.

A package that only builds or tests Pinwall may also use `MPL-2.0`. GPL, LGPL, AGPL, SSPL, BUSL and
packages without a license are not accepted. Check a dependency's license before you add it. A
package outside the list can come in only through an entry, with a reason, in
`tools/license-exceptions.json`, which a maintainer has to agree to. The files the PDF viewer copies
from `pdfjs-dist` that have licenses of their own (character maps, fonts, image decoders) are listed
with their license in `packages/pdf-viewer/build.mjs`; each of those has to be on the list too, and
a file of the package that is not listed is not copied. The `THIRD_PARTY_NOTICES` file that ships
with the image and with each release is generated by `pnpm licenses:notices`.

## License of your contribution

Unless you say otherwise, a contribution you submit for inclusion in Pinwall is licensed under the
Apache License 2.0, like the rest of the project, as section 5 of the license provides.
