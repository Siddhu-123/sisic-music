import { countOf } from '../utils/format.js';
import { toProgressPct } from '../services/matchCalibration.js';

const IMPORT_STATUS_LABELS = {
  waiting: 'Queued',
  importing: 'Importing',
  'reading-metadata': 'Reading metadata',
  duplicate: 'Duplicate',
  complete: 'Ready',
  failed: 'Failed',
};

// Song keys read "artist::track"; show them as a person would write them.
const songNameFromKey = key => String(key || 'Song').split(/::|\|/).reverse().join(' by ');

// Failed imports have nothing left to do, so they are listed on Downloads only.
export function ImportStatusPanel({ jobs = [], embeddingJobs = [], showFailed = false }) {
  const isShown = job => showFailed || job.status !== 'failed';
  const activeJobs = jobs.filter(job => !['complete', 'duplicate'].includes(job.status) && isShown(job));
  const activeEmbeddings = embeddingJobs.filter(job => ['queued', 'processing', 'failed'].includes(job.status) && isShown(job));
  const visibleJobs = activeJobs.slice(0, 5);
  const visibleEmbeddings = activeEmbeddings.slice(0, 3);
  const extraJobs = Math.max(0, activeJobs.length - visibleJobs.length);
  const extraEmbeddings = Math.max(0, activeEmbeddings.length - visibleEmbeddings.length);
  const failed = [...activeJobs, ...activeEmbeddings].filter(job => job.status === 'failed').length;
  const left = activeJobs.length + activeEmbeddings.length - failed;
  if (!visibleJobs.length && !visibleEmbeddings.length) return null;
  return (
    <section className="import-status-panel" aria-label="Imports">
      <div className="import-status-panel__header">
        <strong>Adding your music</strong>
        <span>{[left && `${left.toLocaleString()} left`, failed && `${failed.toLocaleString()} failed`].filter(Boolean).join(', ')}</span>
      </div>
      <div className="import-status-panel__list">
        {visibleJobs.map(job => {
          const pct = toProgressPct(job.progress);
          return (
            <div className="import-status-row" key={job.jobId}>
              <div className="import-status-row__copy">
                <span title={job.fileName || job.songKey}>{job.fileName || job.songKey || 'Audio file'}</span>
                <small>{IMPORT_STATUS_LABELS[job.status] || job.status}{job.message ? `: ${job.message}` : ''}</small>
              </div>
              <div
                className="import-progress"
                role="progressbar"
                aria-label={pct !== null ? `${pct} percent complete` : 'Import progress unknown'}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct ?? undefined}
                title={pct !== null ? `${pct}%` : undefined}
              >
                {pct !== null ? <span style={{ width: `${pct}%` }} /> : null}
              </div>
            </div>
          );
        })}
        {extraJobs > 0 && (
          <div className="import-status-row__more">+{countOf(extraJobs, 'more import')}</div>
        )}
        {visibleEmbeddings.map(job => {
          const pct = toProgressPct(job.progress);
          return (
            <div className="import-status-row import-status-row--embedding" key={job.jobId}>
              <div className="import-status-row__copy">
                <span title={job.songKey}>{songNameFromKey(job.songKey)}</span>
                <small>{job.status === 'processing' ? 'Analysing its sound' : job.status === 'failed' ? 'Sound analysis failed' : 'Waiting for sound analysis'}</small>
              </div>
              <div
                className="import-progress"
                role="progressbar"
                aria-label={pct !== null ? `Embedding ${pct} percent complete` : 'Embedding status'}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct ?? undefined}
                title={pct !== null ? `${pct}%` : undefined}
              >
                {pct !== null ? <span style={{ width: `${pct}%` }} /> : null}
              </div>
            </div>
          );
        })}
        {extraEmbeddings > 0 && (
          <div className="import-status-row__more">+{extraEmbeddings.toLocaleString()} more to analyse</div>
        )}
      </div>
    </section>
  );
}
