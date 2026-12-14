import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { BoardJob, WorkshopBoardResponse } from '../../../shared/api';
import { ROLE_GROUPS, WORKFLOW_STAGE_LABELS, WORKFLOW_STAGES, type WorkflowStage } from '../../../shared/domain';
import { api, ApiError } from '../api';
import { AppLayout } from '../components/AppLayout';
import { LoadError, Loading } from '../components/common';
import { timeOf } from '../format';
import { invalidateJobState } from '../queries';
import { useSession } from '../session';
import { jobCategoryLabel } from '../components/JobCategory';

const BOARD_KEY = ['workshop-board'] as const;

/** /workshop-board (PHP workshop-board.php + assets/workshop-board.js). Drag cards between stages or use the selector. */
export function WorkshopBoardPage() {
  const { company } = useSession();
  const canMove = (ROLE_GROUPS.workshop as readonly string[]).includes(company.role);
  const queryClient = useQueryClient();
  const board = useQuery({
    queryKey: BOARD_KEY,
    queryFn: () => api.get<WorkshopBoardResponse>('/workshop-board'),
    refetchInterval: 30_000, // several people work the board at once
  });
  const [dragging, setDragging] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<WorkflowStage | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const move = useMutation({
    mutationFn: ({ id, stage }: { id: number; stage: WorkflowStage }) => api.post(`/workshop-board/${id}`, { stage }),
    // Move the card immediately; put it back if the server refuses.
    onMutate: async ({ id, stage }) => {
      setNotice({ type: 'success', text: 'Saving status…' });
      await queryClient.cancelQueries({ queryKey: BOARD_KEY });
      const previous = queryClient.getQueryData<WorkshopBoardResponse>(BOARD_KEY);
      queryClient.setQueryData<WorkshopBoardResponse>(BOARD_KEY, (data) =>
        data && { jobs: data.jobs.map((job) => (job.id === id ? { ...job, workflow_stage: stage } : job)) },
      );
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(BOARD_KEY, context.previous);
      setNotice({ type: 'error', text: error instanceof ApiError ? error.message : 'Status could not be saved.' });
    },
    onSuccess: () => setNotice({ type: 'success', text: 'Workshop status updated' }),
    onSettled: () => invalidateJobState(queryClient),
  });

  const moveTo = (id: number, stage: WorkflowStage) => {
    const job = board.data?.jobs.find((item) => item.id === id);
    if (job && job.workflow_stage !== stage) move.mutate({ id, stage });
  };

  return (
    <AppLayout title="Workshop status">
      <section className="board-head">
        <div>
          <h2>Live workshop status</h2>
          <p>{canMove ? 'Drag vehicles between stages or use the selector on each card.' : 'Where every vehicle in the workshop is right now.'}</p>
        </div>
        <Link className="primary button-link" to="/diary">
          Open diary
        </Link>
      </section>
      <div className={`board-notice${notice ? ` ${notice.type}` : ''}`} role="status" aria-live="polite">
        {notice?.text}
      </div>
      {board.isPending ? (
        <Loading />
      ) : board.isError ? (
        <LoadError error={board.error} />
      ) : (
        <div className="status-board">
          {WORKFLOW_STAGES.map((stage) => {
            const jobs = board.data.jobs.filter((job) => job.workflow_stage === stage);
            return (
              <section
                key={stage}
                className={`status-column${dropTarget === stage ? ' drag-over' : ''}`}
                aria-label={WORKFLOW_STAGE_LABELS[stage]}
                onDragOver={(event) => {
                  if (dragging === null) return;
                  event.preventDefault();
                  setDropTarget(stage);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropTarget(null);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDropTarget(null);
                  if (dragging !== null) moveTo(dragging, stage);
                }}
              >
                <header>
                  <h3>{WORKFLOW_STAGE_LABELS[stage]}</h3>
                  <span>{jobs.length}</span>
                </header>
                <div className="status-dropzone">
                  {jobs.map((job) => (
                    <BoardCard
                      key={job.id}
                      job={job}
                      canMove={canMove}
                      dragging={dragging === job.id}
                      onDragStart={() => setDragging(job.id)}
                      onDragEnd={() => {
                        setDragging(null);
                        setDropTarget(null);
                      }}
                      onMove={(target) => moveTo(job.id, target)}
                    />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </AppLayout>
  );
}

function BoardCard({
  job,
  canMove,
  dragging,
  onDragStart,
  onDragEnd,
  onMove,
}: {
  job: BoardJob;
  canMove: boolean;
  dragging: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onMove: (stage: WorkflowStage) => void;
}) {
  return (
    <article
      className={`status-card${dragging ? ' dragging' : ''}`}
      draggable={canMove}
      style={canMove ? undefined : { cursor: 'default' }}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(job.id));
        onDragStart();
      }}
      onDragEnd={onDragEnd}
    >
      <div className="card-reg">
        <strong>{job.registration}</strong>
        <span>{timeOf(job.starts_at)}</span>
      </div>
      <h4>{job.job_type}</h4>
      <span className="job-category">{jobCategoryLabel(job.job_category)}</span>
      <p>
        {job.make_model} · {job.full_name}
      </p>
      <small>{job.technician}</small>
      <div className="card-actions">
        <Link to={`/job-cards/${job.id}`}>Open job</Link>
        {canMove && (
          <select aria-label={`Move ${job.registration} to status`} value={job.workflow_stage} onChange={(event) => onMove(event.target.value as WorkflowStage)}>
            {WORKFLOW_STAGES.map((stage) => (
              <option key={stage} value={stage}>
                {WORKFLOW_STAGE_LABELS[stage]}
              </option>
            ))}
          </select>
        )}
      </div>
    </article>
  );
}
