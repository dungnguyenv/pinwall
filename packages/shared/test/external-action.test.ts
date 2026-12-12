import { describe, expect, test } from 'vitest';
import {
  ExternalAction,
  ExternalActionView,
  isWebhookAction,
  RunArtifactActionRequest,
  WebhookList,
} from '../src/api/index.ts';

describe('ExternalAction', () => {
  test('accepts a link or a webhook, not both', () => {
    expect(ExternalAction.safeParse({ label: 'Go', url: 'https://x.test' }).success).toBe(true);
    expect(ExternalAction.safeParse({ label: 'Go', webhook: 'multica-autopilot' }).success).toBe(
      true,
    );
    expect(
      ExternalAction.safeParse({ label: 'Go', url: 'https://x.test', webhook: 'a' }).success,
    ).toBe(false);
    expect(ExternalAction.safeParse({ label: 'Go', webhook: 'Bad_Name' }).success).toBe(false);
    expect(ExternalAction.safeParse({ label: 'Go', webhook: '-a' }).success).toBe(false);
  });

  test('the view keeps available on a webhook action', () => {
    const view = ExternalActionView.parse({ label: 'Go', webhook: 'a', available: true });
    expect(view).toEqual({ label: 'Go', webhook: 'a', available: true });
    expect(ExternalActionView.safeParse({ label: 'Go', webhook: 'a' }).success).toBe(false);
    expect(ExternalActionView.safeParse({ label: 'Go', url: 'https://x.test' }).success).toBe(true);
  });

  test('isWebhookAction tells the two apart', () => {
    expect(isWebhookAction({ label: 'Go', webhook: 'a' })).toBe(true);
    expect(isWebhookAction({ label: 'Go', url: 'https://x.test' })).toBe(false);
  });
});

describe('webhook api shapes', () => {
  test('RunArtifactActionRequest refuses a non-UUID key', () => {
    expect(
      RunArtifactActionRequest.safeParse({ version_id: 'v1', idempotency_key: 'nope' }).success,
    ).toBe(false);
    expect(
      RunArtifactActionRequest.safeParse({
        version_id: 'v1',
        idempotency_key: '3b241101-e2bb-4255-8caf-4136c566a962',
      }).success,
    ).toBe(true);
  });

  test('WebhookList holds names and titles', () => {
    expect(WebhookList.parse({ items: [{ name: 'a', title: 'A' }] }).items).toHaveLength(1);
  });
});
