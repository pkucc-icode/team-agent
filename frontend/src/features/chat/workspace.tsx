import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useDefaultLayout } from 'react-resizable-panels'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'

const layoutStorage = {
  getItem(key: string) {
    try { return localStorage.getItem(key) } catch { return null }
  },
  setItem(key: string, value: string) {
    try { localStorage.setItem(key, value) } catch { /* Layout remains adjustable without storage. */ }
  },
}

export function ChatWorkspace({ sidebar, children, preview }: {
  sidebar?: ReactNode
  children: ReactNode
  preview?: ReactNode
}) {
  const workspace = useRef<HTMLDivElement>(null)
  const [horizontal, setHorizontal] = useState(false)
  useLayoutEffect(() => {
    const element = workspace.current
    if (!element) return
    const update = () => setHorizontal(element.clientWidth >= 700)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const orientation = horizontal ? 'horizontal' : 'vertical'
  const ids = [...(sidebar ? ['chat-list'] : []), 'chat-main', ...(preview ? ['chat-preview'] : [])]
  const layout = useDefaultLayout({
    id: 'agent-chat-' + orientation + '-' + ids.join('-'),
    storage: layoutStorage,
    panelIds: ids,
    onlySaveAfterUserInteractions: true,
  })

  return (
    <div ref={workspace} className='h-[calc(100dvh-4rem)] min-h-[32rem] md:h-dvh w-full min-w-0 overflow-hidden bg-background'>
      <ResizablePanelGroup orientation={orientation} defaultLayout={layout.defaultLayout} onLayoutChanged={layout.onLayoutChanged}
        className='min-h-0 min-w-0'>
        {sidebar && <><ResizablePanel id='chat-list' className='min-h-0 min-w-0'
          defaultSize={horizontal ? 224 : 156} minSize={horizontal ? 144 : 128} maxSize={horizontal ? 440 : 256}
          groupResizeBehavior='preserve-pixel-size'>
          {sidebar}
        </ResizablePanel>
        <ResizableHandle aria-label='调整会话列表尺寸' className='shrink-0 bg-slate-200 transition-colors hover:bg-primary/40 focus-visible:bg-primary/40 motion-reduce:transition-none' />
        </>}
        <ResizablePanel id='chat-main' className='min-h-0 min-w-0' minSize={horizontal ? 264 : 220}>
          {children}
        </ResizablePanel>
        {preview && (
          <>
            <ResizableHandle aria-label='调整右侧面板尺寸' className='shrink-0 bg-slate-200 transition-colors hover:bg-primary/40 focus-visible:bg-primary/40 motion-reduce:transition-none' />
            <ResizablePanel id='chat-preview' className='min-h-0 min-w-0'
              defaultSize={horizontal ? 320 : 196} minSize={horizontal ? 216 : 140} maxSize={horizontal ? '55%' : '60%'}
              groupResizeBehavior='preserve-pixel-size'>
              {preview}
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>
    </div>
  )
}
