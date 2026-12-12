import { createSignedInUser } from './auth.ts';
import type { TestContext } from './context.ts';

/** `PINWALL_WEBHOOKS` for a list of webhook entries. */
export const webhookEnv = (list: unknown[]) => ({
  PINWALL_WEBHOOKS: JSON.stringify({ webhooks: list }),
});

/** An oidc user whose email is known up front, so the config can name it as a webhook owner. */
export async function userWithEmail(ctx: TestContext, email: string | null, verified = true) {
  const signed = await createSignedInUser(ctx, { kind: 'oidc' });
  await ctx.deps.db.db
    .updateTable('users')
    .set({ email, email_verified: verified ? 1 : 0 })
    .where('id', '=', signed.user.id)
    .execute();
  return signed;
}
