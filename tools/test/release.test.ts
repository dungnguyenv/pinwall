import { execFile } from 'node:child_process';
import { cp, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import {
  bumpVersion,
  checkVersions,
  imageTags,
  main,
  releaseNotes,
  releaseVersion,
  setChartRelease,
} from '../src/release.ts';
import { makeRoot, write } from './helpers.ts';

const run = promisify(execFile);

const ROOT = resolve(import.meta.dirname, '..', '..');
const REAL_CHART = join(ROOT, 'deploy/helm/pinwall');
const DIGEST = `sha256:${'0123456789abcdef'.repeat(4)}`;

const CHANGELOG = `# Changelog

Every release, newest first.

## 1.1.0-rc.1

### Added

- Something not released yet.

## 1.0.0

### Added

- **Publishing.** The first entry.
- The second entry.

### Fixed

- A fix.

## 0.9.0

- An older entry.
`;

/**
 * A repository with every version at `version` and a changelog with a section for it:
 * pnpm-workspace.yaml, the root and workspace package.json files, and a small chart.
 */
async function makeRepo(version = '1.0.0'): Promise<string> {
  const root = await makeRoot();
  await write(
    join(root, 'pnpm-workspace.yaml'),
    'packages:\n  - apps/*\n  - packages/*\n  - tools\n',
  );
  await write(join(root, 'package.json'), { name: 'pinwall', version });
  for (const dir of ['apps/server', 'apps/web', 'packages/shared', 'tools']) {
    await write(join(root, dir, 'package.json'), { name: `@pinwall/${dir}`, version });
  }
  await write(
    join(root, 'deploy/helm/pinwall/Chart.yaml'),
    `apiVersion: v2\nname: pinwall\n# The release sets both.\nversion: ${version}\nappVersion: "${version}"\n`,
  );
  await write(
    join(root, 'deploy/helm/pinwall/values.yaml'),
    'image:\n  repository: ghcr.io/dungnguyenv/pinwall\n  # The image digest.\n  digest: ""\n',
  );
  await write(join(root, 'CHANGELOG.md'), CHANGELOG);
  const install = (v: string) =>
    `helm install pinwall oci://ghcr.io/dungnguyenv/charts/pinwall --version ${v} \\\n`;
  await write(join(root, 'README.md'), `# Pinwall\n\n${install(version)}`);
  await write(
    join(root, 'deploy/helm/pinwall/README.md'),
    `${install(version)}\nhelm upgrade pinwall oci://ghcr.io/dungnguyenv/charts/pinwall --version <new version>\n`,
  );
  for (const file of ['docker-compose.yml', 'docker-compose.postgres-s3.yml']) {
    await write(
      join(root, 'deploy/compose', file),
      `services:\n  pinwall:\n    image: \${PINWALL_IMAGE:-ghcr.io/dungnguyenv/pinwall:${version}}\n`,
    );
  }
  return root;
}

/** The lines of `after` that differ from `before`, as [line number, old line, new line]. */
function changedLines(before: string, after: string): [number, string, string][] {
  const old = before.split('\n');
  const now = after.split('\n');
  expect(now).toHaveLength(old.length);
  return old.flatMap((line, i): [number, string, string][] =>
    line === now[i] ? [] : [[i, line, now[i] ?? '']],
  );
}

/** Runs `main` with the console silenced, and returns the exit code and what it printed. */
function runMain(argv: string[], root?: string) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const code = main(argv, root);
    return {
      code,
      out: log.mock.calls.map((call) => call.join(' ')).join('\n'),
      err: error.mock.calls.map((call) => call.join(' ')).join('\n'),
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

describe('releaseVersion', () => {
  test.each([
    ['v1.0.0', '1.0.0'],
    ['v1.1.0-rc.1', '1.1.0-rc.1'],
    ['v10.20.30', '10.20.30'],
    ['v2.0.0-beta.2.x-y', '2.0.0-beta.2.x-y'],
  ])('%s is version %s', (tag, version) => {
    expect(releaseVersion(tag)).toBe(version);
  });

  test.each([
    '1.0.0',
    'v1',
    'vx',
    'v1.0',
    'v01.0.0',
    'v1.0.0-',
    'v1.0.0-rc.01',
    'v1.0.0+build.5',
    'V1.0.0',
    'refs/tags/v1.0.0',
    ' v1.0.0',
    'v1.0.0\n',
    '',
  ])('%j is not a release tag', (tag) => {
    expect(() => releaseVersion(tag)).toThrow('not a release tag');
  });
});

describe('checkVersions', () => {
  test('a repository where everything says the version has no problem', async () => {
    expect(checkVersions(await makeRepo('1.0.0'), '1.0.0')).toEqual([]);
  });

  test('one package.json with another version is the one problem, by name', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'apps/web/package.json'), { name: '@pinwall/web', version: '0.9.0' });
    expect(checkVersions(root, '1.0.0')).toEqual([
      'apps/web/package.json: version is 0.9.0, but the tag is for 1.0.0',
    ]);
  });

  test('every file is named when the tag is for another version', async () => {
    const problems = checkVersions(await makeRepo('1.0.0'), '1.0.1');
    expect(problems).toEqual([
      'package.json: version is 1.0.0, but the tag is for 1.0.1',
      'apps/server/package.json: version is 1.0.0, but the tag is for 1.0.1',
      'apps/web/package.json: version is 1.0.0, but the tag is for 1.0.1',
      'packages/shared/package.json: version is 1.0.0, but the tag is for 1.0.1',
      'tools/package.json: version is 1.0.0, but the tag is for 1.0.1',
      'deploy/helm/pinwall/Chart.yaml: version is 1.0.0, but the tag is for 1.0.1',
      'deploy/helm/pinwall/Chart.yaml: appVersion is 1.0.0, but the tag is for 1.0.1',
      'README.md: helm install --version is 1.0.0, but the tag is for 1.0.1',
      'deploy/helm/pinwall/README.md: helm install --version is 1.0.0, but the tag is for 1.0.1',
      'deploy/compose/docker-compose.yml: image tag is 1.0.0, but the tag is for 1.0.1',
      'deploy/compose/docker-compose.postgres-s3.yml: image tag is 1.0.0, but the tag is for 1.0.1',
    ]);
  });

  test('the install commands and the Compose examples name the version too', async () => {
    const root = await makeRepo('1.0.0');
    await write(
      join(root, 'README.md'),
      'helm install pinwall oci://ghcr.io/dungnguyenv/charts/pinwall --version 1.0.0 \\\n' +
        'helm install pinwall oci://ghcr.io/dungnguyenv/charts/pinwall --version 0.9.0 \\\n',
    );
    await write(
      join(root, 'deploy/compose/docker-compose.yml'),
      'services:\n  pinwall:\n    image: ghcr.io/dungnguyenv/pinwall:1.0.0-rc.1\n',
    );
    // A placeholder is not a version.
    await write(
      join(root, 'deploy/helm/pinwall/README.md'),
      'helm install pinwall oci://ghcr.io/dungnguyenv/charts/pinwall --version <version>\n',
    );
    expect(checkVersions(root, '1.0.0')).toEqual([
      'README.md: helm install --version is 0.9.0, but the tag is for 1.0.0',
      'deploy/helm/pinwall/README.md: no helm install --version, but the tag is for 1.0.0',
      'deploy/compose/docker-compose.yml: image tag is 1.0.0-rc.1, but the tag is for 1.0.0',
    ]);
  });

  test('the chart version and appVersion are checked apart, and a missing version counts', async () => {
    const root = await makeRepo('1.0.0');
    await write(
      join(root, 'deploy/helm/pinwall/Chart.yaml'),
      'apiVersion: v2\nname: pinwall\nversion: 1.0.0\n',
    );
    await write(join(root, 'packages/shared/package.json'), { name: '@pinwall/shared' });
    expect(checkVersions(root, '1.0.0')).toEqual([
      'packages/shared/package.json: no version, but the tag is for 1.0.0',
      'deploy/helm/pinwall/Chart.yaml: no appVersion, but the tag is for 1.0.0',
    ]);
  });

  test('a version YAML reads as a number is not the release version', async () => {
    const root = await makeRepo('1.0.0');
    await write(
      join(root, 'deploy/helm/pinwall/Chart.yaml'),
      'apiVersion: v2\nname: pinwall\nversion: 1.0\nappVersion: "1.0.0"\n',
    );
    expect(checkVersions(root, '1.0.0')).toEqual([
      'deploy/helm/pinwall/Chart.yaml: version is 1, but the tag is for 1.0.0',
    ]);
  });

  test('a folder under a workspace pattern without package.json is not a package', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'apps/notes/README.md'), 'not a package');
    expect(checkVersions(root, '1.0.0')).toEqual([]);
  });

  test('every version in this repository is the root package.json version', async () => {
    const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    expect(checkVersions(ROOT, version)).toEqual([]);
  });

  test('for a pre-release, the install commands and examples keep the newest full release', async () => {
    const root = await makeRepo('1.0.0');
    bumpVersion(root, '1.1.0-beta.1');
    expect(checkVersions(root, '1.1.0-beta.1')).toEqual([]);
    // The packages and the chart are still held to the pre-release.
    await write(join(root, 'apps/web/package.json'), { name: '@pinwall/web', version: '1.0.0' });
    expect(checkVersions(root, '1.1.0-beta.1')).toEqual([
      'apps/web/package.json: version is 1.0.0, but the tag is for 1.1.0-beta.1',
    ]);
  });

  test('for a pre-release, an install command or example that names a pre-release is a problem', async () => {
    const root = await makeRepo('1.0.0');
    bumpVersion(root, '1.1.0-beta.1');
    await write(
      join(root, 'deploy/compose/docker-compose.yml'),
      'services:\n  pinwall:\n    image: ghcr.io/dungnguyenv/pinwall:1.1.0-beta.1\n',
    );
    expect(checkVersions(root, '1.1.0-beta.1')).toEqual([
      'deploy/compose/docker-compose.yml: image tag is 1.1.0-beta.1, a pre-release: it should name the newest full release',
    ]);
  });
});

describe('bumpVersion', () => {
  /** Every file `bumpVersion` may write, by path, as it is now. */
  async function snapshot(root: string): Promise<Record<string, string>> {
    const files = [
      'package.json',
      'apps/server/package.json',
      'apps/web/package.json',
      'packages/shared/package.json',
      'tools/package.json',
      'deploy/helm/pinwall/Chart.yaml',
      'deploy/helm/pinwall/values.yaml',
      'README.md',
      'deploy/helm/pinwall/README.md',
      'deploy/compose/docker-compose.yml',
      'deploy/compose/docker-compose.postgres-s3.yml',
      'CHANGELOG.md',
    ];
    const texts = await Promise.all(files.map((file) => readFile(join(root, file), 'utf8')));
    return Object.fromEntries(files.map((file, i) => [file, texts[i] ?? '']));
  }

  test('a full release sets every version that check reads, and nothing else', async () => {
    const root = await makeRepo('1.0.0');
    const before = await snapshot(root);

    const written = bumpVersion(root, '1.1.0');

    expect(checkVersions(root, '1.1.0')).toEqual([]);
    const after = await snapshot(root);
    const untouched = ['CHANGELOG.md', 'deploy/helm/pinwall/values.yaml'];
    expect(written.sort()).toEqual(
      Object.keys(before)
        .filter((file) => !untouched.includes(file))
        .sort(),
    );
    for (const file of Object.keys(before)) {
      // Only the version changes: each file is otherwise as it was, byte for byte.
      const expected = untouched.includes(file)
        ? before[file]
        : before[file]?.replaceAll('1.0.0', '1.1.0');
      expect(after[file], file).toBe(expected);
    }
    // The placeholder in the chart's README stays a placeholder.
    expect(after['deploy/helm/pinwall/README.md']).toContain('--version <new version>');
  });

  test('a pre-release leaves the install commands and examples on the full release', async () => {
    const root = await makeRepo('1.0.0');
    const written = bumpVersion(root, '1.1.0-beta.1');
    expect(written).toEqual([
      'package.json',
      'apps/server/package.json',
      'apps/web/package.json',
      'packages/shared/package.json',
      'tools/package.json',
      'deploy/helm/pinwall/Chart.yaml',
    ]);
    expect(await readFile(join(root, 'README.md'), 'utf8')).toContain('--version 1.0.0 ');
    expect(parse(await readFile(join(root, 'deploy/helm/pinwall/Chart.yaml'), 'utf8'))).toEqual(
      expect.objectContaining({ version: '1.1.0-beta.1', appVersion: '1.1.0-beta.1' }),
    );
  });

  test('a package.json keeps its layout', async () => {
    const root = await makeRepo('1.0.0');
    const text = '{\n  "name": "pinwall",\n  "version": "1.0.0",\n  "private": true\n}\n';
    await write(join(root, 'package.json'), text);
    bumpVersion(root, '1.0.1');
    expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(text.replace('1.0.0', '1.0.1'));
  });

  test('a problem in one file leaves every file as it was', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'tools/package.json'), { name: '@pinwall/tools' });
    const before = await snapshot(root);
    expect(() => bumpVersion(root, '1.1.0')).toThrow('tools/package.json has no "version" to set');
    expect(await snapshot(root)).toEqual(before);
  });

  test('a package.json whose first "version" is not its own is refused', async () => {
    const root = await makeRepo('1.0.0');
    await write(
      join(root, 'apps/web/package.json'),
      '{"engines": {"version": "24"}, "version": "1.0.0"}',
    );
    expect(() => bumpVersion(root, '1.1.0')).toThrow(
      `apps/web/package.json: its first "version" is not the package's own`,
    );
  });

  test.each(['v1.1.0', '1.1', '1.1.0+build'])('%j is refused as a version', async (version) => {
    expect(() => bumpVersion(ROOT, version)).toThrow('not a release version');
  });
});

describe('imageTags', () => {
  test('the first release gets its version, <major>.<minor>, <major> and latest', () => {
    expect(imageTags('1.0.0', ['v1.0.0'])).toEqual(['1.0.0', '1.0', '1', 'latest']);
  });

  test('a newer release moves every alias', () => {
    expect(imageTags('1.1.0', ['v1.0.0', 'v1.0.1', 'v1.1.0'])).toEqual([
      '1.1.0',
      '1.1',
      '1',
      'latest',
    ]);
  });

  test('a patch for an older line moves only its own <major>.<minor>', () => {
    expect(imageTags('1.0.5', ['v1.0.4', 'v1.1.0', 'v1.0.5'])).toEqual(['1.0.5', '1.0']);
  });

  test('a release in an older major moves its <major>.<minor> and <major>, not latest', () => {
    expect(imageTags('1.2.0', ['v1.1.0', 'v2.0.0', 'v1.2.0'])).toEqual(['1.2.0', '1.2', '1']);
  });

  test('versions compare by number, not as text', () => {
    expect(imageTags('1.9.1', ['v1.10.0', 'v1.9.1'])).toEqual(['1.9.1', '1.9']);
    expect(imageTags('1.10.0', ['v1.9.1', 'v1.10.0'])).toEqual(['1.10.0', '1.10', '1', 'latest']);
    expect(imageTags('2.0.0', ['v10.0.0', 'v2.0.0'])).toEqual(['2.0.0', '2.0', '2']);
  });

  test('a pre-release gets its own tag only', () => {
    expect(imageTags('1.1.0-rc.1', ['v1.0.0', 'v1.1.0-rc.1'])).toEqual(['1.1.0-rc.1']);
  });

  test('pre-releases and tags that are no release do not hold an alias back', () => {
    const tags = ['v1.0.0', 'v1.1.0-rc.1', 'v2.0', 'v9.9.9.9', 'release-3.0.0', 'v1.0.1'];
    expect(imageTags('1.0.1', tags)).toEqual(['1.0.1', '1.0', '1', 'latest']);
  });

  test('running a release again moves its aliases again', () => {
    expect(imageTags('1.1.0', ['v1.0.0', 'v1.1.0'])).toEqual(['1.1.0', '1.1', '1', 'latest']);
  });

  test.each(['v1.0.0', '1.0', ''])('%j is refused as a version', (version) => {
    expect(() => imageTags(version, [])).toThrow('not a release version');
  });
});

describe('releaseNotes', () => {
  test("the version's section, from its heading to the next release heading", () => {
    const notes = releaseNotes(CHANGELOG, '1.0.0', { digest: DIGEST });
    expect(notes.startsWith('### Added\n\n- **Publishing.** The first entry.\n')).toBe(true);
    expect(notes).toContain('### Fixed\n\n- A fix.\n');
    expect(notes).not.toContain('An older entry');
    expect(notes).not.toContain('Something not released yet');
    expect(notes).not.toContain('## 0.9.0');
  });

  test('the last section runs to the end of the changelog', () => {
    const notes = releaseNotes(CHANGELOG, '0.9.0', { digest: DIGEST });
    expect(notes.startsWith('- An older entry.\n')).toBe(true);
  });

  test('a heading may carry a date after the version', () => {
    const notes = releaseNotes('## 1.0.0 - 2026-11-20\n\n- Entry.\n', '1.0.0', { digest: DIGEST });
    expect(notes.startsWith('- Entry.\n')).toBe(true);
  });

  test('a changelog without the version throws', () => {
    expect(() => releaseNotes(CHANGELOG, '2.0.0', { digest: DIGEST })).toThrow(
      'CHANGELOG.md has no "## 2.0.0" section',
    );
  });

  test('a pre-release section is not the section of its release', () => {
    const changelog = '## 1.1.0-rc.1\n\n- Entry.\n';
    expect(() => releaseNotes(changelog, '1.1.0', { digest: DIGEST })).toThrow(
      'no "## 1.1.0" section',
    );
  });

  const WITH_UNRELEASED = `# Changelog\n\n## Unreleased\n\n### Added\n\n- Coming soon.\n\n${CHANGELOG.slice(CHANGELOG.indexOf('## 1.1.0-rc.1'))}`;

  test('a pre-release without a section of its own takes the Unreleased section', () => {
    const notes = releaseNotes(WITH_UNRELEASED, '1.1.0-beta.1', { digest: DIGEST });
    expect(notes).toContain('### Added\n\n- Coming soon.\n');
    expect(notes).not.toContain('Something not released yet');
    expect(notes).not.toContain('The first entry');
  });

  test("a pre-release's own section comes before the Unreleased section", () => {
    const notes = releaseNotes(WITH_UNRELEASED, '1.1.0-rc.1', { digest: DIGEST });
    expect(notes).toContain('- Something not released yet.\n');
    expect(notes).not.toContain('Coming soon');
  });

  test('a pre-release says what it is, first; a full release does not', () => {
    const notes = releaseNotes(WITH_UNRELEASED, '1.1.0-beta.1', { digest: DIGEST });
    expect(notes.startsWith('**A pre-release of Pinwall 1.1.0**, for trying what is coming.')).toBe(
      true,
    );
    expect(releaseNotes(CHANGELOG, '1.0.0', { digest: DIGEST })).not.toContain('pre-release');
  });

  test('a full release never takes the Unreleased section', () => {
    expect(() => releaseNotes(WITH_UNRELEASED, '1.2.0', { digest: DIGEST })).toThrow(
      'CHANGELOG.md has no "## 1.2.0" section',
    );
  });

  test('a pre-release with neither section, or an empty Unreleased section, throws', () => {
    expect(() => releaseNotes(CHANGELOG, '1.2.0-beta.1', { digest: DIGEST })).toThrow(
      'CHANGELOG.md has no "## 1.2.0-beta.1" or "## Unreleased" section',
    );
    expect(() =>
      releaseNotes('## Unreleased\n\n## 1.0.0\n\n- Entry.\n', '1.1.0-beta.1', { digest: DIGEST }),
    ).toThrow('The "## Unreleased" section of CHANGELOG.md is empty');
  });

  test.each(['v1.0.0', '1.0', '1.0.0+build', '1.0.0|0.9.0'])(
    '%j is refused as a version',
    (version) => {
      expect(() => releaseNotes(CHANGELOG, version, { digest: DIGEST })).toThrow(
        'not a release version',
      );
    },
  );

  test('an empty section throws', () => {
    const changelog = '# Changelog\n\n## 1.0.0\n\n  \n## 0.9.0\n\n- Entry.\n';
    expect(() => releaseNotes(changelog, '1.0.0', { digest: DIGEST })).toThrow(
      'The "## 1.0.0" section of CHANGELOG.md is empty',
    );
  });

  test('the image by digest and the chart install command', () => {
    const notes = releaseNotes(CHANGELOG, '1.0.0', { digest: DIGEST });
    expect(notes).toContain('### Image');
    expect(notes).toContain(`ghcr.io/dungnguyenv/pinwall@${DIGEST}`);
    expect(notes).toContain(
      'helm install pinwall oci://ghcr.io/dungnguyenv/charts/pinwall --version 1.0.0 \\\n',
    );
  });

  test("SECURITY.md's verify commands, for this digest and this release", async () => {
    const security = await readFile(join(ROOT, 'SECURITY.md'), 'utf8');
    const blocks = [...security.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1] ?? '');
    const cosign = blocks.find((block) => block.startsWith('cosign verify '));
    const gh = blocks.find((block) => block.startsWith('gh attestation verify '));
    expect(cosign).toBeDefined();
    expect(gh).toBeDefined();

    const notes = releaseNotes(CHANGELOG, '1.0.0', { digest: DIGEST });
    for (const command of [cosign, gh]) {
      expect(command).toContain('@sha256:<digest>');
      const filled = command
        ?.replaceAll('sha256:<digest>', DIGEST)
        .replaceAll('<version>', '1.0.0');
      expect(notes).toContain(filled);
    }
  });

  test("the SBOM of each platform's image is attached", () => {
    const notes = releaseNotes(CHANGELOG, '1.0.0', { digest: DIGEST });
    expect(notes).toContain('`pinwall-1.0.0-linux-amd64.spdx.json`');
    expect(notes).toContain('`pinwall-1.0.0-linux-arm64.spdx.json`');
  });

  test("the cosign check accepts this release's own signing identity only", () => {
    const notes = releaseNotes(CHANGELOG, '1.0.0', { digest: DIGEST });
    expect(notes).toContain(
      '  --certificate-identity https://github.com/dungnguyenv/pinwall/.github/workflows/release.yml@refs/tags/v1.0.0 \\\n',
    );
    expect(notes).not.toContain('--certificate-identity-regexp');
  });

  test.each(['', 'latest', 'sha256:abc', `sha256:${'A'.repeat(64)}`, `sha512:${'a'.repeat(64)}`])(
    'the digest %j is refused',
    (digest) => {
      expect(() => releaseNotes(CHANGELOG, '1.0.0', { digest })).toThrow('not an image digest');
    },
  );
});

describe("SECURITY.md's identity pattern for any release", () => {
  async function pattern(): Promise<RegExp> {
    const security = await readFile(join(ROOT, 'SECURITY.md'), 'utf8');
    const quoted = /--certificate-identity-regexp '([^']+)'/.exec(security)?.[1];
    expect(quoted).toBeDefined();
    return new RegExp(quoted ?? '');
  }

  const WORKFLOW = 'https://github.com/dungnguyenv/pinwall/.github/workflows/release.yml';

  test.each(['v1.0.0', 'v1.1.0-rc.1', 'v10.20.30'])(
    'accepts the release workflow on the tag %s',
    async (tag) => {
      expect((await pattern()).test(`${WORKFLOW}@refs/tags/${tag}`)).toBe(true);
    },
  );

  test.each([
    `${WORKFLOW}@refs/tags/vnext`,
    `${WORKFLOW}@refs/tags/v1.0.0/x`,
    `${WORKFLOW}@refs/tags/v1.0`,
    `${WORKFLOW}@refs/heads/v1.0.0`,
    'https://github.com/dungnguyenv/pinwall/.github/workflows/ci.yml@refs/tags/v1.0.0',
    'https://github.com/dungnguyenv/pinwall-fork/.github/workflows/release.yml@refs/tags/v1.0.0',
    'https://github.com/someone/pinwall/.github/workflows/release.yml@refs/tags/v1.0.0',
    `https://githubXcom/dungnguyenv/pinwall/.github/workflows/release.yml@refs/tags/v1.0.0`,
  ])('refuses %s', async (identity) => {
    expect((await pattern()).test(identity)).toBe(false);
  });
});

describe('setChartRelease', () => {
  async function chartCopy(): Promise<string> {
    const dir = join(await makeRoot(), 'pinwall');
    await cp(REAL_CHART, dir, { recursive: true });
    return dir;
  }

  test("sets the image digest, the version and appVersion, and keeps the files' comments", async () => {
    const dir = await chartCopy();
    const values = await readFile(join(dir, 'values.yaml'), 'utf8');
    const chart = await readFile(join(dir, 'Chart.yaml'), 'utf8');

    setChartRelease(dir, { version: '1.2.3-rc.1', digest: DIGEST });

    const newValues = await readFile(join(dir, 'values.yaml'), 'utf8');
    const newChart = await readFile(join(dir, 'Chart.yaml'), 'utf8');
    expect(parse(newValues).image.digest).toBe(DIGEST);
    expect(parse(newChart)).toMatchObject({ version: '1.2.3-rc.1', appVersion: '1.2.3-rc.1' });

    // Only the three values change; every comment and every other line stays as it was.
    const [digestLine, ...otherValueLines] = changedLines(values, newValues);
    expect(otherValueLines).toEqual([]);
    expect(digestLine?.[2]).toBe(`  digest: "${DIGEST}"`);
    const above = values.split('\n')[(digestLine?.[0] ?? 0) - 1];
    expect(above).toMatch(/^ {2}# /);
    expect(newValues.split('\n')[(digestLine?.[0] ?? 0) - 1]).toBe(above);
    expect(changedLines(chart, newChart).map(([, , line]) => line)).toEqual([
      'version: 1.2.3-rc.1',
      'appVersion: "1.2.3-rc.1"',
    ]);
  });

  test('a bad digest or version changes nothing', async () => {
    const dir = await chartCopy();
    const values = await readFile(join(dir, 'values.yaml'), 'utf8');
    const chart = await readFile(join(dir, 'Chart.yaml'), 'utf8');

    expect(() => setChartRelease(dir, { version: '1.0.0', digest: 'latest' })).toThrow(
      'not an image digest',
    );
    expect(() => setChartRelease(dir, { version: 'v1.0.0', digest: DIGEST })).toThrow(
      'not a release version',
    );
    expect(await readFile(join(dir, 'values.yaml'), 'utf8')).toBe(values);
    expect(await readFile(join(dir, 'Chart.yaml'), 'utf8')).toBe(chart);
  });

  test('values.yaml without image.digest is an error, not a new key', async () => {
    const dir = join(await makeRoot(), 'pinwall');
    await write(join(dir, 'Chart.yaml'), 'apiVersion: v2\nname: pinwall\nversion: 1.0.0\n');
    await write(join(dir, 'values.yaml'), 'image:\n  repository: ghcr.io/dungnguyenv/pinwall\n');
    expect(() => setChartRelease(dir, { version: '1.0.0', digest: DIGEST })).toThrow(
      'has no image.digest',
    );
  });
});

describe('the command line', () => {
  test('check passes when the tag, every version and the changelog agree', async () => {
    const result = runMain(['check', 'v1.0.0'], await makeRepo('1.0.0'));
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toContain('1.0.0');
  });

  test('check fails on a version that differs from the tag', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'tools/package.json'), { name: '@pinwall/tools', version: '0.9.0' });
    const result = runMain(['check', 'v1.0.0'], root);
    expect(result.code).toBe(1);
    expect(result.err).toContain('tools/package.json: version is 0.9.0, but the tag is for 1.0.0');
  });

  test('check fails when the changelog has no section for the version', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'CHANGELOG.md'), CHANGELOG.replace('## 1.0.0\n', '## 1.0.0-rc.2\n'));
    const result = runMain(['check', 'v1.0.0'], root);
    expect(result.code).toBe(1);
    expect(result.err).toContain('CHANGELOG.md has no "## 1.0.0" section');
  });

  test('check fails on a tag that is not a release tag', async () => {
    const result = runMain(['check', 'v1.0'], await makeRepo('1.0.0'));
    expect(result.code).toBe(1);
    expect(result.err).toContain('"v1.0" is not a release tag');
  });

  test('notes writes the notes to a path relative to the repository root', async () => {
    const root = await makeRepo('1.0.0');
    expect(runMain(['notes', 'v1.0.0', DIGEST, '--out', 'out/notes.md'], root).code).toBe(0);
    const notes = await readFile(join(root, 'out/notes.md'), 'utf8');
    expect(notes).toBe(releaseNotes(CHANGELOG, '1.0.0', { digest: DIGEST }));
  });

  test('chart sets the chart in deploy/helm/pinwall', async () => {
    const root = await makeRepo('1.0.0');
    expect(runMain(['chart', 'v1.1.0', DIGEST], root).code).toBe(0);
    const chartDir = join(root, 'deploy/helm/pinwall');
    expect(parse(await readFile(join(chartDir, 'values.yaml'), 'utf8')).image.digest).toBe(DIGEST);
    expect(parse(await readFile(join(chartDir, 'Chart.yaml'), 'utf8'))).toMatchObject({
      version: '1.1.0',
      appVersion: '1.1.0',
    });
  });

  test('outputs writes what the verify job hands on, from the tags of the repository', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'tags.txt'), 'v1.0.4\nv1.1.0\n\nv1.0.5\n');

    const result = runMain(['outputs', 'v1.0.5', 'tags.txt', '--out', 'out/outputs'], root);

    expect(result).toMatchObject({ code: 0, err: '' });
    expect(await readFile(join(root, 'out/outputs'), 'utf8')).toBe(
      [
        'version=1.0.5',
        'prerelease=false',
        'latest=false',
        'tags=ghcr.io/dungnguyenv/pinwall:1.0.5,ghcr.io/dungnguyenv/pinwall:1.0',
        '',
      ].join('\n'),
    );
  });

  test('outputs for a pre-release and for the newest release', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'tags.txt'), 'v1.0.0\nv1.1.0-rc.1\n');

    expect(runMain(['outputs', 'v1.1.0-rc.1', 'tags.txt', '--out', 'rc'], root).code).toBe(0);
    expect(await readFile(join(root, 'rc'), 'utf8')).toContain(
      'prerelease=true\nlatest=false\ntags=ghcr.io/dungnguyenv/pinwall:1.1.0-rc.1\n',
    );
    expect(runMain(['outputs', 'v1.0.0', 'tags.txt', '--out', 'full'], root).code).toBe(0);
    expect(await readFile(join(root, 'full'), 'utf8')).toContain(
      'prerelease=false\nlatest=true\ntags=ghcr.io/dungnguyenv/pinwall:1.0.0,ghcr.io/dungnguyenv/pinwall:1.0,ghcr.io/dungnguyenv/pinwall:1,ghcr.io/dungnguyenv/pinwall:latest\n',
    );
  });

  test('check passes a pre-release on the Unreleased section, with the docs on the full release', async () => {
    const root = await makeRepo('1.0.0');
    await write(join(root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- Coming.\n');
    bumpVersion(root, '1.1.0-beta.1');
    expect(runMain(['check', 'v1.1.0-beta.1'], root)).toMatchObject({ code: 0, err: '' });
  });

  test('bump sets the versions and says what is left to do', async () => {
    const root = await makeRepo('1.0.0');
    const full = runMain(['bump', '1.1.0'], root);
    expect(full).toMatchObject({ code: 0, err: '' });
    expect(full.out).toContain('tools/package.json: 1.1.0');
    expect(full.out).toContain('a "## 1.1.0" section of CHANGELOG.md');
    expect(checkVersions(root, '1.1.0')).toEqual([]);

    const pre = runMain(['bump', 'v1.2.0-beta.1'], root);
    expect(pre).toMatchObject({ code: 0, err: '' });
    expect(pre.out).toContain('"## Unreleased" section; then tag v1.2.0-beta.1');
    expect(checkVersions(root, '1.2.0-beta.1')).toEqual([]);
  });

  test('bump fails on a version that is not a release version', async () => {
    const result = runMain(['bump', '1.1'], await makeRepo('1.0.0'));
    expect(result.code).toBe(1);
    expect(result.err).toContain('"1.1" is not a release version');
  });

  test.each([
    [[]],
    [['bump']],
    [['bump', '1.1.0', 'extra']],
    [['bump', '1.1.0', '--out', 'x']],
    [['check']],
    [['check', 'v1.0.0', 'extra']],
    [['notes', 'v1.0.0', DIGEST]],
    [['chart', 'v1.0.0']],
    [['chart', 'v1.0.0', DIGEST, '--out', 'x']],
    [['publish', 'v1.0.0']],
    [['check', 'v1.0.0', '--force']],
    [['outputs', 'v1.0.0', 'tags.txt']],
    [['outputs', 'v1.0.0', '--out', 'x']],
  ])('%j is a usage error', async (argv) => {
    const result = runMain(argv, await makeRepo('1.0.0'));
    expect(result.code).toBe(2);
    expect(result.err).toContain('usage: release.ts');
  });

  test('this repository passes check for its own version', async () => {
    const { version } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    expect(runMain(['check', `v${version}`])).toMatchObject({ code: 0, err: '' });
  });

  test('the real command line exits 1 when the tag does not match', async () => {
    const script = join(ROOT, 'tools/src/release.ts');
    const failed = await run(process.execPath, ['--import', 'tsx', script, 'check', 'v0.0.1'], {
      cwd: join(ROOT, 'tools'),
    }).then(
      () => null,
      (error: { code: number; stderr: string }) => error,
    );
    expect(failed?.code).toBe(1);
    expect(failed?.stderr).toContain('package.json: version is');
    expect(failed?.stderr).toContain('but the tag is for 0.0.1');
  });
});

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

interface Workflow {
  permissions?: unknown;
  jobs: Record<string, { permissions?: unknown; steps?: Step[] }>;
}

const workflowText = (name: string) => readFile(join(ROOT, '.github/workflows', name), 'utf8');
const workflow = async (name: string) => parse(await workflowText(name)) as Workflow;
/** A GitHub Actions expression, as a workflow writes it. */
const expression = (text: string) => `\${{ ${text} }}`;

describe.each(['ci.yml', 'release.yml'])('the workflow %s', (name) => {
  test('pins every action by commit, with the version it is in a comment', async () => {
    const uses = (await workflowText(name))
      .split('\n')
      .filter((line) => /^\s*(- )?uses: /.test(line) && !line.includes('uses: ./'));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line).toMatch(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/);
    }
  });

  test('checks out without keeping the token, and puts no expression in a script', async () => {
    for (const [id, job] of Object.entries((await workflow(name)).jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('actions/checkout@')) {
          expect(step.with?.['persist-credentials'], id).toBe(false);
        }
        // Context values reach a script through env, never pasted into its text.
        expect(step.run ?? '', `${id}: ${step.name ?? step.run}`).not.toContain('${{');
      }
    }
  });
});

describe('the release workflow', () => {
  test('grants nothing by default, and each job what it asks for', async () => {
    const { permissions, jobs } = await workflow('release.yml');
    expect(permissions).toEqual({});
    for (const [id, job] of Object.entries(jobs)) expect(job.permissions, id).toBeDefined();
  });

  test('releases only a commit on the default branch, or on its own maintenance branch', async () => {
    const steps = (await workflow('release.yml')).jobs.verify?.steps ?? [];
    const check = steps.findIndex((step) => step.run?.includes('src/release.ts check'));
    const onBranch = steps.findIndex((step) => step.run?.includes('/compare/'));
    expect(check).toBeGreaterThanOrEqual(0);
    // Right after the tag is known to be a release tag, before anything else.
    expect(onBranch).toBe(check + 1);
    const step = steps[onBranch];
    expect(step?.env).toMatchObject({
      SHA: expression('github.sha'),
      TAG: expression('github.ref_name'),
    });
    expect(step?.run).toContain('.default_branch');
    expect(step?.run).toContain(`release/\${BASH_REMATCH[1]}.\${BASH_REMATCH[2]}`);
  });

  test("attests and attaches an SBOM of each platform's image", async () => {
    const { jobs } = await workflow('release.yml');
    const steps = jobs.image?.steps ?? [];
    for (const arch of ['amd64', 'arm64']) {
      const file = expression(`env.SBOM_${arch.toUpperCase()}`);
      const sbom = steps.find(
        (step) =>
          step.uses?.startsWith('anchore/sbom-action@') &&
          step.with?.image ===
            `${expression('env.IMAGE')}@${expression(`steps.platforms.outputs.${arch}`)}`,
      );
      expect(sbom?.with?.['output-file'], arch).toBe(file);
      const attest = steps.find(
        (step) =>
          step.uses?.startsWith('actions/attest-sbom@') && step.with?.['sbom-path'] === file,
      );
      expect(attest?.with?.['subject-digest'], arch).toBe(expression('steps.build.outputs.digest'));
      const upload = steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
      expect(String(upload?.with?.path)).toContain(file);
      const release = jobs.release?.steps?.find((step) => step.run?.includes('gh release create'));
      expect(release?.run).toContain(`release-files/pinwall-\${VERSION}-linux-${arch}.spdx.json`);
    }
  });
});
