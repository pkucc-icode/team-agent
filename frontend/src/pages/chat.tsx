import { readPrivateDataCatalog } from '@/features/data-extension/api'
import { queryOptions, type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { PanelLeft, PanelRight, Plus, Search } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { ScrollArea } from '@/components/ui/scroll-area'
import { ChatAgentPicker } from '@/features/chat/agent-picker'
import { chatApi, ChatRequestError, type ChatFile, type ChatSession, type History, type FeedbackRating, type QuestionnaireAnswers, type RetryInput, type SendInput, type SessionChanges, type Turn } from '@/features/chat/api'
import { ChatComposer } from '@/features/chat/composer'
import { ChatContext } from '@/features/chat/chat-context'
import { useChatDrafts } from '@/features/chat/chat-drafts'
import { resolveChatModel } from '@/features/chat/chat-model'
import { useChatAttachments } from '@/features/chat/use-chat-attachments'
import { createRequestId } from '@/features/uploads/upload-api'
import { ConversationList } from '@/features/chat/conversation-list'
import { ChatTranscript } from '@/features/chat/transcript'
import { emptyDock, fileTab, guideTab, openTab, PreviewDock, type DockState } from '@/features/chat/preview-dock'
import { ChatWorkspace } from '@/features/chat/workspace'
import { WorkspacePicker } from '@/features/chat/workspace-picker'
import { personalFiles, type Entry } from '@/features/personal-files/api'

type Props = { scope: string; browserClientId?: string; customClientId?: string; dataClientId?: string; localFileClientId?: string; canUpload: boolean; canReadFiles: boolean; canFeedback: boolean }

const agentListQuery = (scope: string) => queryOptions({
  queryKey: ['chat', scope, 'agents'],
  queryFn: async (context) => {
    await Promise.resolve()
    return chatApi.agents(context.signal)
  },
  staleTime: 3000,
})

const agentOptionsQuery = (scope: string, agentId: string) => queryOptions({
  queryKey: ['chat', scope, 'options', agentId],
  queryFn: async (context) => {
    await Promise.resolve()
    return chatApi.options(agentId, context.signal)
  },
  staleTime: 3000,
})

function unavailableTurn(error: unknown) {
  return error instanceof ChatRequestError && [401, 403, 404].includes(error.status)
}

export function ChatPage({ scope, browserClientId, customClientId, dataClientId, localFileClientId, canUpload, canReadFiles, canFeedback }: Props) {
  const client = useQueryClient()
  const [showSessions, setShowSessions] = useState(true)
  const [changingWorkspace, setChangingWorkspace] = useState(false)
  const [newFolders, setNewFolders] = useState<Record<string, Entry | null>>({})
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const storageKey = 'chat:last-session:' + scope
  const agentStorageKey = 'chat:last-new-agent:' + scope
  const [selected, setSelected] = useState<ChatSession | null>(null)
  const [sessionId, setSessionId] = useState<string | undefined>(() => {
    try {
      const saved = localStorage.getItem(storageKey)
      if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved
    } catch {
      // The current session can still be selected when storage is unavailable.
    }
    return undefined
  })
  const [newAgentId, setNewAgentId] = useState(() => {
    try { return localStorage.getItem(agentStorageKey) ?? '' }
    catch { return '' }
  })
  const [liveTurns, setLiveTurns] = useState(() => new Map<string, Turn>())
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(() => new Set())
  const [creating, setCreating] = useState(false)
  const [branching, setBranching] = useState(false)
  const branchPending = useRef(false)
  const [visible, setVisible] = useState(() => !document.hidden)
  const [older, setOlder] = useState<Turn[]>([])
  const [cursor, setCursor] = useState<string | null>()
  const [olderStatus, setOlderStatus] = useState<'idle' | 'loading' | 'error'>('idle')
  const previousPage = useRef<History | undefined>(undefined)
  const [previewDocks, setPreviewDocks] = useState<Record<string, DockState>>({})
  const dockKey = sessionId ?? 'new-conversation'
  const dock = previewDocks[dockKey] ?? emptyDock
  const autoOpenedFiles = useRef(new Map<string, Set<string>>())
  const fileAccess = useRef(canReadFiles)
  const progressActivity = useRef<{ turn?: Turn; changedAt: number }>({ changedAt: 0 })
  const runs = useRef(new Map<string, AbortController>())
  const newSessionRequest = useRef<AbortController | null>(null)
  const olderRequest = useRef<AbortController | null>(null)
  const previewToggle = useRef<HTMLButtonElement>(null)
  const conversationSearch = useRef<HTMLInputElement>(null)
  const agentList = useQuery(agentListQuery(scope))
  const agents = agentList.data?.items ?? []
  const busy = creating || Boolean(sessionId && runningIds.has(sessionId))
  const listKey = ['chat', scope, 'sessions', term]
  const sessions = useInfiniteQuery({
    queryKey: listKey,
    queryFn: async (context) => {
      await Promise.resolve()
      return chatApi.sessions(term, context.pageParam, context.signal)
    },
    initialPageParam: 0,
    getNextPageParam: (page) => page.next_offset ?? undefined,
    refetchInterval: (query) => query.state.data?.pages.some((page) =>
      page.items.some((row) => row.running && !runningIds.has(row.id))) ? 2500 : 15000,
  })
  const rows = [...new Map(sessions.data?.pages.flatMap((page) => page.items.map((row) => [row.id, row] as const))).values()]
  const listedSession = rows.find((row) => row.id === sessionId)
  const listedUnreadId = listedSession?.unread_turn_id
  const historyKey = ['chat', scope, 'history', sessionId]
  const history = useQuery({
    queryKey: historyKey,
    queryFn: async (context) => {
      await Promise.resolve()
      return chatApi.history(sessionId!, context.signal)
    },
    enabled: Boolean(sessionId),
  })
  // When a new reply pushes an already visible turn off the latest page, keep
  // that turn and the cursor preceding it until the user leaves this session.
  useLayoutEffect(() => {
    const previous = previousPage.current
    const page = history.data
    previousPage.current = page
    if (!previous || !page || previous.id !== page.id || !previous.turns.length) return
    const first = page.turns[0]
    const overlap = first ? previous.turns.findIndex((turn) =>
      (turn.root_id ?? turn.id) === (first.root_id ?? first.id)) : -1
    if (overlap > 0) {
      setOlder((items) => [...items, ...previous.turns.slice(0, overlap)])
      setCursor((value) => value === undefined ? previous.before : value)
    } else if (overlap < 0) {
      // A different client advanced past the whole page. Never show a gap.
      olderRequest.current?.abort()
      olderRequest.current = null
      setOlderStatus('idle')
      setOlder([])
      setCursor(undefined)
    }
  }, [history.data])
  const session = history.data ?? selected
  const agentId = session?.agent_id ?? (sessionId ? '' : agents.some((item) => item.id === newAgentId) ? newAgentId : agents[0]?.id ?? '')
  const agent = agents.find((item) => item.id === agentId)
  const draftKey = sessionId ?? 'new:' + agentId
  const drafts = useChatDrafts(scope, draftKey)
  const attachments = useChatAttachments(scope + ':' + draftKey)
  const workspaceQuery = useQuery({
    queryKey: ['personal-files', 'conversation', sessionId, 'workspace'],
    queryFn: ({ signal }) => personalFiles.conversation(sessionId!, 0, signal, 1),
    enabled: Boolean(sessionId && canReadFiles), staleTime: 3000,
  })
  const newFolderId = drafts.draft.workspace_folder_id
  const workspaceFolder = sessionId ? workspaceQuery.data?.folder : newFolders[draftKey]?.id === newFolderId ? newFolders[draftKey] : undefined
  const workspaceId = sessionId ? session?.workspace_folder_id ?? workspaceFolder?.id : newFolderId
  const draftFolder = useQuery({
    queryKey: ['personal-files', 'workspace-picker', scope],
    queryFn: ({ signal }) => personalFiles.tree(signal),
    enabled: Boolean(!sessionId && newFolderId && !workspaceFolder && canReadFiles), staleTime: 3000,
  })
  const activeFolder = workspaceFolder ?? (!sessionId ? draftFolder.data?.items.find((item) => item.id === newFolderId) : undefined)
  const availableAgentId = agent?.id ?? ''
  const agentOptions = useQuery({
    ...agentOptionsQuery(scope, agentId),
    enabled: Boolean(availableAgentId),
  })
  const loadAgentOptions = useCallback(() => {
    if (availableAgentId) void client.prefetchQuery(agentOptionsQuery(scope, availableAgentId))
  }, [availableAgentId, client, scope])
  const viewingKnowledge = dock.open && dock.active === 'knowledge'
  useEffect(() => {
    if (viewingKnowledge) loadAgentOptions()
  }, [loadAgentOptions, viewingKnowledge])
  const localTurn = sessionId ? liveTurns.get(sessionId) : undefined
  const persistedRun = history.data?.turns.find((turn) => turn.status === 'running')
  const progress = useQuery({
    queryKey: ['chat', scope, 'turn', sessionId, persistedRun?.id],
    queryFn: ({ signal }) => chatApi.turnState(sessionId!, persistedRun!.id, signal),
    enabled: Boolean(sessionId && persistedRun && !busy),
    refetchInterval: (query) => {
      const { data, error, fetchFailureCount } = query.state
      if (unavailableTurn(error) || (data && data.status !== 'running')) return false
      if (fetchFailureCount) return Math.min(1200 * 2 ** fetchFailureCount, 12_000)
      const now = Date.now()
      if (data !== progressActivity.current.turn || !progressActivity.current.changedAt) {
        progressActivity.current = { turn: data, changedAt: now }
      }
      const idle = now - progressActivity.current.changedAt
      return idle > 15_000 ? 6000 : idle > 6000 ? 3000 : 1200
    },
  })
  const progressUnavailable = unavailableTurn(progress.error)
  const live = localTurn ?? (persistedRun && progress.data?.id === persistedRun.id ? progress.data : undefined)
  const unreadId = history.data?.unread_turn_id
  const messages = new Map([...older, ...(history.data?.turns ?? [])].map((turn) => [turn.root_id ?? turn.id, turn]))
  if (live) messages.set(live.root_id ?? live.id, live)
  const turns = [...messages.values()]
  const viewingLatestResult = Boolean(unreadId && turns.some((turn) => turn.id === unreadId && turn.status === 'completed'))
  const contextTurn = turns.reduce<Turn | undefined>((latest, turn) =>
    !turn.inherited && turn.context_usage && (!latest || Date.parse(turn.created_at) >= Date.parse(latest.created_at)) ? turn : latest, undefined)
  const { model: activeModel, maxTokens } = resolveChatModel(agentOptions.data, drafts.draft.model, contextTurn)
  const currentRun = live ?? persistedRun
  const runningTurn = currentRun?.status === 'running' ? currentRun : undefined
  const generating = !progressUnavailable && Boolean(currentRun ? runningTurn : listedSession?.running)
  const waiting = !busy && generating
  const [stoppingSession, setStoppingSession] = useState<string>()
  const before = cursor === undefined ? history.data?.before : cursor

  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(search.trim()), 180)
    return () => window.clearTimeout(timer)
  }, [search])

  useEffect(() => {
    const controllers = runs.current
    return () => {
      newSessionRequest.current?.abort()
      for (const controller of controllers.values()) controller.abort()
      olderRequest.current?.abort()
    }
  }, [])

  useEffect(() => {
    const onVisibilityChange = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])

  useEffect(() => {
    if (!persistedRun || !progress.data || progress.data.status === 'running') return
    void client.invalidateQueries({ queryKey: ['personal-files', 'conversation', sessionId] })
    void client.invalidateQueries({ queryKey: ['chat', scope, 'history', sessionId] }, { cancelRefetch: false })
    void client.invalidateQueries({ queryKey: ['chat', scope, 'sessions'] }, { cancelRefetch: false })
  }, [client, scope, sessionId, persistedRun?.id, progress.data])

  useEffect(() => {
    if (!sessionId || runs.current.has(sessionId)) return
    const key = ['chat', scope, 'history', sessionId]
    const cached = client.getQueryData<History>(key)
    // The selected session's history and recovery snapshot already cover its active turn.
    if (cached && ((listedUnreadId && listedUnreadId !== cached.unread_turn_id) ||
        (listedSession?.running && !cached.running))) {
      void client.invalidateQueries({ queryKey: key }, { cancelRefetch: false })
    }
  }, [client, scope, sessionId, listedUnreadId, listedSession?.running])

  useEffect(() => {
    if (!visible || !viewingLatestResult || !sessionId || !unreadId) return
    const controller = new AbortController()
    void chatApi.markRead(sessionId, unreadId, controller.signal).then(() => {
      client.setQueriesData<InfiniteData<Awaited<ReturnType<typeof chatApi.sessions>>>>({ queryKey: ['chat', scope, 'sessions'] }, (cached) =>
        cached && { ...cached, pages: cached.pages.map((page) => ({ ...page, items: page.items.map((row) =>
          row.id === sessionId && row.unread_turn_id === unreadId ? { ...row, unread_turn_id: null } : row) })) })
      client.setQueryData<History>(['chat', scope, 'history', sessionId], (cached) =>
        cached?.unread_turn_id === unreadId ? { ...cached, unread_turn_id: null } : cached)
    }).catch((error: Error) => {
      if (!controller.signal.aborted) toast.error(error.message)
    })
    return () => controller.abort()
  }, [client, scope, sessionId, unreadId, visible, viewingLatestResult])

  const requestError = history.error ?? agentList.error ?? agentOptions.error ?? sessions.error ??
    (progressUnavailable ? progress.error : null)
  useEffect(() => {
    if (requestError) toast.error(requestError.message)
  }, [requestError])

  useEffect(() => {
    fileAccess.current = canReadFiles
    if (canReadFiles) return
    client.removeQueries({ queryKey: ['protected-file-preview'] })
    setPreviewDocks((current) => Object.fromEntries(Object.entries(current).map(([key, state]) => {
      const tabs = state.tabs.filter((tab) => tab.kind !== 'file' || tab.file.libraryId)
      const active = tabs.some((tab) => tab.id === state.active) ? state.active : tabs[0]?.id
      return [key, { ...state, tabs, active, open: state.open && Boolean(active) }]
    })))
  }, [canReadFiles, client])

  const openGeneratedFiles = useCallback((id: string, turnId: string, files: ChatFile[]) => {
    if (!fileAccess.current) return
    const seen = autoOpenedFiles.current.get(id) ?? new Set<string>()
    const tabs = files.filter((file) => file.origin === 'generated' && !seen.has(file.id)).map((file) => {
      seen.add(file.id)
      return fileTab({ ...file, url: chatApi.fileUrl(id, turnId, file.id) })
    })
    if (!tabs.length) return
    autoOpenedFiles.current.set(id, seen)
    setPreviewDocks((current) => ({
      ...current,
      [id]: tabs.reduce((state, tab) => openTab(state, tab), current[id] ?? emptyDock),
    }))
    void client.invalidateQueries({ queryKey: ['personal-files', 'conversation', id] })
    void client.invalidateQueries({ queryKey: ['personal-files', 'workspace-picker'] })
  }, [client])

  useEffect(() => {
    if (canReadFiles && sessionId && progress.data) {
      openGeneratedFiles(sessionId, progress.data.id, progress.data.files)
    }
  }, [canReadFiles, sessionId, progress.data, openGeneratedFiles])

  async function changeWorkspace(folder: Entry | null) {
    if (!sessionId) {
      drafts.update({ workspace_folder_id: folder?.id ?? null })
      setNewFolders((current) => ({ ...current, [draftKey]: folder }))
      return
    }
    const id = sessionId
    setChangingWorkspace(true)
    try {
      const updated = await chatApi.update(id, { workspace_folder_id: folder?.id ?? null })
      setSelected((current) => current?.id === id ? { ...current, ...updated } : current)
      client.setQueryData<History>(['chat', scope, 'history', id], (cached) => cached && { ...cached, ...updated })
      await client.invalidateQueries({ queryKey: ['personal-files', 'conversation', id] })
      void client.invalidateQueries({ queryKey: ['chat', scope, 'sessions'] })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '工作区切换失败')
    } finally {
      setChangingWorkspace(false)
    }
  }

  const fileOperations = currentRun?.trace?.filter((step) => step.kind === 'tool' &&
    step.name === 'operate_personal_files' && step.status === 'completed').length ?? 0
  useEffect(() => {
    if (sessionId && fileOperations) {
      void client.invalidateQueries({ queryKey: ['personal-files', 'conversation', sessionId] })
      void client.invalidateQueries({ queryKey: ['personal-files', 'workspace-picker', scope] })
    }
  }, [client, sessionId, scope, fileOperations])

  function selectSession(next: ChatSession | null) {
    setSelected(next)
    setSessionId(next?.id)
    try {
      if (next) localStorage.setItem(storageKey, next.id)
      else localStorage.removeItem(storageKey)
    } catch {
      // The runtime does not depend on browser storage.
    }
  }

  function rememberNewAgent(id: string) {
    setNewAgentId(id)
    try { localStorage.setItem(agentStorageKey, id) }
    catch { /* The selection still works for the current workspace. */ }
  }

  function changeSession(next: ChatSession | null, nextAgent?: string) {
    if (newSessionRequest.current || (next && next.id === sessionId)) return
    olderRequest.current?.abort()
    olderRequest.current = null
    setOlderStatus('idle')
    setOlder([])
    setCursor(undefined)
    selectSession(next)
    if (nextAgent) rememberNewAgent(nextAgent)
  }

  async function updateConversation(row: ChatSession, changes: SessionChanges) {
    const { title, pinned } = await chatApi.update(row.id, changes)
    setSelected((current) => current?.id === row.id ? { ...current, title, pinned } : current)
    client.setQueryData<typeof history.data>(['chat', scope, 'history', row.id], (cached) =>
      cached ? { ...cached, title, pinned } : cached)
    await client.invalidateQueries({ queryKey: ['chat', scope, 'sessions'] })
  }

  async function branchConversation(turn: Turn) {
    if (!sessionId || turn.status === 'running' || branchPending.current || newSessionRequest.current) return
    branchPending.current = true
    setBranching(true)
    try {
      const next = await chatApi.branch(sessionId, turn.id, createRequestId())
      changeSession(next)
      void client.invalidateQueries({ queryKey: ['chat', scope, 'sessions'] })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '创建分支失败')
    } finally {
      branchPending.current = false
      setBranching(false)
    }
  }

  async function deleteConversation(row: ChatSession) {
    await chatApi.delete(row.id)
    runs.current.get(row.id)?.abort()
    autoOpenedFiles.current.delete(row.id)
    drafts.clear(row.id)
    attachments.discard(scope + ':' + row.id)
    if (sessionId === row.id) changeSession(null)
    client.removeQueries({ queryKey: ['chat', scope, 'history', row.id] })
    client.removeQueries({ queryKey: ['chat', scope, 'turn', row.id] })
    setPreviewDocks((current) => {
      const next = { ...current }
      delete next[row.id]
      return next
    })
    await client.invalidateQueries({ queryKey: ['chat', scope, 'sessions'] })
  }

  async function loadOlder() {
    if (!sessionId || !before || olderRequest.current) return
    const controller = new AbortController()
    olderRequest.current = controller
    setOlderStatus('loading')
    const [result] = await Promise.allSettled([
      chatApi.history(sessionId, controller.signal, before),
      new Promise<void>((resolve) => window.setTimeout(resolve, 200)),
    ])
    if (controller.signal.aborted || olderRequest.current !== controller) return
    olderRequest.current = null
    if (result.status === 'rejected') {
      setOlderStatus('error')
      return
    }
    const batch = result.value
    setOlder((current) => [...batch.turns, ...current])
    setCursor(batch.before)
    setOlderStatus('idle')
  }

  function updateLive(id: string, update: (turn: Turn | undefined) => Turn | undefined) {
    setLiveTurns((current) => {
      const next = new Map(current)
      const turn = update(current.get(id))
      if (turn) next.set(id, turn)
      else next.delete(id)
      return next
    })
  }

  async function send(input: SendInput | RetryInput, accepted?: () => void) {
    if (!agentId || branchPending.current || changingWorkspace || newSessionRequest.current || (sessionId && (waiting || runs.current.has(sessionId)))) return
    const abort = new AbortController()
    function releaseNewSession() {
      if (newSessionRequest.current === abort) {
        newSessionRequest.current = null
        setCreating(false)
      }
    }
    let target = session
    if (!target) {
      if ('retry_turn_id' in input) return
      newSessionRequest.current = abort
      setCreating(true)
      try {
        target = await chatApi.create(agentId, abort.signal, drafts.draft.workspace_folder_id)
        if (abort.signal.aborted) {
          releaseNewSession()
          return
        }
        rememberNewAgent(agentId)
      } catch (error) {
        releaseNewSession()
        if (!abort.signal.aborted) toast.error(error instanceof Error ? error.message : '无法创建会话')
        return
      }
    }

    const current = target
    const id = current.id
    runs.current.set(id, abort)
    setRunningIds(new Set(runs.current.keys()))
    let subscribed = false
    let streamedTurn: Turn | undefined
    try {
      const privateCatalog = dataClientId && agentOptions.data?.data_connector_enabled !== false ? await readPrivateDataCatalog(client) : undefined
      if (abort.signal.aborted) return
      await chatApi.stream(id, { ...input, browser_client_id: browserClientId, custom_client_id: customClientId, data_client_id: dataClientId, local_file_client_id: localFileClientId,
        private_data_catalog: privateCatalog }, abort.signal, (event) => {
        if (event.type === 'start') {
          subscribed = true
          streamedTurn = event.turn
          updateLive(id, () => event.turn)
          accepted?.()
          if (event.turn.files.length) {
            void client.invalidateQueries({ queryKey: ['personal-files', 'conversation', id] }, { cancelRefetch: false })
          }
          if (newSessionRequest.current === abort) {
            const firstText = event.turn.text.trim().replace(/\s+/g, ' ') || event.turn.files[0]?.name || current.title
            const provisional = { ...current, title: Array.from(firstText).slice(0, 20).join('') }
            drafts.initializeSession(id, false)
            setPreviewDocks((currentDocks) => {
              const next = { ...currentDocks, [id]: currentDocks['new-conversation'] ?? emptyDock }
              delete next['new-conversation']
              return next
            })
            client.setQueryData<History>(['chat', scope, 'history', id], {
              ...provisional, running: true, turns: [event.turn], before: null,
            })
            client.setQueryData<InfiniteData<Awaited<ReturnType<typeof chatApi.sessions>>>>(['chat', scope, 'sessions', ''], (cached) =>
              cached && { ...cached, pages: cached.pages.map((page, index) => index === 0 ?
                { ...page, items: [provisional, ...page.items.filter((row) => row.id !== id)] } : page) })
            selectSession(provisional)
            releaseNewSession()
          }
        } else if (event.type === 'snapshot') {
          updateLive(id, () => event.turn)
          openGeneratedFiles(id, event.turn.id, event.turn.files)
        } else if (event.type === 'delta') {
          updateLive(id, (turn) => turn ? { ...turn, answer: turn.answer + event.text } : turn)
        } else if (event.type === 'context') {
          updateLive(id, (turn) => turn ? { ...turn, context_usage: event.context } : turn)
        } else if (event.type === 'trace') {
          updateLive(id, (turn) => {
            if (!turn) return turn
            const steps = new Map((turn.trace ?? []).map((step) => [step.id, step]))
            steps.set(event.step.id, event.step)
            return { ...turn, trace: [...steps.values()] }
          })
        } else if (event.type === 'file') {
          if (streamedTurn && !abort.signal.aborted) openGeneratedFiles(id, streamedTurn.id, [event.file])
          updateLive(id, (turn) => turn ? {
            ...turn,
            files: turn.files.some((file) => file.id === event.file.id)
              ? turn.files.map((file) => file.id === event.file.id ? event.file : file)
              : [...turn.files, event.file],
          } : turn)
          void client.invalidateQueries({ queryKey: ['protected-file-preview'], predicate: (query) =>
            query.queryKey.includes(chatApi.fileUrl(id, streamedTurn?.id ?? '', event.file.id)),
          })
          void client.invalidateQueries({ queryKey: ['personal-files', 'conversation', id] }, { cancelRefetch: false })
        } else if (event.type === 'question' || event.type === 'questions') {
          updateLive(id, (turn) => {
            if (!turn) return turn
            const questions = new Map((turn.questions ?? []).map((item) => [item.id, item]))
            for (const question of event.type === 'question' ? [event.question] : event.questions) questions.set(question.id, question)
            return { ...turn, questions: [...questions.values()] }
          })
        } else if (event.type === 'error') {
          updateLive(id, (turn) => turn ? { ...turn, status: 'failed', failure_message: event.message } : turn)
        } else {
          const status = event.type === 'stopped' ? 'interrupted' : 'completed'
          updateLive(id, (turn) => turn ? {
            ...turn, status, stopped_by_user: event.type === 'stopped' && event.stopped_by_user,
          } : turn)
        }
      })
    } catch (error) {
      if (!abort.signal.aborted) {
        if (subscribed) toast.info('实时连接已断开，正在恢复会话进度')
        else toast.error(error instanceof Error ? error.message : '消息发送失败')
        void client.invalidateQueries({ queryKey: ['chat', scope, 'options', agentId] })
      }
    } finally {
      if (newSessionRequest.current === abort && !subscribed && !abort.signal.aborted) {
        drafts.initializeSession(id, true)
        attachments.moveReadyTo(scope + ':' + id)
        selectSession(current)
      }
      releaseNewSession()
      if (!abort.signal.aborted) {
        if ('retry_turn_id' in input && streamedTurn) {
          const persisted = await chatApi.turnState(id, streamedTurn.id, abort.signal).catch(() => undefined)
          if (persisted) setOlder((items) => items.map((turn) =>
            (turn.root_id ?? turn.id) === (persisted.root_id ?? persisted.id) ? persisted : turn))
        }
        await Promise.all([
          client.invalidateQueries({ queryKey: ['chat', scope, 'history', id] }, { cancelRefetch: false }),
          client.invalidateQueries({ queryKey: ['chat', scope, 'sessions'] }, { cancelRefetch: false }),
          client.invalidateQueries({ queryKey: ['personal-files', 'conversation', id] }, { cancelRefetch: false }),
        ])
      }
      updateLive(id, () => undefined)
      runs.current.delete(id)
      setRunningIds(new Set(runs.current.keys()))
    }
  }

  function retryTurn(turn: Turn) {
    if (!sessionId || busy || waiting || generating || turn.status === 'running') return
    void send({ request_id: createRequestId(), retry_turn_id: turn.id })
  }

  function continueTurn(turn: Turn) {
    if (!sessionId || busy || waiting || generating || !['failed', 'interrupted'].includes(turn.status)) return
    void send({ request_id: createRequestId(), retry_turn_id: turn.id, continue_reply: true })
  }

  async function stop() {
    if (!sessionId || !generating || stoppingSession === sessionId) return
    const id = sessionId
    setStoppingSession(id)
    try {
      await chatApi.stopConversation(id, runningTurn?.id)
      await Promise.all([
        client.invalidateQueries({ queryKey: ['chat', scope, 'history', id] }),
        client.invalidateQueries({ queryKey: ['chat', scope, 'turn', id] }),
        client.invalidateQueries({ queryKey: ['chat', scope, 'sessions'] }),
      ])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '停止失败，请重试')
    } finally {
      setStoppingSession((current) => current === id ? undefined : current)
    }
  }

  async function supplement(text: string, requestId: string) {
    if (!sessionId || !runningTurn) throw new Error('本轮已结束，可作为下一条消息发送')
    const turnId = runningTurn.id
    const item = await chatApi.supplement(sessionId, turnId, requestId, text, runningTurn.answer.length)
    const append = (turn: Turn) => turn.id === turnId && !turn.supplements?.some((entry) => entry.id === item.id)
      ? { ...turn, supplements: [...(turn.supplements ?? []), item] } : turn
    updateLive(sessionId, (turn) => turn && append(turn))
    client.setQueryData<Turn>(['chat', scope, 'turn', sessionId, turnId], (turn) => turn && append(turn))
    client.setQueryData<History>(['chat', scope, 'history', sessionId], (cached) =>
      cached && { ...cached, turns: cached.turns.map(append) })
  }

  async function submitFeedback(turnId: string, rating: FeedbackRating, reason: string) {
    if (!sessionId) throw new Error('会话不可用')
    const feedback = await chatApi.feedback(sessionId, turnId, rating, reason)
    const withFeedback = (turn: Turn) => turn.id === turnId ? { ...turn, feedback } : turn
    client.setQueryData<typeof history.data>(['chat', scope, 'history', sessionId], (cached) =>
      cached ? { ...cached, turns: cached.turns.map(withFeedback) } : cached)
    setOlder((turns) => turns.map(withFeedback))
    updateLive(sessionId, (turn) => turn && withFeedback(turn))
    void client.invalidateQueries({ queryKey: ['evolution', scope] })
    return feedback
  }

  async function answer(turnId: string, batchId: string, response: QuestionnaireAnswers) {
    if (!sessionId) throw new Error('会话不可用')
    await chatApi.answerQuestionnaire(sessionId, turnId, batchId, response)
    void client.invalidateQueries({ queryKey: ['chat', scope, 'turn', sessionId, turnId] })
  }

  function updateDock(update: (current: DockState) => DockState) {
    setPreviewDocks((current) => ({ ...current, [dockKey]: update(current[dockKey] ?? emptyDock) }))
  }

  function showFile(turnId: string, file: ChatFile) {
    if (!sessionId || !canReadFiles) {
      toast.error('当前角色无查看附件的权限')
      return
    }
    const tab = fileTab({ ...file, url: chatApi.fileUrl(sessionId, turnId, file.id) })
    updateDock((current) => openTab(current, tab))
  }

  return (
    <ChatWorkspace
      preview={dock.open ? <PreviewDock dock={dock} sessionId={sessionId ?? undefined} workspace={activeFolder} canReadFiles={canReadFiles}
        scope={scope} libraries={agentOptions.isError ? [] : agentOptions.data?.libraries ?? []}
        librariesLoading={agentOptions.isFetching && !agentOptions.data}
        onChange={updateDock} onReturnFocus={() => previewToggle.current?.focus()} /> : undefined}
      sidebar={showSessions ? (
        <section id='chat-session-list' aria-label='会话列表' className='flex h-full min-h-0 min-w-0 flex-col bg-background'>
          <div className='shrink-0 px-3 pb-2'>
            <div className='flex h-14 items-center'>
              <Button className='w-full rounded-lg' disabled={creating}
                onClick={() => changeSession(null)}><Plus />新会话</Button>
            </div>
            <InputGroup className='h-9 rounded-lg border-border bg-background'>
              <InputGroupInput ref={conversationSearch} type='search' value={search} maxLength={128}
                aria-label='搜索会话' placeholder='搜索会话' onChange={(event) => setSearch(event.target.value)} />
              <InputGroupAddon><Search aria-hidden='true' /></InputGroupAddon>
            </InputGroup>
          </div>
          <ScrollArea className='min-h-0 min-w-0 flex-1' viewportClassName='[&>div]:!block [&>div]:min-w-0'>
            <div className='space-y-4 px-2 pb-4'>
              {sessions.isPending && !rows.length && Array.from({ length: 5 }, (_, index) => (
                <div key={index} className='flex h-9 items-center gap-2 px-2'><Skeleton className='h-4 w-3/5' /><Skeleton className='ml-auto h-3 w-12' /></div>
              ))}
              <ConversationList sessions={rows} selectedId={sessionId} runningIds={runningIds}
                disabled={creating} onSelect={changeSession} onUpdate={updateConversation} onDelete={deleteConversation}
                onReturnFocus={() => conversationSearch.current?.focus()} />
              {sessions.data?.pages[0]?.items.length === 0 && (
                <p className='px-2 py-3 text-xs text-muted-foreground'>{term ? '没有匹配的会话' : '暂无会话'}</p>
              )}
              {sessions.isError && <Button size='sm' variant='ghost' onClick={() => void sessions.refetch()}>重新加载</Button>}
              {sessions.hasNextPage && <Button size='sm' variant='ghost' className='w-full' disabled={sessions.isFetchingNextPage}
                onClick={() => void sessions.fetchNextPage()}>加载更多</Button>}
            </div>
          </ScrollArea>
        </section>
      ) : undefined}
    >
      <section aria-label='智能体对话' className={'chat-pane flex h-full min-h-0 min-w-0 flex-col bg-background ' +
        (sessionId ? 'chat-conversation' : 'chat-new')}>
        <div className='chat-toolbar flex h-14 shrink-0 items-center justify-between gap-2 px-3'>
          <div className='flex min-w-0 items-center gap-1'>
            <Button type='button' size='icon' variant='ghost' aria-label={showSessions ? '收起会话列表' : '打开会话列表'}
              title={showSessions ? '收起会话列表' : '打开会话列表'} aria-expanded={showSessions} aria-controls={showSessions ? 'chat-session-list' : undefined}
              onClick={() => setShowSessions((current) => !current)}><PanelLeft /></Button>
            <ChatAgentPicker agents={agents} value={agentId} unavailableName={session?.agent_name}
              loading={agentList.isPending} disabled={creating}
              onOpen={() => void client.prefetchQuery(agentListQuery(scope))} onSelect={(id) => changeSession(null, id)} />
            <ChatContext usage={contextTurn?.context_usage} maxTokens={maxTokens} />
          </div>
          <div className='flex min-w-0 items-center gap-2'>
            <WorkspacePicker scope={scope} value={workspaceId} folder={activeFolder} enabled={canReadFiles}
              disabled={busy || waiting || generating || changingWorkspace || Boolean(sessionId && history.isPending)}
              onChange={(folder) => void changeWorkspace(folder)} />
          <Button ref={previewToggle} size='icon' variant='ghost' className='size-9' aria-label={dock.open ? '收起右侧面板' : '打开右侧面板'} title='右侧面板'
            aria-expanded={dock.open} aria-controls={dock.open ? 'chat-call-preview' : undefined}
            onClick={() => updateDock((current) => current.open ? { ...current, open: false } :
              current.tabs.length ? { ...current, open: true } : openTab(current, guideTab))}><PanelRight /></Button>
          </div>
        </div>
        {history.isError && (
          <Button size='sm' variant='ghost' className='mt-2 self-center' onClick={() => void history.refetch()}>重新加载会话</Button>
        )}
        {agentList.isError && (
          <Button size='sm' variant='ghost' className='mt-2 self-center' onClick={() => void agentList.refetch()}>重新加载智能体</Button>
        )}
        <ChatTranscript key={'transcript:' + (sessionId ?? 'new')} turns={turns} agentName={agent?.name ?? session?.agent_name}
          description={agent?.description || (agentList.isSuccess && !agents.length && !session ? '发布一个智能体后，即可在这里开始对话。' : undefined)}
          loading={Boolean(sessionId && history.isPending && !live)} olderStatus={olderStatus}
          canLoadOlder={Boolean(before)} onLoadOlder={() => void loadOlder()} retryDisabled={busy || waiting || generating || !sessionId}
          branchDisabled={creating || branching || changingWorkspace || !sessionId} onBranch={(turn) => void branchConversation(turn)}
          onRetry={retryTurn} onContinue={continueTurn} onFeedback={canFeedback ? submitFeedback : undefined} onPreview={showFile} onAnswer={answer} />
        <ChatComposer key={'composer:' + draftKey} options={agentOptions.data} activeModel={activeModel} draft={drafts.draft} onDraftChange={drafts.update}
          attachments={attachments} canReadFiles={canReadFiles} onOpenOptions={loadAgentOptions}
          disabled={branching || changingWorkspace || !agent || history.isError || agentOptions.isLoadingError || progressUnavailable} busy={busy} waiting={waiting}
          canUpload={canUpload} canStop={generating && stoppingSession !== sessionId}
          onStop={() => void stop()} onSend={send}
          onSupplement={runningTurn && runningTurn.accepts_supplements !== false ? supplement : undefined} />
      </section>
    </ChatWorkspace>
  )
}
