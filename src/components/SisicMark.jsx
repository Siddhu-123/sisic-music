/** The Sisic mark: a marigold record whose groove is an S. Same drawing as public/favicon.svg. */
export function SisicMark({ size = 32 }) {
  return (
    <svg className="sisic-mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r="32" fill="#f5b52e" />
      <path d="M45 21.5A13 9.5 0 0 0 32 13a9.5 9.5 0 0 0 0 19a9.5 9.5 0 0 1 0 19a13 9.5 0 0 1-13-8.500" fill="none" stroke="#12201a" strokeWidth="7" strokeLinecap="round" />
    </svg>
  );
}
