import { sql } from 'kysely';
import type { DbDialect } from '../connect.ts';
import { bigintCol } from '../dialect.ts';
import type { MigrationDb } from './index.ts';

export async function up(db: MigrationDb, dialect: DbDialect): Promise<void> {
  const table = db.schema.createTable('saved_shares');
  await (dialect === 'sqlite' ? table.modifyEnd(sql`strict`) : table)
    .addColumn('user_id', 'text', (c) => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('share_link_id', 'text', (c) =>
      c.references('share_links.id').onDelete('cascade').notNull(),
    )
    .addColumn('artifact_name', 'text', (c) => c.notNull())
    .addColumn('sealed_token', 'text', (c) => c.notNull())
    .addColumn('saved_at', bigintCol({ dialect }), (c) => c.notNull())
    .addPrimaryKeyConstraint('saved_shares_pkey', ['user_id', 'share_link_id'])
    .execute();
  await db.schema
    .createIndex('saved_shares_link_idx')
    .on('saved_shares')
    .column('share_link_id')
    .execute();
  await db.schema
    .createIndex('saved_shares_page_idx')
    .on('saved_shares')
    .columns(['user_id', 'saved_at', 'share_link_id'])
    .execute();
}
