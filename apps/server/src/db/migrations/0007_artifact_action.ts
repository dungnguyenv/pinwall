import type { MigrationDb } from './index.ts';

/** Existing artifacts have no external action until someone sets one. */
export async function up(db: MigrationDb): Promise<void> {
  await db.schema.alterTable('artifacts').addColumn('external_action', 'text').execute();
}
