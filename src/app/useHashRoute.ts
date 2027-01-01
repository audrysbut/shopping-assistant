import { useEffect, useMemo, useState } from 'react';
import { parseRoute, type Route } from './routes';

export function useHashRoute(): Route {
  const [hash, setHash] = useState(window.location.hash || '#/');

  useEffect(() => {
    const onHashChange = () => setHash(window.location.hash || '#/');
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return useMemo(() => parseRoute(hash), [hash]);
}
