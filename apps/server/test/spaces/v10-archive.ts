import { createHash } from 'node:crypto';
import type { Manifest, TableStats } from '../../src/ops/backup/format.ts';
import { readArchive, rewriteArchive } from '../helpers/backup.ts';

/** What a migration added that an archive made before it has no trace of. */
interface Added {
  /** The tables it added: an older archive has no entry for them. */
  tables: readonly string[];
  /** The columns it added to tables an older archive has. */
  columns: Record<string, readonly string[]>;
}

/** What `0003_spaces` added. */
const SPACES: Added = {
  tables: ['project_members', 'instance_settings'],
  columns: {
    users: ['share_approved', 'quota_bytes', 'quota_artifacts'],
    projects: ['owner_id'],
  },
};

/** What `0005_folders` added. */
const FOLDERS: Added = { tables: ['folders'], columns: { artifacts: ['folder_id'] } };
const SAVED_SHARES: Added = { tables: ['saved_shares'], columns: {} };
const ARTIFACT_ACTION: Added = { tables: [], columns: { artifacts: ['external_action'] } };
const ARTIFACT_LINKS: Added = { tables: [], columns: { artifacts: ['external_links'] } };
const PROJECT_WEBHOOKS: Added = { tables: ['project_webhooks'], columns: {} };

/**
 * `buf` made into what an older Pinwall wrote: without what `added` brought, the migrations up to
 * `migrations` only, stats recomputed.
 */
async function olderArchive(
  buf: Buffer,
  added: readonly Added[],
  migrations: readonly string[],
): Promise<Buffer> {
  const entries = await readArchive(buf);
  const dropTables = added.flatMap((a) => a.tables);
  const dropColumns = new Map<string, string[]>();
  for (const a of added) {
    for (const [table, columns] of Object.entries(a.columns)) {
      dropColumns.set(table, [...(dropColumns.get(table) ?? []), ...columns]);
    }
  }
  const rewritten = new Map<string, Buffer>();
  const stats: Record<string, TableStats> = {};
  for (const [table, columns] of dropColumns) {
    const name = `tables/${table}.jsonl`;
    const entry = entries.find((e) => e.name === name);
    if (entry === undefined) throw new Error(`The archive has no ${name}`);
    const lines = entry.data
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line) as Record<string, unknown>;
        for (const column of columns) delete row[column];
        return `${JSON.stringify(row)}\n`;
      });
    const data = Buffer.from(lines.join(''), 'utf8');
    rewritten.set(name, data);
    stats[table] = {
      rows: lines.length,
      bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    };
  }

  return rewriteArchive(buf, (e) => {
    if (dropTables.some((table) => e.name === `tables/${table}.jsonl`)) return null;
    const data = rewritten.get(e.name);
    if (data !== undefined) return { name: e.name, data };
    if (e.name !== 'manifest.json') return e;
    const manifest = JSON.parse(e.data.toString('utf8')) as Manifest;
    const tables: Record<string, TableStats> = { ...manifest.tables, ...stats };
    for (const table of dropTables) delete tables[table];
    const older = { ...manifest, migrations: [...migrations], tables };
    return { name: e.name, data: Buffer.from(`${JSON.stringify(older, null, 2)}\n`, 'utf8') };
  });
}

/**
 * A current archive made into what 1.0 wrote: no tables or columns of `0003_spaces` or later,
 * migrations 0001–0002, stats recomputed.
 */
export function toV10Archive(buf: Buffer): Promise<Buffer> {
  return olderArchive(
    buf,
    [SPACES, FOLDERS, SAVED_SHARES, ARTIFACT_ACTION, ARTIFACT_LINKS, PROJECT_WEBHOOKS],
    ['0001_initial', '0002_publishing'],
  );
}

/**
 * A current archive made into what 1.4 wrote: no folders, migrations 0001–0004, stats
 * recomputed.
 */
export function toV14Archive(buf: Buffer): Promise<Buffer> {
  return olderArchive(
    buf,
    [FOLDERS, SAVED_SHARES, ARTIFACT_ACTION, ARTIFACT_LINKS, PROJECT_WEBHOOKS],
    ['0001_initial', '0002_publishing', '0003_spaces', '0004_everyone'],
  );
}
