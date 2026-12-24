import { sql } from 'kysely';
import type { DbDialect } from '../connect.ts';
import { bigintCol } from '../dialect.ts';
import type { MigrationDb } from './index.ts';

/**
 * Webhooks a project's owner adds (#43). `name` is generated and is what an artifact's action
 * stores; `sealed_request` holds the URL, headers and body, encrypted. No existing row changes.
 */
export async function up(db: MigrationDb, dialect: DbDialect): Promise<void> {
  const big = bigintCol({ dialect });
  const table = db.schema.createTable('project_webhooks');
  await (dialect === 'sqlite' ? table.modifyEnd(sql`strict`) : table)
    .addColumn('name', 'text', (c) => c.primaryKey().notNull())
    .addColumn('project_id', 'text', (c) =>
      c.references('projects.id').onDelete('cascade').notNull(),
    )
    .addColumn('title', 'text', (c) => c.notNull())
    .addColumn('method', 'text', (c) => c.notNull())
    .addColumn('host', 'text', (c) => c.notNull())
    .addColumn('sealed_request', 'text', (c) => c.notNull())
    .addColumn('created_by', 'text', (c) => c.references('users.id').onDelete('set null'))
    .addColumn('created_at', big, (c) => c.notNull())
    .addColumn('updated_at', big, (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex('project_webhooks_project_id_idx')
    .on('project_webhooks')
    .columns(['project_id', 'created_at', 'name'])
    .execute();
  await db.schema
    .createIndex('project_webhooks_created_by_idx')
    .on('project_webhooks')
    .column('created_by')
    .execute();
}
