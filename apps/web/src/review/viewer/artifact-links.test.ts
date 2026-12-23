import type { ExternalActionView, ExternalLinkAction } from '@pinwall/shared';
import { expect, test } from 'vitest';
import { fx } from '../../test/fixtures.ts';
import { type LinkEdit, linkChanges, shownLinks } from './artifact-links.ts';

const A = { label: 'Design doc', url: 'https://docs.example.test/d/42' };
const B = { label: 'Dashboard', url: 'https://grafana.example.test/d/7' };
const RENAMED = { ...A, label: 'Spec' };
const H = { label: 'Request update', webhook: 'multica' };

const has = (action: ExternalActionView | null, links: ExternalLinkAction[] = []) =>
  fx.artifact({
    ...(action === null ? {} : { external_action: action }),
    ...(links.length === 0 ? {} : { external_links: links }),
  });
/** A row of the list, and one that came from the external action. */
const row = (link: ExternalLinkAction): LinkEdit => ({ ...link, inAction: false });
const act = (link: ExternalLinkAction): LinkEdit => ({ ...link, inAction: true });

test('shownLinks joins the link of the action and the list', () => {
  expect(shownLinks(has(null))).toEqual([]);
  expect(shownLinks(has(A, [B]))).toEqual([A, B]);
  expect(shownLinks(has({ ...H, available: true }, [A, B]))).toEqual([A, B]);
});

test.each([
  ['a first link goes in the list', has(null), [row(A)], null, { external_links: [A] }],
  ["the action's link stays there", has(A), [act(A), row(B)], null, { external_links: [B] }],
  ['and is edited there', has(A), [act(RENAMED)], null, { external_action: RENAMED }],
  ['and is removed there', has(A, [B]), [row(B)], null, { external_action: null }],
  [
    'a webhook moves it to the front of the list',
    has(A, [B]),
    [act(A), row(B)],
    H,
    { external_action: H, external_links: [A, B] },
  ],
  [
    'taking the webhook off leaves the links',
    has({ ...H, available: true }, [A]),
    [row(A)],
    null,
    { external_action: null },
  ],
  [
    'an unavailable webhook is not sent again',
    has({ ...H, available: false }, [A]),
    [row(A), row(B)],
    H,
    { external_links: [A, B] },
  ],
  ['removing every link clears the list', has(null, [A, B]), [], null, { external_links: [] }],
  ['no change is no change', has(A, [B]), [act(A), row(B)], null, {}],
  ['nor is one with nothing at all', has(null), [], null, {}],
])('%s', (_what, artifact, links, webhook, changes) => {
  expect(linkChanges(artifact, { links, webhook })).toEqual(changes);
});
