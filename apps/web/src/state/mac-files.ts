import type { MacAccessDenied, MacListing, MacRecent, MacSearch } from '@alexagent/protocol';
import { ApiFailure, call } from '../api.ts';

export const macFiles = {
  list: (path: string | null, signal: AbortSignal) =>
    call<MacListing>(
      'GET',
      path === null ? '/api/files/list' : query('list', 'path', path),
      undefined,
      { signal },
    ),
  recent: (signal: AbortSignal) =>
    call<MacRecent>('GET', '/api/files/recent', undefined, { signal }),
  search: (text: string, signal: AbortSignal) =>
    call<MacSearch>('GET', query('search', 'q', text), undefined, { signal }),
};

function query(route: 'list' | 'search', key: string, value: string): string {
  return `/api/files/${route}?${new URLSearchParams({ [key]: value })}`;
}

export function macAccessDenied(error: unknown): MacAccessDenied | undefined {
  if (error instanceof ApiFailure && error.code === 'mac_access_denied')
    return error.details?.macAccess;
}
