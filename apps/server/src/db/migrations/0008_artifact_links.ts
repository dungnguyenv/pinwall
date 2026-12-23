import type { MigrationDb } from './index.ts';

/** Existing artifacts keep their external action and have no links beside it. */
export async function up(db: MigrationDb): Promise<void> {
  await db.schema.alterTable('artifacts').addColumn('external_links', 'text').execute();
}
