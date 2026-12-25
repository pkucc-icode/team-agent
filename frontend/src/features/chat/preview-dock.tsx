import { BookOpen, FolderOpen, Plus, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { FileTypeIcon } from '@/components/file-type-icon'
import { FilePreviewSkeleton } from '@/components/file-preview-feedback'
import { Item, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import type { ChatFile, ChatLibrary } from './api'
import { KnowledgeTree } from './knowledge-tree'
import { personalFiles, type Entry } from '@/features/personal-files/api'
import { ConversationDirectory } from '@/features/personal-files/conversation-directory'
import { libraryPath } from '@/features/knowledge/api'

type PreviewFile = ChatFile & { url: string; libraryId?: string }
type PreviewTab =
  | { id: 'new'; kind: 'new'; title: string }
  | { id: 'directory'; kind: 'directory'; title: string }
  | { id: 'knowledge'; kind: 'knowledge'; title: string }
  | { id: string; kind: 'file'; title: string; file: PreviewFile }

export type DockState = { open: boolean; active?: string; tabs: PreviewTab[] }

export const emptyDock: DockState = { open: false, tabs: [] }
export const guideTab: PreviewTab = { id: 'new', kind: 'new', title: '新标签页' }
export const directoryTab: PreviewTab = { id: 'directory', kind: 'directory', title: '工作区' }
const knowledgeTab: PreviewTab = { id: 'knowledge', kind: 'knowledge', title: '知识库' }
const guideEntries = [
  { tab: knowledgeTab, label: '知识库', icon: BookOpen },
  { tab: directoryTab, label: '工作区', icon: FolderOpen },
]

export function openTab(dock: DockState, tab: PreviewTab, replaceGuide = false): DockState {
  const alreadyOpen = dock.tabs.some((item) => item.id === tab.id)
  const guideIndex = replaceGuide && tab.kind !== 'new' ? dock.tabs.findIndex((item) => item.kind === 'new') : -1
  let tabs = dock.tabs
  if (guideIndex >= 0) {
    tabs = alreadyOpen ? tabs.filter((item) => item.kind !== 'new') :
      tabs.map((item, index) => index === guideIndex ? tab : item)
  } else if (!alreadyOpen) {
    tabs = [...tabs, tab]
  }
  return { open: true, active: tab.id, tabs }
}

export function closeTab(dock: DockState, id: string): DockState {
  const index = dock.tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return dock
  const tabs = dock.tabs.filter((tab) => tab.id !== id)
  return {
    open: tabs.length > 0,
    active: dock.active === id ? (tabs[index] ?? tabs[index - 1])?.id : dock.active,
    tabs,
  }
}

export function fileTab(file: PreviewFile): PreviewTab {
  return { id: 'file:' + file.id, kind: 'file', title: file.name, file }
}

const FilePreview = lazy(() => import('@/components/file-preview').then((module) => ({ default: module.FilePreview })))

type Props = {
  dock: DockState
  sessionId?: string
  workspace?: Entry | null
  scope: string
  libraries: ChatLibrary[]
  librariesLoading: boolean
  canReadFiles: boolean
  onChange: (update: (current: DockState) => DockState) => void
  onReturnFocus: () => void
}

export function PreviewDock({ dock, sessionId, workspace, scope, libraries, librariesLoading, canReadFiles, onChange, onReturnFocus }: Props) {
  const strip = useRef<HTMLDivElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const tab = strip.current?.querySelector('[role="tab"][data-state="active"]')
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [dock.active])

  function close(id: string, restoreFocus: boolean) {
    onChange((current) => closeTab(current, id))
    if (restoreFocus) requestAnimationFrame(() => {
      const target = strip.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]') ?? addButton.current
      if (target) target.focus()
      else onReturnFocus()
    })
  }

  return (
    <aside id='chat-call-preview' aria-label='右侧标签页' className='chat-rail flex h-full min-h-0 min-w-0 flex-col bg-sidebar'>
      <Tabs value={dock.active ?? ''} onValueChange={(active) => onChange((current) => ({ ...current, active }))}
        className='min-h-0 min-w-0 flex-1 gap-0'>
        <div className='flex h-14 min-w-0 shrink-0 items-center gap-1 border-b border-slate-200/80 px-2'>
          <ScrollArea orientation='horizontal' className='min-w-0 flex-1'
            viewportClassName='!overflow-y-hidden' ref={strip}>
            <TabsList aria-label='预览标签页' className='h-9 min-w-max justify-start gap-1 rounded-none bg-transparent px-1 py-0.5'>
              {dock.tabs.map((tab) => (
                <div key={tab.id} className={cn('flex min-w-0 max-w-48 shrink-0 items-center rounded-lg',
                  dock.active === tab.id
                    ? 'chat-preview-current bg-sidebar-selected text-foreground shadow-menu-current'
                    : 'hover:bg-sidebar-accent')}>
                  <TabsTrigger value={tab.id} title={tab.title}
                    className='h-8 min-w-0 justify-start px-2 text-[13px] data-[state=active]:bg-transparent data-[state=active]:text-foreground group-data-[variant=default]/tabs-list:data-[state=active]:shadow-none'
                    onKeyDown={(event) => {
                      if (event.key !== 'Delete') return
                      event.preventDefault()
                      close(tab.id, true)
                    }}>
                    {tab.kind === 'file' && <FileTypeIcon file={tab.file} className='size-3.5' />}
                    {tab.kind === 'directory' && <FolderOpen className='size-3.5' />}
                    {tab.kind === 'knowledge' && <BookOpen className='size-3.5' />}
                    <span className='min-w-0 truncate'>{tab.title}</span>
                  </TabsTrigger>
                  <Button type='button' variant='ghost' size='icon-xs' className='me-0.5 shrink-0'
                    tabIndex={-1} aria-label={'关闭标签页 ' + tab.title}
                    title={'关闭 ' + tab.title} onClick={() => close(tab.id, false)}><X /></Button>
                </div>
              ))}
            </TabsList>
          </ScrollArea>
          <Button ref={addButton} type='button' size='icon-sm' variant='ghost' aria-label='新建标签页'
            title='新建标签页' onClick={() => onChange((current) => openTab(current, guideTab))}><Plus /></Button>
          <Button type='button' size='icon-sm' variant='ghost' aria-label='收起右侧面板'
            title='收起右侧面板' onClick={() => {
              onChange((current) => ({ ...current, open: false }))
              onReturnFocus()
            }}><X /></Button>
        </div>
        {dock.tabs.map((tab) => (
          <TabsContent key={tab.id} value={tab.id} forceMount={tab.kind === 'knowledge' ? true : undefined}
            className='min-h-0 min-w-0 overflow-hidden data-[state=inactive]:hidden'>
            {tab.kind === 'file' ? (
              (tab.file.libraryId ? libraries.some((item) => item.id === tab.file.libraryId) : canReadFiles) &&
                <AttachmentPreview file={tab.file} />
            ) : (
              <ScrollArea className='h-full min-w-0' viewportClassName='[&>div]:!block'>
                <div className='min-w-0 p-3'>
                  {tab.kind === 'knowledge' && (
                    <KnowledgeTree libraries={libraries} scope={scope} loading={librariesLoading}
                      onPreview={(library, document) => onChange((current) => openTab(current, fileTab({
                        ...document, id: 'knowledge:' + document.id, libraryId: library.id,
                        url: '/api/v1' + libraryPath(library.id) + '/documents/' + encodeURIComponent(document.id) + '/download',
                      })))} />
                  )}
                  {tab.kind === 'new' && (
                    <div className='space-y-2'>
                      {guideEntries.map(({ tab: entry, label, icon: Icon }) => (
                        <Item key={entry.id} size='sm' variant='outline' asChild className='w-full rounded-lg border-slate-200/80 bg-background/80 text-start hover:bg-background hover:shadow-control'>
                          <button type='button' onClick={() => onChange((current) => openTab(current, entry, true))}>
                            <ItemMedia variant='icon' className='rounded-lg border-transparent bg-accent text-primary'><Icon className='size-4' /></ItemMedia>
                            <ItemContent><ItemTitle>{label}</ItemTitle></ItemContent>
                          </button>
                        </Item>
                      ))}
                    </div>
                  )}
                  {tab.kind === 'directory' && <ConversationDirectory key={(sessionId ?? 'new') + ':' + (workspace?.id ?? '')} sessionId={sessionId} workspace={workspace} canRead={canReadFiles}
                    preview={(entry) => onChange((current) => openTab(current, fileTab({
                      id: entry.id, name: entry.name, size: entry.size ?? 0,
                      content_type: entry.content_type ?? 'application/octet-stream', url: personalFiles.download(entry.id),
                    })))} />}
                </div>
              </ScrollArea>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </aside>
  )
}

function AttachmentPreview({ file }: { file: PreviewFile }) {
  return (
    <div className='h-full min-h-0 min-w-0 bg-background p-3'>
      <Suspense fallback={<FilePreviewSkeleton />}>
        <FilePreview source={file} showDownload />
      </Suspense>
    </div>
  )
}
