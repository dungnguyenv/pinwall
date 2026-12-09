import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Bookmark, BookmarkCheck, LogIn } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { errorMessage } from '../../api/client.ts';
import type { ShareInfo } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import { saveShareLink } from '../../api/shares.ts';
import { reviewPath } from '../../api/versions.ts';
import { signInPath } from '../../lib/return-to.ts';
import { Button, IconButton, toast } from '../../ui/index.ts';

export function ShareSignIn() {
  const { t } = useTranslation();
  const location = useLocation();
  const backTo = location.pathname + location.search + location.hash;
  return (
    <Button asChild variant="ghost" size="sm" leadingIcon={<LogIn />}>
      <Link to={signInPath(backTo)}>
        <span className="max-sm:sr-only">{t('web.signin.pageTitle')}</span>
      </Link>
    </Button>
  );
}

export function ShareAccountActions({ token, info }: { token: string; info: ShareInfo }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const viewer = info.viewer;
  const save = useMutation({
    mutationFn: () => saveShareLink(token),
    onSuccess: () => {
      client.setQueryData<ShareInfo>(qk.shareInfo(token), (cached) => {
        if (cached?.viewer === undefined || cached.viewer.user_id !== viewer?.user_id)
          return cached;
        return { ...cached, viewer: { ...cached.viewer, saved: true } };
      });
      void client.invalidateQueries({ queryKey: qk.savedShares });
      toast.success(t('web.share.viewer.saved'));
    },
    onError: (error) => toast.error(errorMessage(error, t)),
  });
  if (viewer === undefined) return <ShareSignIn />;
  return (
    <>
      {viewer.review_artifact_id !== null ? (
        <Button asChild variant="ghost" size="sm" leadingIcon={<ArrowUpRight />}>
          <Link to={reviewPath(viewer.review_artifact_id, info.version_number)}>
            <span className="max-lg:sr-only">{t('web.share.viewer.openReview')}</span>
          </Link>
        </Button>
      ) : null}
      {viewer.saved ? (
        <Button asChild variant="ghost" size="sm" leadingIcon={<BookmarkCheck />}>
          <Link to="/shared-with-me" aria-label={t('web.share.viewer.viewSaved')} />
        </Button>
      ) : (
        <IconButton
          label={t('web.share.viewer.save')}
          icon={<Bookmark />}
          size="sm"
          disabled={save.isPending}
          onClick={() => save.mutate()}
        />
      )}
    </>
  );
}
