import { Readable } from 'node:stream';
import { describe, expect, test } from 'vitest';
import {
  getPersonalStorageKey,
  grantPersonalStorage,
  setPersonalStorageKey,
} from '../../src/domain/personal-storage.ts';
import type { Manifest } from '../../src/ops/backup/format.ts';
import { restoreBackup } from '../../src/ops/backup/restore.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import {
  backupToBuffer,
  dumpLogical,
  rewriteArchive,
  seedInstallation,
  storageCombos,
  storageContext,
} from '../helpers/backup.ts';
import { publishFiles } from '../helpers/publish.ts';

describe.each(storageCombos)('personal storage backup & restore on %s', (combo) => {
  test('round-trips personal storage grants and entries through backup and restore', async () => {
    const src = await storageContext(combo);
    const keyHex = src.deps.config.secretKey?.toString('hex') ?? '';
    const dst = await storageContext(combo, {
      PINWALL_SECRET_KEY: keyHex,
    });
    try {
      const { user } = await createSignedInUser(src, { kind: 'oidc', name: 'Linh' });
      const pub = await publishFiles(
        src,
        user,
        { 'index.html': '<h1>Saved app</h1>' },
        { kind: 'new_artifact', projectId: null, name: 'App', tags: [] },
      );
      await grantPersonalStorage(src.deps, user, pub.artifact.id, pub.version.id);
      await setPersonalStorageKey(src.deps, user, pub.artifact.id, pub.version.id, {
        key: 'slot1',
        value: { score: 42, empty: null },
      });

      const { buf: archive } = await backupToBuffer(src.deps);
      const before = await dumpLogical(src.deps);

      await restoreBackup(dst.deps, Readable.from([archive]));
      expect(await dumpLogical(dst.deps)).toEqual(before);

      const readBack = await getPersonalStorageKey(
        dst.deps,
        user,
        pub.artifact.id,
        pub.version.id,
        'slot1',
      );
      expect(readBack).toMatchObject({
        found: true,
        key: 'slot1',
        value: { score: 42, empty: null },
        revision: 1,
      });
    } finally {
      await src.close();
      await dst.close();
    }
  });

  test('restores a pre-0008 backup archive without personal storage tables', async () => {
    const src = await storageContext(combo);
    const keyHex = src.deps.config.secretKey?.toString('hex') ?? '';
    const dst = await storageContext(combo, {
      PINWALL_SECRET_KEY: keyHex,
    });
    try {
      await seedInstallation(src);
      const { buf: modern } = await backupToBuffer(src.deps);

      // Simulate a 1.10 archive made before migration 0008_personal_storage existed.
      const legacy = await rewriteArchive(modern, (entry) => {
        if (
          entry.name === 'tables/artifact_storage_grants.jsonl' ||
          entry.name === 'tables/artifact_storage_entries.jsonl'
        ) {
          return null;
        }
        if (entry.name === 'manifest.json') {
          const manifest = JSON.parse(entry.data.toString('utf8')) as Manifest;
          const tables = { ...manifest.tables } as Record<string, unknown>;
          delete tables.artifact_storage_grants;
          delete tables.artifact_storage_entries;
          const oldManifest = {
            ...manifest,
            migrations: manifest.migrations.filter((m) => m !== '0008_personal_storage'),
            tables,
          };
          return { name: entry.name, data: Buffer.from(JSON.stringify(oldManifest), 'utf8') };
        }
        return entry;
      });

      const summary = await restoreBackup(dst.deps, Readable.from([legacy]));
      expect(summary.manifest.migrations).not.toContain('0008_personal_storage');
      const grants = await dst.deps.db.db
        .selectFrom('artifact_storage_grants')
        .selectAll()
        .execute();
      const entries = await dst.deps.db.db
        .selectFrom('artifact_storage_entries')
        .selectAll()
        .execute();
      expect(grants).toEqual([]);
      expect(entries).toEqual([]);
    } finally {
      await src.close();
      await dst.close();
    }
  });
});
