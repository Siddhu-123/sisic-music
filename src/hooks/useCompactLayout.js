import { useEffect, useState } from 'react';

const COMPACT_QUERY = '(max-width: 768px)';

/** True on phone-width screens (the CSS mobile breakpoint). */
export function useCompactLayout() {
  const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(COMPACT_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia?.(COMPACT_QUERY);
    if (!query) return undefined;
    const update = () => setCompact(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return Boolean(compact);
}

