import { useQuery } from '@tanstack/react-query'
import { extensionRequest } from './api'

const base = '/api/v1/connectors/browser-data'

export function useBrowserDataStatus(enabled = true) {
  return useQuery({
    queryKey: ['connectors', 'browser-data-status'],
    queryFn: () => extensionRequest<{ version?: string; error?: string; browserLocalQueries?: boolean }>(
      'status', undefined, true,
    ).catch(() => null),
    enabled,
    refetchInterval: 15_000,
  })
}

export function browserDataDownloadUrl() {
  return base + '/download?' + new URLSearchParams({ origin: location.origin })
}
