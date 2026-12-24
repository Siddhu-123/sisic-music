/** The Sisic mark: one line that runs out and back into an S. Same drawing as public/favicon.svg. */
export function SisicMark({ size = 32 }) {
  return (
    <svg className="sisic-mark" width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <rect width="100" height="100" rx="22" fill="#0e1713" />
      <g transform="translate(50 50) scale(1.2) translate(-50 -50)">
        <g fill="none" strokeWidth="7.8">
          <path d="M22.6 67.4H60a5.8 5.8 0 0 0 0-11.6H40a17.4 17.4 0 0 1 0-34.8H71.4a5.8 5.8 0 0 1 5.8 5.8" stroke="#f0f4ec" />
          <path d="M22.6 79H60a17.4 17.4 0 0 0 0-34.8H40a5.8 5.8 0 0 1 0-11.6H71.4a5.8 5.8 0 0 0 5.8-5.8" stroke="#f5b52e" />
        </g>
        <circle cx="22.6" cy="67.4" r="3.9" fill="#f0f4ec" />
        <circle cx="22.6" cy="79" r="3.9" fill="#f5b52e" />
      </g>
    </svg>
  );
}
