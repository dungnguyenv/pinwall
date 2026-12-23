import type { ExternalLinkAction } from '@pinwall/shared';
import { ChevronDown, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, cn, Menu, MenuContent, MenuItem, MenuTrigger, Tooltip } from '../../ui/index.ts';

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
 * `compact` is for a bar that holds the webhook button too: a single link then shows only its icon
 * on narrower screens, with its label in a tooltip, as the menu's button always does there.
 */
export function LinksControl({
  links,
  compact = false,
}: {
  links: readonly ExternalLinkAction[];
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [first] = links;
  if (first === undefined) return null;
  if (links.length === 1) {
    const button = (
      <Button
        asChild
        variant="secondary"
        size="sm"
        leadingIcon={<ExternalLink />}
        className={cn('max-w-36', compact && 'max-lg:px-2')}
      >
        <a href={first.url} target="_blank" rel="noopener noreferrer">
          <span className={cn('truncate', compact && 'max-lg:sr-only')}>{first.label}</span>
        </a>
      </Button>
    );
    return compact ? (
      <Tooltip side="bottom" content={first.label}>
        {button}
      </Tooltip>
    ) : (
      button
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
