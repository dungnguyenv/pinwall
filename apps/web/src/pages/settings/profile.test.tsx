import { screen, waitFor, within } from '@testing-library/react';
import { delay, HttpResponse, http } from 'msw';
import { beforeEach, expect, test } from 'vitest';
import { qk } from '../../api/keys.ts';
import i18n from '../../i18n.ts';
import { fx } from '../../test/fixtures.ts';
import { addCatalog } from '../../test/language.ts';
import { serveSidebar } from '../../test/library.ts';
import { renderRoute } from '../../test/render.tsx';
import { API, apiError, server } from '../../test/server.ts';
import { serveAccount } from '../../test/settings.ts';

const t = i18n.t;

beforeEach(() => serveSidebar());

const settingsNav = () => screen.getByRole('navigation', { name: 'Settings sections' });

test('/settings opens the profile', async () => {
  serveAccount();
  const { router } = renderRoute('/settings');
  expect(await screen.findByRole('textbox', { name: 'Name' })).toBeInTheDocument();
  expect(router.state.location.pathname).toBe('/settings/profile');
  expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe('Profile · Pinwall'));
  const links = within(settingsNav()).getAllByRole('link');
  expect(links.map((link) => link.textContent)).toEqual([
    'Profile',
    'Security',
    'API tokens',
    'Personal storage',
  ]);
  expect(within(settingsNav()).getByRole('link', { name: 'Profile' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});

test('the owner saves name and email', async () => {
  const { calls } = serveAccount();
  const { user, queryClient } = renderRoute('/settings/profile');

  const name = await screen.findByRole('textbox', { name: 'Name' });
  expect(name).toHaveValue('Ada Lovelace');
  expect(screen.getByRole('textbox', { name: /^Email/ })).toHaveValue('ada@example.com');
  const save = screen.getByRole('button', { name: 'Save changes' });
  expect(save).toBeDisabled();

  await user.clear(name);
  await user.type(name, 'Ada L.');
  await user.clear(screen.getByRole('textbox', { name: /^Email/ }));
  await user.click(save);

  expect(await screen.findByText(t('web.profile.saved'))).toBeInTheDocument();
  expect(calls).toEqual([{ method: 'PATCH', path: '/me', body: { name: 'Ada L.', email: null } }]);
  expect(queryClient.getQueryData(qk.me)).toMatchObject({ name: 'Ada L.', email: null });
  // Saved: nothing left to save.
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
});

test('an empty name or a malformed email is refused before any request', async () => {
  const { calls } = serveAccount();
  const { user } = renderRoute('/settings/profile');

  const name = await screen.findByRole('textbox', { name: 'Name' });
  await user.clear(name);
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByText('Enter your name.')).toBeInTheDocument();
  expect(name).toHaveFocus();

  await user.type(name, 'Ada');
  const email = screen.getByRole('textbox', { name: /^Email/ });
  await user.clear(email);
  await user.type(email, 'ada at example');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(
    await screen.findByText(/Enter an email address such as name@example\.com/),
  ).toBeInTheDocument();
  expect(email).toHaveFocus();
  expect(calls).toEqual([]);
});

test("the server's refusal is shown as it wrote it", async () => {
  serveAccount();
  server.use(
    http.patch(`${API}/me`, () => apiError(400, 'validation_error', 'That name is already taken.')),
  );
  const { user } = renderRoute('/settings/profile');

  const name = await screen.findByRole('textbox', { name: 'Name' });
  await user.type(name, ' Jr');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));

  expect(await screen.findByRole('alert')).toHaveTextContent('That name is already taken.');
  // The edit is kept so it can be corrected.
  expect(name).toHaveValue('Ada Lovelace Jr');
});

test('saving shows progress and cannot be sent twice', async () => {
  serveAccount();
  let sent = 0;
  server.use(
    http.patch(`${API}/me`, async () => {
      sent += 1;
      await delay(50);
      return HttpResponse.json(fx.me({ name: 'Ada Lovelace Jr' }));
    }),
  );
  const { user } = renderRoute('/settings/profile');
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), ' Jr');
  const save = screen.getByRole('button', { name: 'Save changes' });
  await user.click(save);
  expect(save).toBeDisabled();
  expect(save).toHaveAttribute('aria-busy', 'true');
  expect(await screen.findByText(t('web.profile.saved'))).toBeInTheDocument();
  expect(sent).toBe(1);
});

test('an SSO user sees read-only details and no Security tab', async () => {
  serveAccount({
    me: {
      kind: 'oidc',
      credentials: null,
      role: 'member',
      name: 'Grace Hopper',
      email: 'grace@acme.example',
    },
  });
  const { router } = renderRoute('/settings/security', {
    config: { oidc: { enabled: true, display_name: 'Acme SSO' } },
  });

  expect(
    await screen.findByText(t('web.profile.managedBy', { idp: 'Acme SSO' })),
  ).toBeInTheDocument();
  expect(router.state.location.pathname).toBe('/settings/profile');

  const main = screen.getByRole('main');
  expect(within(main).getByText('Grace Hopper')).toBeInTheDocument();
  expect(within(main).getByText('grace@acme.example')).toBeInTheDocument();
  expect(within(main).queryByRole('textbox')).not.toBeInTheDocument();
  expect(within(main).queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();

  expect(within(settingsNav()).queryByRole('link', { name: 'Security' })).not.toBeInTheDocument();
  expect(within(settingsNav()).getByRole('link', { name: 'API tokens' })).toBeInTheDocument();
});

test('an SSO user without an email is told so', async () => {
  serveAccount({ me: { kind: 'oidc', credentials: null, email: null } });
  renderRoute('/settings/profile');
  expect(await screen.findByText('No email address')).toBeInTheDocument();
});

test('the shipped Chinese translation can be chosen and applies at once', async () => {
  serveAccount();
  const { user } = renderRoute('/settings/profile');
  await user.click(await screen.findByRole('combobox', { name: 'Language' }));
  const options = within(await screen.findByRole('listbox'));
  const chinese = options.getByRole('option', { name: '简体中文' });
  expect(chinese).toHaveAttribute('lang', 'zh-Hans');
  await user.click(chinese);

  expect(await screen.findByRole('heading', { name: '你的信息' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: '语言' })).toBeInTheDocument();
  expect(document.documentElement.lang).toBe('zh-Hans');
  expect(localStorage.getItem('pinwall:language')).toBe('zh-Hans');

  await user.click(screen.getByRole('combobox', { name: '语言' }));
  await user.click(
    within(await screen.findByRole('listbox')).getByRole('option', { name: 'English' }),
  );
  expect(await screen.findByRole('heading', { name: 'Your details' })).toBeInTheDocument();
  localStorage.removeItem('pinwall:language');
});

test('with a translation, the language is chosen here and applies at once', async () => {
  addCatalog();
  serveAccount();
  // jsdom's browser asks for en-US, then en.
  const { user } = renderRoute('/settings/profile');

  const select = await screen.findByRole('combobox', { name: 'Language' });
  expect(select).toHaveTextContent('Browser default (English)');
  await user.click(select);
  const options = within(await screen.findByRole('listbox'));
  // Each language in its own language, so a reader finds theirs whatever the page is in.
  expect(options.getAllByRole('option').map((option) => option.textContent)).toEqual([
    'Browser default (English)',
    'English',
    'Deutsch',
    '简体中文',
  ]);
  expect(options.getByRole('option', { name: 'Deutsch' })).toHaveAttribute('lang', 'de');
  await user.click(options.getByRole('option', { name: 'Deutsch' }));

  // No reload: the page, the settings around it and the tab title change in place.
  expect(await screen.findByRole('heading', { name: 'Deine Angaben' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1, name: 'Einstellungen' })).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Sprache' })).toHaveTextContent('Deutsch');
  await waitFor(() => expect(document.title).toBe('Profil · Pinwall'));
  expect(document.documentElement.lang).toBe('de');
  // A string the translation does not have yet stays English.
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
  expect(localStorage.getItem('pinwall:language')).toBe('de');

  await user.click(screen.getByRole('combobox', { name: 'Sprache' }));
  await user.click(
    within(await screen.findByRole('listbox')).getByRole('option', {
      name: 'Browser-Standard (English)',
    }),
  );
  expect(await screen.findByRole('heading', { name: 'Your details' })).toBeInTheDocument();
  expect(document.documentElement.lang).toBe('en');
  expect(localStorage.getItem('pinwall:language')).toBe(null);
});

test('an SSO user chooses the language too', async () => {
  addCatalog();
  serveAccount({ me: { kind: 'oidc', credentials: null } });
  renderRoute('/settings/profile');
  expect(await screen.findByRole('combobox', { name: 'Language' })).toBeInTheDocument();
});

test('a language that does not load leaves everything as it was', async () => {
  addCatalog('de', () => Promise.reject(new Error('chunk gone')));
  serveAccount();
  const { user } = renderRoute('/settings/profile');

  await user.click(await screen.findByRole('combobox', { name: 'Language' }));
  await user.click(
    within(await screen.findByRole('listbox')).getByRole('option', { name: 'Deutsch' }),
  );

  expect(await screen.findByText(t('web.language.loadFailed'))).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Language' })).toHaveTextContent(
    'Browser default (English)',
  );
  expect(screen.getByRole('heading', { name: 'Your details' })).toBeInTheDocument();
  expect(localStorage.getItem('pinwall:language')).toBe(null);
});
