import { useEffect, useState } from 'react';

const COMPACT_QUERY = '(max-width: 768px)';

/** True on phone-width screens (the CSS mobile breakpoint), or whatever other width the query asks for. */
export function useCompactLayout(media = COMPACT_QUERY) {
  const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(media).matches);
  useEffect(() => {
    const query = window.matchMedia?.(media);
    if (!query) return undefined;
    const update = () => setCompact(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [media]);
  return Boolean(compact);
}

