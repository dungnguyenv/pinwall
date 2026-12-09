import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Bookmark } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import { qk } from '../../api/keys.ts';
import { getSavedShares, removeSavedShare } from '../../api/shares.ts';
import { PageHeader } from '../../app/shell/page-header.tsx';
import { usePageTitle } from '../../lib/page-title.ts';
import { Button, EmptyState, ErrorState, LoadingRegion, Skeleton, toast } from '../../ui/index.ts';
import { LibraryPage } from '../library-page.tsx';

export function SavedSharesPage() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const title = t('web.savedShares.title');
  usePageTitle(title);
  const shares = useInfiniteQuery({
    queryKey: qk.savedShares,
    queryFn: ({ pageParam }) => getSavedShares(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor,
  });
  const remove = useMutation({
    mutationFn: removeSavedShare,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: qk.savedShares });
      await client.invalidateQueries({ queryKey: ['share', 'info'] });
      toast.success(t('web.savedShares.removed'));
    },
    onError: (error) => toast.error(errorMessage(error, t)),
  });
  const items = shares.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <LibraryPage>
      <PageHeader title={title} />
      {shares.isPending ? (
        <LoadingRegion label={title}>
          <Skeleton className="h-14 w-full" />
        </LoadingRegion>
      ) : shares.isError ? (
        <ErrorState message={errorMessage(shares.error, t)} onRetry={() => void shares.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState icon={<Bookmark />} title={t('web.savedShares.empty')} />
      ) : (
        <>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {items.map((item) => (
              <li key={item.id} className="flex min-w-0 items-center gap-3 px-4 py-2">
                {item.url === null ? (
                  <span className="min-w-0 flex-1 break-words">
                    {item.artifact_name}
                    <span className="ml-2 text-fg-muted text-sm">
                      {t('web.savedShares.unavailable')}
                    </span>
                  </span>
                ) : (
                  <a
                    className="min-w-0 flex-1 break-words text-accent-text hover:underline"
                    href={item.url}
                  >
                    {item.artifact_name}
                  </a>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t('web.savedShares.removeNamed', { name: item.artifact_name })}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(item.id)}
                >
                  {t('web.savedShares.remove')}
                </Button>
              </li>
            ))}
          </ul>
          {shares.hasNextPage ? (
            <Button
              variant="secondary"
              className="mt-4"
              loading={shares.isFetchingNextPage}
              onClick={() => void shares.fetchNextPage()}
            >
              {t('web.savedShares.more')}
            </Button>
          ) : null}
        </>
      )}
    </LibraryPage>
  );
}
