import { ErrorText } from './ErrorText';
import { useEffect, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { useSignInGuard } from '../auth/useSignInGuard';
import { SIGN_IN_ENDED } from '../net/plainFailure';
import { Button, Card, formatMeetingTime, Markdown, useDocumentTitle } from '../ui';
import {
  getMeetingMinutes,
  getWorkspace,
  listWorkspaces,
  publishMeetingMinutes,
  setMeetingTodoDone,
  type MeetingMinutes,
  type WorkspaceDetail,
  type WorkspaceSummary,
} from './api';
import { AppBar } from './AppBar';
import { ProductFooter } from './ProductFooter';
import './product.css';

function whenText(iso: string): string {
  return formatMeetingTime(iso);
}

function downloadMarkdown(title: string, minutes: string): void {
  const blob = new Blob([minutes], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${title.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'meeting-notes'}.md`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Kaki's own copy of one ended meeting: its minutes, its to-dos, and Copy / Download. */
export function MeetingHistoryPage() {
  const { id = '', meetingId = '' } = useParams();
  const [authKey, setAuthKey] = useState(0);
  const guard = useSignInGuard({
    next: `/workspaces/${id}/meetings/${meetingId}`,
    reloadKey: authKey,
    onRetry: () => setAuthKey((key) => key + 1),
  });
  const signedIn = guard.status === 'ready';
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceDetail | null>(null);
  const [minutes, setMinutes] = useState<MeetingMinutes | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const [savingTodo, setSavingTodo] = useState<string | null>(null);
  const [todoError, setTodoError] = useState<string | null>(null);
  const [minutesAttempts, setMinutesAttempts] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishSlow, setPublishSlow] = useState(false);
  const [publishAttempts, setPublishAttempts] = useState(0);
  useDocumentTitle(
    minutes === null ? 'Meeting history · Kaki' : `${minutes.title} · Kaki`,
  );

  useEffect(() => {
    if (!signedIn) return undefined;
    let cancelled = false;
    setMinutes(null);
    setMinutesAttempts(0);
    setPublishError(null);
    setPublishSlow(false);
    setPublishAttempts(0);
    setError(null);
    setNotFound(false);
    Promise.all([listWorkspaces(), getWorkspace(id), getMeetingMinutes(id, meetingId)])
      .then(([list, loadedWorkspace, loadedMinutes]) => {
        if (cancelled) return;
        setWorkspaces(list);
        setWorkspace(loadedWorkspace);
        setMinutes(loadedMinutes);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        const status =
          typeof failure === 'object' && failure !== null && 'status' in failure
            ? (failure as { status: unknown }).status
            : undefined;
        if (status === 404) {
          setNotFound(true);
          return;
        }
        setError(failure instanceof Error ? failure.message : 'Could not load these minutes.');
      });
    return () => {
      cancelled = true;
    };
  }, [id, meetingId, signedIn]);

  // Kaki keeps its copy of the minutes a moment after the meeting ends. A page opened in that
  // window would otherwise keep saying "still being prepared" until someone reloaded by hand. A
  // recorded save failure is terminal: no amount of reloading brings the minutes back.
  useEffect(() => {
    if (!signedIn) return undefined;
    if (
      minutes === null ||
      minutes.minutes !== null ||
      minutes.minutesError !== null ||
      minutesAttempts >= 15
    ) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      getMeetingMinutes(id, meetingId)
        .then((next) => {
          setMinutes(next);
          setMinutesAttempts((count) => count + 1);
        })
        .catch(() => setMinutesAttempts((count) => count + 1));
    }, 2_000);
    return () => window.clearTimeout(timer);
  }, [id, meetingId, minutes, minutesAttempts, signedIn]);

  // The wiki write can take a few seconds. Ask the server for the card's publish state until it
  // settles, so the page shows the live link (or the failure) without a manual reload.
  useEffect(() => {
    if (!signedIn) return undefined;
    if (minutes?.publish?.status !== 'publishing') return undefined;
    if (publishAttempts >= 15) {
      setPublishSlow(true);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      getMeetingMinutes(id, meetingId)
        .then((next) => {
          setMinutes(next);
          setPublishAttempts((count) => count + 1);
        })
        .catch(() => setPublishAttempts((count) => count + 1));
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [id, meetingId, minutes, publishAttempts, signedIn]);

  if (guard.status !== 'ready') return guard.fallback;

  if (error === SIGN_IN_ENDED) {
    return <Navigate to={`/signin?next=${encodeURIComponent(`/workspaces/${id}/meetings/${meetingId}`)}`} replace />;
  }

  const user = guard.user;

  async function copyMinutes(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopyNote('Minutes copied.');
    } catch {
      setCopyNote('Could not copy automatically. Select the minutes to copy them.');
    }
  }

  async function toggleTodo(taskId: string, done: boolean): Promise<void> {
    if (minutes === null || savingTodo !== null) return;
    setSavingTodo(taskId);
    setTodoError(null);
    try {
      const todos = await setMeetingTodoDone(id, meetingId, taskId, done);
      setMinutes((current) => (current === null ? current : { ...current, todos }));
    } catch (failure) {
      setTodoError(failure instanceof Error ? failure.message : 'Could not save the to-do.');
    } finally {
      setSavingTodo(null);
    }
  }

  async function publishMinutes(): Promise<void> {
    if (minutes === null || publishing) return;
    setPublishing(true);
    setPublishError(null);
    setPublishSlow(false);
    setPublishAttempts(0);
    try {
      const publish = await publishMeetingMinutes(id, meetingId);
      setMinutes((current) => (current === null ? current : { ...current, publish }));
    } catch (failure) {
      setPublishError(
        failure instanceof Error ? failure.message : 'Could not publish the minutes. Try again.',
      );
    } finally {
      setPublishing(false);
    }
  }

  const isSampleWorkspace = workspace?.kind === 'sample' || workspace?.readOnly === true;
  const hasConnectedTool = workspace?.tools.some((tool) => tool.connected) ?? false;
  const canPublishMinutes =
    minutes !== null && (minutes.canPublish ?? minutes.canEdit) && !isSampleWorkspace;
  const publish = minutes?.publish ?? null;
  const published = publish?.status === 'published';
  const publishPending = publishing || publish?.status === 'publishing';
  const publishFailure =
    publishError ?? (publish?.status === 'failed' ? publish.error ?? 'Could not publish the minutes.' : null);

  return (
    <>
      <AppBar user={user} workspaces={workspaces ?? []} />
      <main className={`page product-page product-page-wide${notFound ? ' product-not-found' : ''}`}>
        {notFound ? (
          <Card title="Meeting not found">
            <p className="product-hint">This meeting does not exist, has not ended, or is not in this workspace.</p>
            <Link className="product-open" to={`/workspaces/${encodeURIComponent(id)}`}>
              Back to the workspace
            </Link>
          </Card>
        ) : null}

        {error === null ? null : (
          <Card title="Could not load these minutes">
            <p className="connection-banner" role="alert">
              <ErrorText text={error} />
            </p>
          </Card>
        )}

        {error === null && !notFound && minutes === null ? (
          <p className="empty-state" role="status">
            Loading these minutes…
          </p>
        ) : null}

        {minutes === null ? null : (
          <>
            <header className="page-header">
              <Link className="product-link product-back" to={`/workspaces/${encodeURIComponent(id)}`}>
                ← Back to the workspace
              </Link>
              <div className="product-heading">
                <h1>{minutes.title}</h1>
              </div>
              <p className="page-subtitle">{minutes.date === '' ? 'Ended' : `Ended ${whenText(minutes.date)}`}</p>
            </header>

            <div className="product-grid">
              <section className="card product-section" aria-label="To-dos">
                <div className="product-tile-head">
                  <h2 className="product-section-title">To-dos</h2>
                  <span className="product-pill">{minutes.todos.length}</span>
                </div>
                {minutes.todos.length === 0 ? (
                  <p className="product-hint">No to-dos were kept from this meeting.</p>
                ) : (
                  <ul className="product-todos">
                    {minutes.todos.map((todo) => (
                      <li key={todo.id} className="product-todo">
                        <label>
                          <input
                            type="checkbox"
                            checked={todo.done}
                            disabled={!minutes.canEdit || savingTodo === todo.id}
                            onChange={(event) => void toggleTodo(todo.id, event.currentTarget.checked)}
                          />
                          <span className="product-row-title">{todo.title}</span>
                        </label>
                        <span className="product-hint">
                          {todo.owner}
                          {todo.status === '' ? '' : ` · ${todo.status.replace('_', ' ').toLowerCase()}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {minutes.canEdit ? null : (
                  <p className="product-hint">
                    {isSampleWorkspace
                      ? 'Only the meeting owner can tick a to-do.'
                      : 'Only the meeting owner or a workspace admin can tick a to-do.'}
                  </p>
                )}
                {todoError === null ? null : (
                  <p className="product-error" role="alert">
                    <ErrorText text={todoError} />
                  </p>
                )}
              </section>

              <section className="card product-section product-minutes-section" aria-label="Minutes">
                <div className="product-tile-head">
                  <h2 className="product-section-title">Minutes</h2>
                </div>
                <p className="product-note">
                  {isSampleWorkspace
                    ? 'Sample workspace minutes stay here as Kaki’s own copy and are not published to the sample wiki. Copy or download the minutes.'
                    : hasConnectedTool
                      ? 'Kaki keeps this copy of the minutes with the meeting, whatever tools are connected.'
                      : 'No tool is connected here, so this is Kaki’s own copy. Copy or download the minutes.'}
                </p>
                {minutes.minutes === null ? (
                  minutes.minutesError ? (
                    <p className="product-error" role="alert">
                      <ErrorText text={minutes.minutesError} />
                    </p>
                  ) : (
                    <p className="product-hint" role="status">
                      The minutes are still being prepared. Reload in a moment.
                    </p>
                  )
                ) : (
                  <>
                    <div className="product-actions">
                      <Button variant="ghost" onClick={() => void copyMinutes(minutes.minutes!)}>
                        Copy
                      </Button>
                      <Button variant="ghost" onClick={() => downloadMarkdown(minutes.title, minutes.minutes!)}>
                        Download markdown
                      </Button>
                    </div>
                    {copyNote === null ? null : (
                      <p className="product-note" role="status">
                        {copyNote}
                      </p>
                    )}
                    {published ? (
                      <p className="product-note" role="status">
                        Published to the team wiki.
                        {publish?.artifactUrl === undefined ? null : (
                          <>
                            {' '}
                            <a
                              className="product-link"
                              href={publish.artifactUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Open in Wiki ↗
                            </a>
                          </>
                        )}
                      </p>
                    ) : publishPending ? (
                      <p className="product-note" role="status">
                        Publishing the minutes to the team wiki…
                      </p>
                    ) : !canPublishMinutes ? null : !minutes.wikiConnected ? (
                      <p className="product-note">
                        No wiki is connected in this workspace, so Kaki can’t publish these minutes
                        here. Connect Wiki.js in the workspace to publish them.
                      </p>
                    ) : (
                      <>
                        {publishFailure === null ? null : (
                          <p className="product-error" role="alert">
                            <ErrorText text={publishFailure} />
                          </p>
                        )}
                        {publishSlow && publishFailure === null ? (
                          <p className="product-note" role="status">
                            Kaki is still publishing these minutes. Reload in a moment to check.
                          </p>
                        ) : null}
                        <div className="product-actions">
                          <Button disabled={publishing} onClick={() => void publishMinutes()}>
                            {publish?.status === 'failed' ? 'Retry publishing' : 'Approve & publish'}
                          </Button>
                        </div>
                      </>
                    )}
                    <Markdown text={minutes.minutes} />
                  </>
                )}
              </section>
            </div>
          </>
        )}
        <ProductFooter />
      </main>
    </>
  );
}
