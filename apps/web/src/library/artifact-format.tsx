import { useTranslation } from 'react-i18next';
import { Badge } from '../ui/index.ts';

export type ArtifactFormat = 'html' | 'markdown' | 'pdf';

export function artifactFormat(entryPath: string | undefined): ArtifactFormat | null {
  const name = entryPath?.split('/').at(-1) ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;

  switch (name.slice(dot + 1).toLowerCase()) {
    case 'html':
    case 'htm':
      return 'html';
    case 'md':
      return 'markdown';
    case 'pdf':
      return 'pdf';
    default:
      return null;
  }
}

const LABELS = { html: 'HTML', markdown: 'Markdown' };

export function ArtifactFormatBadge({ entryPath }: { entryPath: string | undefined }) {
  const { t } = useTranslation();
  const format = artifactFormat(entryPath);
  if (format === null) return null;

  return (
    <span className="inline-flex shrink-0">
      <Badge>{format === 'pdf' ? t('web.artifact.pdfViewOnly') : LABELS[format]}</Badge>
    </span>
  );
}
