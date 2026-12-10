import { PersonalFilesPage } from '@/features/personal-files'
import { useChatBrowser } from '@/features/browser-extension/use-chat-browser'
import { AutomationPage } from '@/features/automation'
import { EvolutionPage } from '@/features/evolution'
import { ApprovalsPage } from '@/features/approvals'
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { AppSidebar } from '@/components/layout/app-sidebar'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { SearchDialog } from '@/components/search-dialog'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { LayoutProvider } from '@/context/layout-provider'
import { AgentsPage } from '@/features/agents'
import { SkillsPage } from '@/features/skills'
import { ExpertTeamsPage } from '@/features/expert-teams'
import { hasPermission, type IdentitySession, SessionGate } from '@/features/identity'
import { Link, useRoute } from '@/lib/router'
import { ConnectorsPage } from '@/pages/connectors'
import { BrowserDataCard } from '@/features/browser-extension/data-card'
import { KnowledgePage } from '@/pages/knowledge'
import { OperationsPage } from '@/pages/operations'
import { OverviewPage } from '@/pages/overview'
import { PlatformSettingsPage } from '@/pages/platform-settings'
import { ResourceListPage } from '@/pages/resource-list'
import { RolePermissionsPage } from '@/pages/role-permissions'
import { UserDirectoryPage } from '@/pages/user-directory'
import { WorkflowPage } from '@/pages/workflow'
import { useConnectors, useModules, useOverview } from '@/state/queries'

const ChatPage = lazy(() => import('@/pages/chat').then((module) => ({ default: module.ChatPage })))

export function App() {
  const sessionClient = useQueryClient()
  return (
    <SessionGate>
      {(session) => {
        const scope = JSON.stringify([session.tenant_id, session.user_id])
        const accessScope = JSON.stringify([scope, session.role, session.permissions])
        return <ScopedWorkspace key={accessScope} scope={scope} session={session} sessionClient={sessionClient} />
      }}
    </SessionGate>
  )
}

type WorkspaceProps = {
  scope: string
  session: IdentitySession
  sessionClient: QueryClient
}

function ScopedWorkspace(props: WorkspaceProps) {
  const [client] = useState(() => new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 } },
  }))

  // StrictMode replays cleanup; dispose the cache only if this workspace stays unmounted.
  const disposeTimer = useRef<number | undefined>(undefined)
  useEffect(() => {
    window.clearTimeout(disposeTimer.current)
    return () => { disposeTimer.current = window.setTimeout(() => client.clear(), 0) }
  }, [client])

  return (
    <QueryClientProvider client={client}>
      <Workspace {...props} />
    </QueryClientProvider>
  )
}

function Workspace({ scope, session, sessionClient }: WorkspaceProps) {
  const locationRoute = useRoute()
  const [route, folderId] = locationRoute.startsWith('personal-files/') ? locationRoute.split('/', 2) : [locationRoute]
  const queryClient = useQueryClient()
  const modules = useModules()
  const overview = useOverview(scope, route === 'overview')
  const connectors = useConnectors(route === 'connectors')
  const { clientId: browserClientId } = useChatBrowser(scope, hasPermission(session, 'agents.read'))

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [route])

  const list = modules.data ?? []
  const current = list.find((item) => item.id === route)
  const loading = modules.isPending
  const failure = modules.error
  const busy = modules.isFetching || overview.isFetching

  function refresh() {
    void queryClient.invalidateQueries()
  }

  function can(permission: string) {
    return hasPermission(session, permission)
  }

  function content() {
    if (loading) {
      return (
        <div className='flex flex-col gap-4' role='status' aria-label='正在加载工作台'>
          <Skeleton className='h-24 w-full' />
          <Skeleton className='h-64 w-full' />
        </div>
      )
    }

    if (failure) {
      return (
        <Alert variant='destructive'>
          <AlertTitle>无法加载工作台</AlertTitle>
          <AlertDescription className='flex flex-col items-start gap-3'>
            {failure.message}
            <Button variant='outline' size='sm' onClick={refresh}>
              重新连接
            </Button>
          </AlertDescription>
        </Alert>
      )
    }

    if (!current) {
      return (
        <div className='flex flex-col items-start gap-3'>
          <p className='text-muted-foreground'>模块不存在</p>
          <Button asChild>
            <Link to='/overview'>返回概览</Link>
          </Button>
        </div>
      )
    }

    if (route === 'personal-files') return can('uploads.read')
      ? <PersonalFilesPage selectedFolder={folderId ?? null} writable={can('uploads.write')}
        canAddToKnowledge={can('knowledge.read') && can('knowledge.write')} />
      : <Alert><AlertDescription>当前角色无法读取个人文件</AlertDescription></Alert>
    if (route === 'overview') {
      if (overview.isPending) return <Skeleton className='h-56 w-full' aria-label='正在加载概览' />
      if (overview.isError) return <Alert variant='destructive'>
        <AlertTitle>无法加载概览</AlertTitle>
        <AlertDescription><Button size='sm' variant='outline' onClick={() => void overview.refetch()}>重新加载</Button></AlertDescription>
      </Alert>
      return <OverviewPage data={overview.data} />
    }
    if (route === 'approvals') return <ApprovalsPage scope={scope} canReview={can('approvals.review')} />
    if (route === 'teams') {
      return can('agents.read') ? <ExpertTeamsPage scope={scope} canWrite={can('agents.write')} />
        : <Alert><AlertDescription>当前角色无法查看专家团</AlertDescription></Alert>
    }
    if (route === 'agents') {
      return can('agents.read') ? <AgentsPage scope={scope} canWrite={can('agents.write')} canShare={can('agents.share')} canCreateTeam={can('agents.create_team')} />
        : <Alert><AlertDescription>当前角色无法查看智能体</AlertDescription></Alert>
    }
    if (route === 'skills') {
      return can('agents.read') ? <SkillsPage scope={scope} canWrite={can('agents.write')} canShare={can('skills.share')} />
        : <Alert><AlertDescription>当前角色无法查看技能库</AlertDescription></Alert>
    }
    if (route === 'chat') return can('agents.read')
      ? <Suspense fallback={<Skeleton className='h-40 w-full' />}>
        <ChatPage key={scope} scope={scope} browserClientId={browserClientId} canUpload={can('uploads.write')} canReadFiles={can('uploads.read')}
          canFeedback={can('agents.write')} />
      </Suspense>
      : <Alert><AlertDescription>当前角色无法使用智能体对话</AlertDescription></Alert>
    if (route === 'workflow') return <WorkflowPage />
    if (route === 'automation') return can('agents.read')
      ? <AutomationPage canWrite={can('agents.write')} />
      : <Alert><AlertDescription>当前角色无法查看自动化任务</AlertDescription></Alert>
    if (route === 'evolution') return can('agents.read')
      ? <EvolutionPage key={scope} scope={scope} canWrite={can('agents.write')} canShare={can('agents.share')}
        canConfigure={can('platform.write')} canUpload={can('uploads.write') && can('uploads.read')}
        canReadFiles={can('uploads.read')} canReadKnowledge={can('knowledge.read')} />
      : <Alert><AlertDescription>当前角色无法查看进化中心</AlertDescription></Alert>
    if (route === 'collaboration') return can('agents.read')
      ? <OperationsPage scope={scope} canWrite={can('agents.write')} />
      : <Alert><AlertDescription>当前角色无法访问任务看板</AlertDescription></Alert>
    if (route === 'knowledge') {
      return <KnowledgePage scope={scope} canWrite={can('knowledge.write')} canShare={can('knowledge.share')}
        canUpload={can('uploads.write') && can('uploads.read')} />
    }
    if (route === 'connectors') {
      if (connectors.isPending) return <Skeleton className='h-48 w-full' aria-label='正在加载连接器' />
      if (connectors.isError) return <Alert variant='destructive'>
        <AlertTitle>无法加载连接器</AlertTitle>
        <AlertDescription><Button size='sm' variant='outline' onClick={() => void connectors.refetch({ cancelRefetch: false })}>重新加载</Button></AlertDescription>
      </Alert>
      return <ConnectorsPage plugin={connectors.data} />
    }
    if (route === 'users') {
      return can('identity.manage') ? <UserDirectoryPage session={session} sessionClient={sessionClient} />
        : <Alert><AlertDescription>当前角色无法访问用户管理</AlertDescription></Alert>
    }
    if (route === 'roles') {
      return can('identity.manage') ? <RolePermissionsPage session={session} sessionClient={sessionClient} />
        : <Alert><AlertDescription>当前角色无法管理角色权限</AlertDescription></Alert>
    }
    if (route === 'platform')
      return <PlatformSettingsPage scope={scope}
        canRead={can('platform.read')} canWrite={can('platform.write')} />
    return <ResourceListPage key={current.id} item={current} />
  }

  if (route === 'browser-data-settings') {
    return (
      <main className='mx-auto w-full max-w-3xl p-4'>
        {can('agents.read') ? <BrowserDataCard manage /> :
          <Alert><AlertDescription>当前角色无法管理浏览器数据连接器</AlertDescription></Alert>}
      </main>
    )
  }

  return (
    <LayoutProvider>
      <TooltipProvider delayDuration={0}>
        <SidebarProvider>
          <AppSidebar session={session} sessionClient={sessionClient} />
          <SidebarInset>
            <Header fixed>
              <div className='min-w-0'>
                <h1 className='truncate text-base font-semibold'>{current?.title ?? '工作台'}</h1>
                {route === 'personal-files' &&
                  <p className='truncate text-xs text-muted-foreground' title='存放用户上传或智能体工作时产生的文件'>
                    存放用户上传或智能体工作时产生的文件
                  </p>}
              </div>
              <div className='ms-auto flex shrink-0 items-center gap-2'>
                {route === 'overview' && (
                  <Button variant='outline' size='sm' disabled={busy} onClick={refresh}>
                    <RefreshCw className={busy ? 'animate-spin' : undefined} />
                    {busy ? '刷新中' : '刷新'}
                  </Button>
                )}
                <SearchDialog modules={list} />
              </div>
            </Header>
            <Main fluid={route === 'chat' || route === 'automation' || route === 'personal-files' || route === 'collaboration'}>{content()}</Main>
          </SidebarInset>
        </SidebarProvider>
      </TooltipProvider>
    </LayoutProvider>
  )
}
