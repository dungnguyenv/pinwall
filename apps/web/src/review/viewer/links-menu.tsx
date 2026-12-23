import type { ExternalLinkAction } from '@pinwall/shared';
import { ChevronDown, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Menu, MenuContent, MenuItem, MenuTrigger } from '../../ui/index.ts';

/** An artifact's links as menu items, each opening in a new tab. */
export function LinkItems({ links }: { links: readonly ExternalLinkAction[] }) {
  return links.map((link, i) => (
    // Two links may be the same, and the list only changes as a whole.
    // biome-ignore lint/suspicious/noArrayIndexKey: see above.
    <MenuItem key={i} asChild icon={<ExternalLink />}>
      <a href={link.url} target="_blank" rel="noopener noreferrer">
        {link.label}
      </a>
    </MenuItem>
  ));
}

/** An artifact's links in the top bar: nothing without any, one as a button, more as a menu. */
export function LinksControl({ links }: { links: readonly ExternalLinkAction[] }) {
  const { t } = useTranslation();
  const [first] = links;
  if (first === undefined) return null;
  if (links.length === 1) {
    return (
      <Button
        asChild
        variant="secondary"
        size="sm"
        leadingIcon={<ExternalLink />}
        className="max-w-36"
      >
        <a href={first.url} target="_blank" rel="noopener noreferrer">
          <span className="truncate">{first.label}</span>
        </a>
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          leadingIcon={<ExternalLink />}
          className="px-2.5 lg:px-3"
        >
          <span className="max-lg:sr-only">{t('web.links.title')}</span>
          <ChevronDown />
        </Button>
      </MenuTrigger>
      <MenuContent align="end" className="max-w-80">
        <LinkItems links={links} />
      </MenuContent>
    </Menu>
  );
}
