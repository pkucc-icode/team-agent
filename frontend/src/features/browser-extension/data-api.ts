import { useQuery } from '@tanstack/react-query'
import { extensionRequest } from './api'

const base = '/api/v1/connectors/browser-data'

export type BrowserDataConnector = {
  id: string
  name: string
  description: string
  parameters: string[]
  tool: string
  tool_id: string
  revision: string
}

export type BrowserDataPublication = Pick<BrowserDataConnector, 'name' | 'description' | 'parameters' | 'revision'> & {
  id: string
  tool: string
  scope: string
  expected_revision?: string
}

export type BrowserDataPolicy = { url: string; parameters: string[]; rows: string[]; fields: string[] }

export async function publishBrowserDataQuery(query: BrowserDataPublication) {
  const response = await fetch(base + '/publish', {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(query),
  })
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new Error(typeof result?.detail === 'string' ? result.detail : '无法发布查询，请检查查询配置')
  }
}

export async function unpublishBrowserDataQuery(id: string) {
  const response = await fetch(base + '/' + encodeURIComponent(id.replace(/^local\.browser-data\./, '')), {
    method: 'DELETE', credentials: 'same-origin',
  })
  if (!response.ok) throw new Error('无法撤下查询')
}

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
