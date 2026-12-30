import { sql } from 'kysely';
import type { DbDialect } from '../connect.ts';
import { bigintCol } from '../dialect.ts';
import type { MigrationDb } from './index.ts';

/**
 * What a viewer allowed an artifact's pages to do as them (design 2026-12-29, §7.3): one row per
 * capability (`mcp:<server>/<tool>`) and publisher trusted. The publisher is in the key, so a
 * viewer who allowed two publishers taking turns is not asked again at each turn.
 * 0008 and 0009 are taken by other changes.
 */
export async function up(db: MigrationDb, dialect: DbDialect): Promise<void> {
  const table = db.schema.createTable('artifact_grants');
  await (dialect === 'sqlite' ? table.modifyEnd(sql`strict`) : table)
    .addColumn('user_id', 'text', (c) => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('artifact_id', 'text', (c) =>
      c.references('artifacts.id').onDelete('cascade').notNull(),
    )
    .addColumn('capability', 'text', (c) => c.notNull())
    .addColumn('publisher_id', 'text', (c) =>
      c.references('users.id').onDelete('cascade').notNull(),
    )
    .addColumn('created_at', bigintCol({ dialect }), (c) => c.notNull())
    .addPrimaryKeyConstraint('artifact_grants_pkey', [
      'user_id',
      'artifact_id',
      'capability',
      'publisher_id',
    ])
    .execute();
  await db.schema
    .createIndex('artifact_grants_artifact_idx')
    .on('artifact_grants')
    .column('artifact_id')
    .execute();
  await db.schema
    .createIndex('artifact_grants_publisher_idx')
    .on('artifact_grants')
    .column('publisher_id')
    .execute();
}
