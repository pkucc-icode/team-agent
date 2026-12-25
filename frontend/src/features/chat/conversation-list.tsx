import { LoaderCircle, Pencil, Pin, PinOff, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { ChatSession, SessionChanges } from './api'

const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })

function groupSessions(sessions: ChatSession[]) {
  const now = new Date()
  const today = dateFormat.format(now)
  now.setDate(now.getDate() - 1)
  const yesterday = dateFormat.format(now)
  const groups = new Map<string, ChatSession[]>([['置顶', []]])
  for (const session of sessions) {
    const date = dateFormat.format(new Date(session.updated_at))
    const label = session.pinned ? '置顶' : date === today ? '今天' : date === yesterday ? '昨天' : date
    const rows = groups.get(label) ?? []
    rows.push(session)
    groups.set(label, rows)
  }
  return Array.from(groups).filter(([, rows]) => rows.length)
}

type Props = {
  sessions: ChatSession[]
  selectedId?: string
  runningIds: ReadonlySet<string>
  disabled: boolean
  onSelect: (session: ChatSession) => void
  onUpdate: (session: ChatSession, changes: SessionChanges) => Promise<void>
  onDelete: (session: ChatSession) => Promise<void>
  onReturnFocus: () => void
}

export function ConversationList({ sessions, selectedId, runningIds, disabled, onSelect, onUpdate, onDelete, onReturnFocus }: Props) {
  const [dialog, setDialog] = useState<{ kind: 'rename' | 'delete'; row: ChatSession } | null>(null)
  const [title, setTitle] = useState('')
  const [pending, setPending] = useState(false)

  async function perform(action: () => Promise<void>, message: string) {
    setPending(true)
    try {
      await action()
      setDialog(null)
      toast.success(message)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '操作失败，请重试')
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      {groupSessions(sessions).map(([group, rows]) => (
        <section key={group} aria-label={group} className='min-w-0 space-y-1'>
          <h3 className='px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground'>{group}</h3>
          <ul className='space-y-0.5'>
            {rows.map((row) => {
              const running = row.running || runningIds.has(row.id)
              const unread = !running && Boolean(row.unread_turn_id)
              const label = [row.title, row.agent_name, running ? '执行中' : unread ? '查看未读结果' : ''].filter(Boolean).join('，')
              return (
                <li key={row.id} className='min-w-0'>
                  <ContextMenu>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <ContextMenuTrigger asChild disabled={disabled}>
                          <Button variant='ghost' size='sm'
                            aria-current={row.id === selectedId ? 'true' : undefined}
                            aria-label={label} className='h-9 w-full min-w-0 max-w-full justify-start overflow-hidden rounded-lg px-2.5 text-start font-normal text-foreground
                              hover:bg-neutral-50 hover:shadow-control active:bg-neutral-100 data-[state=open]:bg-neutral-100
                              aria-[current=true]:bg-neutral-100 aria-[current=true]:font-medium aria-[current=true]:shadow-session-current'
                            disabled={disabled} onClick={() => onSelect(row)}>
                            {running && <LoaderCircle aria-hidden='true' className='size-3.5 animate-spin text-primary motion-reduce:animate-none' />}
                            {unread && <span aria-hidden='true' className='size-2 shrink-0 rounded-full bg-primary' />}
                            <span className='min-w-0 flex-1 truncate'>{row.title}</span>
                            <span className='min-w-0 max-w-[35%] shrink-0 truncate text-xs font-normal text-muted-foreground'>{row.agent_name}</span>
                          </Button>
                        </ContextMenuTrigger>
                      </TooltipTrigger>
                      <TooltipContent side='right' className='max-w-64 [overflow-wrap:anywhere]'>{label}</TooltipContent>
                    </Tooltip>
                    <ContextMenuContent>
                      <ContextMenuItem className='gap-2' disabled={pending} onSelect={() => void perform(
                        () => onUpdate(row, { pinned: !row.pinned }), row.pinned ? '已取消置顶' : '已置顶',
                      )}>
                        {row.pinned ? <PinOff className='size-4' /> : <Pin className='size-4' />}
                        {row.pinned ? '取消置顶' : '置顶'}
                      </ContextMenuItem>
                      <ContextMenuItem className='gap-2' disabled={pending} onSelect={() => {
                        setTitle(row.title)
                        setDialog({ kind: 'rename', row })
                      }}><Pencil className='size-4' />重命名</ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem className='gap-2 text-destructive focus:text-destructive' disabled={pending}
                        onSelect={() => setDialog({ kind: 'delete', row })}>
                        <Trash2 className='size-4' />删除
                      </ContextMenuItem>
                    </ContextMenuContent>
                  </ContextMenu>
                </li>
              )
            })}
          </ul>
        </section>
      ))}

      <Dialog open={dialog?.kind === 'rename'} onOpenChange={(open) => { if (!open && !pending) setDialog(null) }}>
        <DialogContent className='sm:max-w-sm' onCloseAutoFocus={(event) => { event.preventDefault(); onReturnFocus() }}>
          <DialogHeader>
            <DialogTitle>重命名会话</DialogTitle>
            <DialogDescription>修改会话列表中显示的名称。</DialogDescription>
          </DialogHeader>
          <form className='grid gap-4' onSubmit={(event) => {
            event.preventDefault()
            if (dialog?.kind !== 'rename' || !title.trim() || pending) return
            void perform(() => onUpdate(dialog.row, { title: title.trim() }), '已重命名')
          }}>
            <Field>
              <FieldLabel htmlFor='chat-session-title'>会话名称 <span className='text-destructive' aria-hidden='true'>*</span></FieldLabel>
              <Input id='chat-session-title' value={title} required maxLength={20} readOnly={pending}
                onChange={(event) => setTitle(event.target.value)} />
            </Field>
            <DialogFooter>
              <DialogClose asChild><Button type='button' variant='outline' disabled={pending}>取消</Button></DialogClose>
              <Button type='submit' disabled={pending || !title.trim() || title.trim() === dialog?.row.title}>
                {pending ? '保存中…' : '保存'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={dialog?.kind === 'delete'} onOpenChange={(open) => { if (!open && !pending) setDialog(null) }}>
        <AlertDialogContent className='sm:max-w-sm' onCloseAutoFocus={(event) => { event.preventDefault(); onReturnFocus() }}>
          <AlertDialogHeader>
            <AlertDialogTitle>删除会话</AlertDialogTitle>
            <AlertDialogDescription className='break-all'>
              确定删除「{dialog?.row.title}」及其全部消息吗？
              {dialog && (dialog.row.running || runningIds.has(dialog.row.id)) && '当前回复也会停止。'}
              个人网盘文件和已有分支的历史会保留。此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild><Button variant='outline' disabled={pending}>取消</Button></AlertDialogCancel>
            <Button variant='destructive' disabled={pending} onClick={() => {
              if (dialog?.kind === 'delete') void perform(() => onDelete(dialog.row), '已删除会话')
            }}>{pending ? '删除中…' : '删除'}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
