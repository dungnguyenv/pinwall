import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import { ConfirmDialog } from '../../ui/index.ts';
import { StagePill } from '../viewer/stage.tsx';
import type { McpChannel, McpView } from './mcp-channel.ts';

const ACTION =
  'h-7 shrink-0 cursor-pointer rounded-full px-3 font-medium text-sm transition-opacity hover:opacity-85 focus-visible:outline-offset-2';

/**
 * The bars over the stage for a page's tool calls (design 2026-12-29, §7.2 and §8.2), and the
 * approval dialog. The dialog opens only from the bar's Review, in Pinwall's UI, so a page cannot
 * time a dialog to catch a click.
 */
export function McpNotices({
  channel,
  view,
  onReload,
}: {
  channel: McpChannel | null;
  view: McpView;
  onReload(): void;
}) {
  const { t } = useTranslation();
  if (channel === null) return null;
  const offer = view.approval;
  const connect = view.connect;
  return (
    <>
      {offer !== null ? (
        <StagePill
          action={
            <span className="flex shrink-0 gap-1">
              <button
                type="button"
                onClick={channel.review}
                className={`${ACTION} bg-primary text-primary-fg`}
              >
                {t('web.mcp.approval.review')}
              </button>
              <button type="button" onClick={channel.decline} className={`${ACTION} text-fg-muted`}>
                {t('web.mcp.approval.notNow')}
              </button>
            </span>
          }
        >
          {t('web.mcp.approval.bar')}
        </StagePill>
      ) : null}
      {connect !== null ? (
        <StagePill
          action={
            <span className="flex shrink-0 gap-1">
              {connect.connect_url === null ? null : connect.opened ? (
                <button
                  type="button"
                  onClick={() => {
                    channel.dismissConnect();
                    onReload();
                  }}
                  className={`${ACTION} bg-primary text-primary-fg`}
                >
                  {t('web.mcp.connect.reload')}
                </button>
              ) : (
                <a
                  href={connect.connect_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={channel.connectOpened}
                  className={`${ACTION} inline-flex items-center bg-primary text-primary-fg`}
                >
                  {t('web.mcp.connect.connectAt', { host: new URL(connect.connect_url).host })}
                </a>
              )}
              <button
                type="button"
                onClick={channel.dismissConnect}
                className={`${ACTION} text-fg-muted`}
              >
                {t('web.mcp.connect.dismiss')}
              </button>
            </span>
          }
        >
          {connect.connect_url === null
            ? t('web.mcp.connect.barNoLink', { title: connect.title })
            : t('web.mcp.connect.bar', { title: connect.title })}
        </StagePill>
      ) : null}
      {offer !== null ? (
        <ConfirmDialog
          open={view.dialogOpen}
          onOpenChange={(open) => {
            if (!open) channel.closeDialog();
          }}
          title={t('web.mcp.approval.title')}
          body={
            <div className="flex flex-col gap-3">
              <p>
                {offer.publisher_name === null
                  ? t('web.mcp.approval.introNoPublisher', { artifact: offer.artifact_name })
                  : t('web.mcp.approval.intro', {
                      artifact: offer.artifact_name,
                      publisher: offer.publisher_name,
                    })}
              </p>
              <ul className="list-disc pl-5">
                {offer.servers.map((server) => (
                  <li key={server.name}>
                    {server.title}:{' '}
                    {server.tools.map((tool, i) => (
                      <span key={tool}>
                        {i > 0 ? ', ' : null}
                        <code className="font-mono">{tool}</code>
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
              <p>{t('web.mcp.approval.risk')}</p>
            </div>
          }
          confirmLabel={t('web.mcp.approval.allow')}
          cancelLabel={t('web.mcp.approval.notNow')}
          onCancel={channel.decline}
          onConfirm={channel.allow}
          errorMessage={(error) => errorMessage(error, t)}
        />
      ) : null}
    </>
  );
}
