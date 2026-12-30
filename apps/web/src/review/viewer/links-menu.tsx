import type { ExternalLinkAction } from '@pinwall/shared';
import { ChevronDown, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, cn, Menu, MenuContent, MenuItem, MenuTrigger } from '../../ui/index.ts';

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

/**
 * An artifact's links in the top bar: nothing without any, one as a button, more as a menu.
 * `compact` is for a bar that holds the webhook button too. On narrower screens it has no room for
 * a second label, so there a single link is in the menu as well, where its label can be read.
 */
export function LinksControl({
  links,
  compact = false,
}: {
  links: readonly ExternalLinkAction[];
  compact?: boolean;
}) {
  const [first] = links;
  if (first === undefined) return null;
  if (links.length > 1) return <LinksMenu links={links} />;
  return (
    <>
      <Button
        asChild
        variant="secondary"
        size="sm"
        leadingIcon={<ExternalLink />}
        className={cn('max-w-36', compact && 'max-lg:hidden')}
      >
        <a href={first.url} target="_blank" rel="noopener noreferrer">
          <span className="truncate">{first.label}</span>
        </a>
      </Button>
      {compact ? <LinksMenu links={links} className="lg:hidden" /> : null}
    </>
  );
}

function LinksMenu({
  links,
  className,
}: {
  links: readonly ExternalLinkAction[];
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          leadingIcon={<ExternalLink />}
          className={cn('px-2.5 lg:px-3', className)}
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
