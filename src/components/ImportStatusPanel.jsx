import { UploadCloud, BrainCircuit } from 'lucide-react';

const IMPORT_STATUS_LABELS = {
  waiting: 'Waiting',
  importing: 'Importing',
  'reading-metadata': 'Reading metadata',
  duplicate: 'Duplicate detected',
  complete: 'Complete',
  failed: 'Failed',
};

export function ImportStatusPanel({ jobs = [], embeddingJobs = [] }) {
  const activeJobs = jobs.filter(job => !['complete', 'duplicate'].includes(job.status));
  const activeEmbeddings = embeddingJobs.filter(job => ['queued', 'processing', 'failed'].includes(job.status));
  const visibleJobs = activeJobs.slice(0, 5);
  const visibleEmbeddings = activeEmbeddings.slice(0, 3);
  const extraJobs = Math.max(0, activeJobs.length - visibleJobs.length);
  const extraEmbeddings = Math.max(0, activeEmbeddings.length - visibleEmbeddings.length);
  const totalActive = activeJobs.length + activeEmbeddings.length;
  if (!visibleJobs.length && !visibleEmbeddings.length) return null;
  return (
    <section className="import-status-panel" aria-label="Import pipeline status">
      <div className="import-status-panel__header">
        <div>
          <UploadCloud size={18} />
          <strong>Import pipeline</strong>
        </div>
        <span>{totalActive} active</span>
      </div>
      <div className="import-status-panel__list">
        {visibleJobs.map(job => (
          <div className="import-status-row" key={job.jobId}>
            <div className="import-status-row__copy">
              <span title={job.fileName || job.songKey}>{job.fileName || job.songKey || 'Audio file'}</span>
              <small>{IMPORT_STATUS_LABELS[job.status] || job.status}{job.message ? ` · ${job.message}` : ''}</small>
            </div>
            <div className="import-progress" role="progressbar" aria-label={`${Math.round((job.progress || 0) * 100)} percent complete`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round((job.progress || 0) * 100)}>
              <span style={{ width: `${Math.round((job.progress || 0) * 100)}%` }} />
            </div>
          </div>
        ))}
        {extraJobs > 0 && (
          <div className="import-status-row__more">+{extraJobs} more import{extraJobs === 1 ? '' : 's'}</div>
        )}
        {visibleEmbeddings.map(job => (
          <div className="import-status-row import-status-row--embedding" key={job.jobId}>
            <div className="import-status-row__copy">
              <span title={job.songKey}><BrainCircuit size={14} /> Embedding {job.songKey}</span>
              <small>{job.status === 'processing' ? 'Generating embedding' : job.status === 'failed' ? 'Retry required' : 'Queued'}</small>
            </div>
            <div className="import-progress" role="progressbar" aria-label="Embedding status" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round((job.progress || 0) * 100)}>
              <span style={{ width: `${Math.round((job.progress || 0) * 100)}%` }} />
            </div>
          </div>
        ))}
        {extraEmbeddings > 0 && (
          <div className="import-status-row__more">+{extraEmbeddings} more embedding{extraEmbeddings === 1 ? '' : 's'}</div>
        )}
      </div>
    </section>
  );
}
