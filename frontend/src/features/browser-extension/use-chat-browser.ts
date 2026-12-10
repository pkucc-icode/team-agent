import { useEffect, useState } from 'react'
import { createRequestId } from '@/features/uploads/upload-api'
import { browserApi, extensionRequest, type BrowserJob, type BrowserResult } from './api'
import type { ClaimWorkerMessage } from './claim-worker'
import { useBrowserStatus } from './use-browser-status'
import { useBrowserDataStatus } from './data-api'

function workspaceClient(scope: string, replace = false) {
  const key = 'browser-workspace:' + scope
  try {
    const previous = sessionStorage.getItem(key)
    if (!replace && previous && /^[a-f0-9-]{36}$/.test(previous)) return previous
    const id = createRequestId()
    sessionStorage.setItem(key, id)
    return id
  } catch {
    return createRequestId()
  }
}

async function executeJob(job: BrowserJob, clientId: string, signal: AbortSignal) {
  if (signal.aborted) return
  const result = await extensionRequest<BrowserResult>('execute',
    { ...job.command, turn_id: job.turn_id }, job.command.action === 'data-query')
    .catch((error: Error): BrowserResult => ({ error: error.message }))
  await browserApi.finish(job.id, clientId, result)
}

export function useChatBrowser(scope: string, active: boolean) {
  const status = useBrowserStatus()
  const dataStatus = useBrowserDataStatus(active)
  const [clientId, setClientId] = useState(() => workspaceClient(scope))
  const connected = status.data?.taskWindows === true
  const dataConnected = dataStatus.data?.browserLocalQueries === true

  useEffect(() => {
    if ((!connected && !dataConnected) || !active) return
    const controller = new AbortController()
    let retryTimer: number | undefined
    let startupTimer: number | undefined
    let heartbeat: number | undefined
    let port: MessagePort | undefined
    let fallback = false

    async function poll() {
      if (controller.signal.aborted) return
      try {
        const job = await browserApi.claim(clientId, controller.signal, undefined, scope, !connected)
        if (job) await executeJob(job, clientId, controller.signal)
        void poll()
      } catch {
        if (!controller.signal.aborted) retryTimer = window.setTimeout(() => void poll(), 2500)
      }
    }

    function register() {
      port?.postMessage({ type: 'register', scope, clientId })
    }

    function unregister() {
      port?.postMessage({ type: 'unregister' })
    }

    function closePort() {
      window.clearTimeout(startupTimer)
      window.clearInterval(heartbeat)
      window.removeEventListener('pagehide', unregister)
      window.removeEventListener('pageshow', register)
      unregister()
      port?.close()
      port = undefined
    }

    function pollDirectly() {
      if (controller.signal.aborted || fallback) return
      fallback = true
      closePort()
      void poll()
    }

    const start = window.setTimeout(() => {
      if (!connected) {
        pollDirectly()
        return
      }
      try {
        const worker = new SharedWorker(new URL('./claim-worker.ts', import.meta.url), { type: 'module' })
        worker.onerror = pollDirectly
        port = worker.port
        port.onmessage = ({ data }: MessageEvent<ClaimWorkerMessage>) => {
          if (controller.signal.aborted || fallback) return
          if (data.type === 'registered') window.clearTimeout(startupTimer)
          else if (data.type === 'duplicate') {
            closePort()
            setClientId(workspaceClient(scope, true))
          } else if (data.type === 'register-again') register()
          else if (data.type === 'job') {
            void executeJob(data.job, clientId, controller.signal).catch(() => undefined)
              .finally(() => port?.postMessage({ type: 'ready' }))
          }
        }
        window.addEventListener('pagehide', unregister)
        window.addEventListener('pageshow', register)
        startupTimer = window.setTimeout(pollDirectly, 2000)
        heartbeat = window.setInterval(() => port?.postMessage({ type: 'heartbeat' }), 25_000)
        register()
      } catch {
        pollDirectly()
      }
    }, 0)

    return () => {
      controller.abort()
      window.clearTimeout(start)
      window.clearTimeout(retryTimer)
      closePort()
    }
  }, [active, clientId, connected, dataConnected, scope])

  return { clientId: active && (connected || dataConnected) ? clientId : undefined }
}
