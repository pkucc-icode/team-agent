import { useQuery } from '@tanstack/react-query'
import { extensionRequest } from './api'

const base = '/api/v1/connectors/browser-data'

export type BrowserDataConnector = {
  id: string
  name: string
  description: string
  parameters: string[]
  tool: string
  revision: string
}

export function useBrowserDataStatus(enabled = true) {
  return useQuery({
    queryKey: ['connectors', 'browser-data-status'],
    queryFn: () => extensionRequest<{ version?: string; error?: string }>('status', undefined, true).catch(() => null),
    enabled,
    refetchInterval: 15_000,
  })
}

export function useBrowserDataCatalog() {
  return useQuery({
    queryKey: ['connectors', 'browser-data-catalog'],
    queryFn: async ({ signal }) => {
      const response = await fetch(base, { credentials: 'same-origin', signal })
      if (!response.ok) throw new Error('无法加载浏览器数据查询')
      const result: { items: BrowserDataConnector[] } = await response.json()
      return result.items
    },
  })
}

export function browserDataDownloadUrl() {
  return base + '/download?' + new URLSearchParams({ origin: location.origin })
}
