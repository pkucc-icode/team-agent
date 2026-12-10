import { createRequestId } from '@/features/uploads/upload-api'

const base = '/api/v1/connectors/browser-extension'
export const releaseKey = ['connectors', 'browser-release'] as const
export const downloadUrl = base + '/download'

export type BrowserRelease = {
  version: string
  next_version: string | null
  description: string
  published_at: string | null
  can_publish: boolean
}

export type BrowserConnection = { version: string; taskWindows?: boolean }

type BrowserTab = { id: number; title: string; origin: string }
export type BrowserResult = {
  error?: string
  name?: string
  tabs?: BrowserTab[]
  page?: BrowserTab & { text: string; viewport: { width: number; height: number } }
  copied?: string
  data?: string
}
export type BrowserJob = { id: string; turn_id: string; client_id: string; command: { action: string } }

async function request(path: string, signal?: AbortSignal, payload?: object) {
  const response = await fetch(base + path, {
    credentials: 'same-origin',
    signal,
    ...(payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
  })
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { detail?: string } | null
    throw new Error(result?.detail || '浏览器扩展服务暂时不可用')
  }
  return response.status === 204 ? null : response.json()
}

export const browserApi = {
  release: (signal?: AbortSignal) => request('', signal) as Promise<BrowserRelease>,
  publish: (upload_id: string, version: string, description: string) =>
    request('/releases', undefined, { upload_id, version, description }) as Promise<BrowserRelease>,
  claim: (client_id: string, signal?: AbortSignal, other_client_ids?: string[], scope?: string, data_only?: boolean) =>
    request('/jobs/claim?wait_seconds=' + (other_client_ids ? 12 : 18), signal, {
      client_id, other_client_ids, scope: scope ? JSON.parse(scope) : undefined, data_only,
    }) as Promise<BrowserJob | null>,
  finish: (job: string, client_id: string, result: BrowserResult, signal?: AbortSignal) =>
    request('/jobs/' + encodeURIComponent(job) + '/finish', signal, { client_id, result }),
}

export async function extensionRequest<T>(type: 'status' | 'execute' | 'configure' | 'inspect', action?: object, dataConnector = false): Promise<T> {
  const id = createRequestId()
  return new Promise((resolve, reject) => {
    const origin = location.origin
    function finish() {
      window.clearTimeout(timeout)
      window.removeEventListener('message', receive)
    }
    function receive(event: MessageEvent) {
      if (event.source !== window || event.origin !== origin ||
          event.data?.source !== (dataConnector ? 'team-agent-data-extension' : 'team-agent-extension') ||
          event.data.id !== id) return
      finish()
      if (!event.data.result) reject(new Error('浏览器扩展未响应'))
      else resolve(event.data.result as T)
    }
    const timeout = window.setTimeout(() => {
      finish()
      reject(new Error('浏览器扩展未连接或响应超时'))
    }, type === 'status' ? 850 : 17_000)
    window.addEventListener('message', receive)
    window.postMessage({ source: dataConnector ? 'team-agent-data-web' : 'team-agent-web', id, type, action }, origin)
  })
}
