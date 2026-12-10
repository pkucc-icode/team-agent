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

export function usePublishedBrowserDataQueries() {
  return useQuery({
    queryKey: ['connectors', 'browser-data-published'],
    queryFn: async ({ signal }) => {
      const response = await fetch(base, { credentials: 'same-origin', signal })
      if (!response.ok) throw new Error('无法加载已发布的查询')
      const catalog: { items: { id: string; name: string; description: string }[] } = await response.json()
      return catalog.items
    },
  })
}
