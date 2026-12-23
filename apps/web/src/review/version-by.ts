import type { TFunction } from 'i18next';
import type { VersionSummary } from '../api/dto.ts';

/**
 * Who published a version and how it came in, in words: "by your agent", "uploaded by Linh". Someone
 * the sign-in provider sent no name for is "a teammate", and an account that is gone "a former
 * member".
 */
export function versionBy(t: TFunction, v: VersionSummary, meId: string | null): string {
  if (v.publisher === null) return t(`web.review.versionBy.gone.${v.source}`);
  if (v.publisher.id === meId) return t(`web.review.versionBy.mine.${v.source}`);
  const { name } = v.publisher;
  return name === null
    ? t(`web.review.versionBy.other.${v.source}`)
    : t(`web.review.versionBy.named.${v.source}`, { name });
}
