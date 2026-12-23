import { sql } from 'kysely';
import type { DbDialect } from '../connect.ts';
import { bigintCol } from '../dialect.ts';
import type { MigrationDb } from './index.ts';

export async function up(db: MigrationDb, dialect: DbDialect): Promise<void> {
  const grants = db.schema.createTable('artifact_storage_grants');
  await (dialect === 'sqlite' ? grants.modifyEnd(sql`strict`) : grants)
    .addColumn('user_id', 'text', (c) => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('artifact_id', 'text', (c) =>
      c.references('artifacts.id').onDelete('cascade').notNull(),
    )
    .addColumn('version_id', 'text', (c) =>
      c.references('versions.id').onDelete('cascade').notNull(),
    )
    .addColumn('granted_at', bigintCol({ dialect }), (c) => c.notNull())
    .addPrimaryKeyConstraint('artifact_storage_grants_pkey', ['user_id', 'artifact_id'])
    .execute();
  await db.schema
    .createIndex('artifact_storage_grants_artifact_idx')
    .on('artifact_storage_grants')
    .column('artifact_id')
    .execute();
  await db.schema
    .createIndex('artifact_storage_grants_version_idx')
    .on('artifact_storage_grants')
    .column('version_id')
    .execute();

  const entries = db.schema.createTable('artifact_storage_entries');
  await (dialect === 'sqlite' ? entries.modifyEnd(sql`strict`) : entries)
    .addColumn('user_id', 'text', (c) => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('artifact_id', 'text', (c) =>
      c.references('artifacts.id').onDelete('cascade').notNull(),
    )
    .addColumn('key', 'text', (c) => c.notNull())
    .addColumn('value_json', 'text', (c) => c.notNull())
    .addColumn('byte_size', 'integer', (c) => c.notNull())
    .addColumn('revision', 'integer', (c) => c.notNull())
    .addColumn('updated_at', bigintCol({ dialect }), (c) => c.notNull())
    .addPrimaryKeyConstraint('artifact_storage_entries_pkey', ['user_id', 'artifact_id', 'key'])
    .execute();
  await db.schema
    .createIndex('artifact_storage_entries_artifact_idx')
    .on('artifact_storage_entries')
    .column('artifact_id')
    .execute();
  await db.schema
    .createIndex('artifact_storage_entries_user_idx')
    .on('artifact_storage_entries')
    .column('user_id')
    .execute();
}
