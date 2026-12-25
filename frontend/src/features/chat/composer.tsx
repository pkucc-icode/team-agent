import { useQuery } from '@tanstack/react-query'
import { personalFiles } from '@/features/personal-files/api'
import { personalUploadAccept } from '@/lib/file-formats'
import { ArrowUp, BookOpen, ChevronDown, FileText, Plus, Hammer, RotateCw, Square, Upload, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentMedia, AttachmentTitle } from '@/components/ui/attachment'
import { FileTypeIcon } from '@/components/file-type-icon'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { createRequestId } from '@/features/uploads/upload-api'
import type { ChatModel, Options, RunDifficulty, SendInput } from './api'
import { matchNames } from './skill-match'
import { emptyChatDraft, type ChatDraft, type ChatDraftChoice } from './chat-drafts'
import type { useChatAttachments } from './use-chat-attachments'

function resizePromptTextarea(element: HTMLTextAreaElement) {
  element.style.height = 'auto'
  element.style.height = element.scrollHeight + 'px'
}

type Props = {
  options?: Options
  activeModel?: ChatModel
  draft: ChatDraft
  onDraftChange: (patch: Partial<ChatDraft>) => void
  attachments: ReturnType<typeof useChatAttachments>
  canReadFiles: boolean
  disabled: boolean
  busy: boolean
  waiting: boolean
  canUpload: boolean
  canStop: boolean
  onOpenOptions: () => void
  onStop: () => void
  onSupplement?: (text: string, requestId: string) => Promise<void>
  onSend: (message: SendInput, accepted: () => void) => Promise<void>
}

type Choice = ChatDraftChoice

const executionLevels = {
  quick: { label: '快速', description: '简单问答、单步操作' },
  medium: { label: '中等', description: '资料整理、多步操作' },
  complex: { label: '复杂', description: '跨网页、跨文件任务' },
  unlimited: { label: '不限', description: '由模型决定步数' },
} as const

const choicesLabel = { skill: '可用技能', library: '知识库', file: '个人网盘' }
const choiceKey = (item: Choice) => item.kind + ':' + item.id

export function ChatComposer({ options, activeModel, draft, onDraftChange, attachments, canReadFiles, disabled, busy, waiting, canUpload, canStop, onOpenOptions, onStop, onSupplement, onSend }: Props) {
  const { text, selected, model, difficulty } = draft
  const [pickerMode, setPickerMode] = useState<'skill' | 'reference' | null>(null)
  const [query, setQuery] = useState('')
  const [supplementing, setSupplementing] = useState(false)
  const pendingSupplement = useRef<{ text: string; id: string } | undefined>(undefined)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const isReference = pickerMode === 'reference'
  const open = Boolean(pickerMode && !disabled && !busy && !waiting)
  const fileTerm = isReference ? query.trim().slice(0, 255) : ''
  const [searchTerm, setSearchTerm] = useState('')
  useEffect(() => {
    if (fileTerm === searchTerm) return
    const timer = window.setTimeout(() => setSearchTerm(fileTerm), 160)
    return () => window.clearTimeout(timer)
  }, [fileTerm, searchTerm])
  const searchingFiles = open && isReference && canReadFiles
  const search = useQuery({
    queryKey: ['personal-files', 'mentions', searchTerm],
    queryFn: ({ signal }) => personalFiles.mentions(searchTerm, signal),
    enabled: searchingFiles && fileTerm === searchTerm,
    staleTime: 0,
  })
  const hasChoice = (kind: Choice['kind'], id: string) =>
    selected.some((choice) => choice.kind === kind && choice.id === id)
  const fileMatches = searchingFiles && fileTerm === searchTerm
    ? (search.data?.items ?? []).filter((item) => !hasChoice('file', item.id)) : []
  const libraryMatches = matchNames((options?.libraries ?? []).filter((item) => !hasChoice('library', item.id)), query)
  const matched: { kind: Choice['kind']; items: Choice[] }[] = isReference ? [
    { kind: 'library', items: libraryMatches.map((item) => ({ ...item, kind: 'library' })) },
    { kind: 'file', items: fileMatches.slice(0, 10).map((item) => ({ ...item, kind: 'file' })) },
  ] : [{
    kind: 'skill',
    items: matchNames((options?.skills ?? []).filter((item) => !hasChoice('skill', item.id)), query)
      .map((item) => ({ ...item, kind: 'skill' })),
  }]
  const choices = matched.flatMap((group) => group.items)
  const modelOverride = activeModel?.name === model ? model : null
  const modelLabel = activeModel?.display_name
  const filesReady = attachments.files.every((item) => item.status === 'ready')
  const hasLibrary = selected.some((item) => item.kind === 'library')
  const referencedFiles = selected.filter((item) => item.kind === 'file')
  const canSend = !disabled && !busy && !waiting && !supplementing && filesReady && Boolean(
    text.trim() || (!hasLibrary && (attachments.files.length || referencedFiles.length)),
  )

  const canSupplement = Boolean(onSupplement && !supplementing && text.trim() && text.trim().length <= 6000)

  useLayoutEffect(() => {
    const element = textarea.current
    if (element && !CSS.supports('field-sizing', 'content')) resizePromptTextarea(element)
  }, [text])

  useLayoutEffect(() => {
    const element = textarea.current
    if (!element || CSS.supports('field-sizing', 'content')) return
    let width = element.clientWidth
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return
      width = element.clientWidth
      resizePromptTextarea(element)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  function changePicker(mode: 'skill' | 'reference', next: boolean) {
    setPickerMode(next ? mode : null)
    setQuery('')
    if (next) onOpenOptions()
  }

  function choose(item: Choice) {
    const count = selected.filter((picked) => picked.kind === item.kind).length
    if (item.kind === 'library' ? count >= 4 : count + (item.kind === 'file' ? attachments.files.length : 0) >= 8) {
      toast.error(item.kind === 'library' ? '每条消息最多引用 4 个知识库' :
        item.kind === 'file' ? '每条消息最多使用 8 个文件' : '每条消息最多选用 8 项技能')
      return
    }
    onDraftChange({ selected: [...selected, item] })
    setPickerMode(null)
    setQuery('')
    requestAnimationFrame(() => textarea.current?.focus())
  }

  function keyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (canSend || canSupplement) event.currentTarget.form?.requestSubmit()
    }
  }

  async function submit() {
    if (onSupplement) {
      if (!canSupplement || supplementing) return
      const content = text.trim()
      const entry = pendingSupplement.current?.text === content ? pendingSupplement.current
        : { text: content, id: createRequestId() }
      pendingSupplement.current = entry
      setSupplementing(true)
      try {
        await onSupplement(content, entry.id)
        pendingSupplement.current = undefined
        onDraftChange({ text: '' })
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '补充消息发送失败')
      } finally {
        setSupplementing(false)
      }
      return
    }
    if (!canSend) return
    if (attachments.files.length + referencedFiles.length > 8) {
      toast.error('每条消息最多使用 8 个文件')
      return
    }
    if (selected.some((item) => {
      if (item.kind === 'file') return false
      const available = item.kind === 'skill' ? options?.skills : options?.libraries
      return !available?.some((current) => current.id === item.id)
    })) {
      toast.error('有选中的技能或引用已不可用，请移除后重试')
      return
    }
    await onSend({
      request_id: createRequestId(), text: text.trim(), model: modelOverride, difficulty,
      skill_ids: selected.filter((item) => item.kind === 'skill').map((item) => item.id),
      library_ids: selected.filter((item) => item.kind === 'library').map((item) => item.id),
      file_references: referencedFiles.flatMap((file) => file.turn_id ? [{ turn_id: file.turn_id, file_id: file.id }] : []),
      personal_file_ids: referencedFiles.filter((file) => !file.turn_id).map((file) => file.id),
      upload_ids: attachments.files.flatMap((file) => file.record.uploadId ? [file.record.uploadId] : []),
    }, () => {
      onDraftChange({ ...emptyChatDraft, model, difficulty })
      setPickerMode(null)
      setQuery('')
      attachments.clear()
    })
  }

  return (
    <div className='chat-composer mx-auto w-full max-w-3xl px-4 pb-5 pt-2'>
      <input ref={picker} type='file' accept={personalUploadAccept} multiple className='hidden' onChange={(event) => {
        attachments.add(Array.from(event.target.files ?? []))
        event.target.value = ''
      }} />
      <form onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <InputGroup className='rounded-[22px] border-input bg-background shadow-control'>
          {(selected.length > 0 || attachments.files.length > 0) && (
            <InputGroupAddon align='block-start' className='flex-wrap'>
              {selected.map((item) => {
                return (
                  <Badge key={choiceKey(item)} variant='secondary' className='max-w-full gap-1 ps-2 pe-1'>
                    {item.kind === 'file' && <FileTypeIcon file={item} className='size-3' />}
                    {item.kind === 'library' && <BookOpen className='size-3' />}
                    <span className='truncate' title={item.name}>{item.name}</span>
                    <Button type='button' variant='ghost' size='icon' className='size-5' disabled={busy}
                      aria-label={'移除 ' + item.name}
                      onClick={() => onDraftChange({ selected: selected.filter((picked) => choiceKey(picked) !== choiceKey(item)) })}><X className='size-3' /></Button>
                  </Badge>
                )
              })}
              {attachments.files.map((item) => {
                const progress = Math.floor(item.bytes / item.file.size * 100)
                const detail = item.status === 'ready' ? '上传完成' : item.status === 'failed' ? '上传失败' :
                  item.status === 'queued' ? '等待上传' : `上传中 ${progress}%`
                const state = { ready: 'done', failed: 'error', queued: 'idle', uploading: 'uploading' } as const
                return (
                  <Attachment key={item.record.requestId} size='sm' state={state[item.status]} className='bg-muted'>
                    <AttachmentMedia><FileText /></AttachmentMedia>
                    <AttachmentContent>
                      <AttachmentTitle title={item.file.name}>{item.file.name}</AttachmentTitle>
                      <AttachmentDescription>{detail}</AttachmentDescription>
                    </AttachmentContent>
                    {!busy && (
                      <AttachmentActions>
                        {item.status === 'failed' && <AttachmentAction type='button' aria-label='重试上传'
                          onClick={() => attachments.retry(item.record.requestId)}><RotateCw /></AttachmentAction>}
                        <AttachmentAction type='button' aria-label={'移除 ' + item.file.name}
                          onClick={() => attachments.remove(item.record.requestId)}><X /></AttachmentAction>
                      </AttachmentActions>
                    )}
                  </Attachment>
                )
              })}
            </InputGroupAddon>
          )}
          <InputGroupTextarea ref={textarea} value={text} rows={1} maxLength={onSupplement ? 6000 : 24_000}
              className='max-h-40 px-4 py-3.5 leading-6 focus-visible:outline-none md:text-[15px] [field-sizing:content]'
              readOnly={supplementing} disabled={disabled && !onSupplement}
              aria-label='消息内容'
              placeholder={disabled ? '选择智能体后开始对话' : '发消息'}
              onChange={(event) => onDraftChange({ text: event.currentTarget.value })}
              onKeyDown={keyDown}
              onPaste={(event) => {
                if (!canUpload || disabled || busy || waiting) return
                const files = Array.from(event.clipboardData.files)
                if (files.length) {
                  event.preventDefault()
                  attachments.add(files)
                }
              }} />
          <InputGroupAddon align='block-end' className='flex-wrap gap-1.5 px-3 pb-3 pt-1'>
            {([{ mode: 'reference', label: '添加文件或知识库', icon: Plus }, { mode: 'skill', label: '选择技能', icon: Hammer }] as const).map(({ mode, label, icon: Icon }) => (
              <Popover key={mode} open={open && pickerMode === mode} onOpenChange={(next) => changePicker(mode, next)}>
                <PopoverTrigger asChild>
                  <InputGroupButton size='icon-sm' variant='ghost' className='rounded-full bg-muted text-secondary-foreground hover:bg-accent hover:text-primary'
                    disabled={disabled || busy || waiting} aria-label={label} title={label}><Icon /></InputGroupButton>
                </PopoverTrigger>
                <PopoverContent side='top' align='start' className='w-72 p-0'>
                  {mode === 'reference' && (
                    <>
                      <div className='p-1'>
                        <Button type='button' variant='ghost' size='sm' className='w-full justify-start'
                          disabled={!canUpload} onClick={() => {
                            changePicker('reference', false)
                            picker.current?.click()
                          }}><Upload />本地上传</Button>
                      </div>
                      <Separator />
                    </>
                  )}
                  <Command shouldFilter={false}>
                    <CommandInput placeholder='搜索' value={query} onValueChange={setQuery} maxLength={255} />
                    <CommandList>
                      {matched.map(({ kind, items }) => items.length > 0 && (
                        <CommandGroup key={kind} heading={choicesLabel[kind]}>
                          {items.map((item) => (
                            <CommandItem key={choiceKey(item)} value={choiceKey(item)} onSelect={() => choose(item)}>
                              {item.kind === 'file' ? <FileTypeIcon file={item} /> : item.kind === 'library' ? <BookOpen /> : <Hammer />}
                              <span className='grid min-w-0'>
                                <span className='truncate'>{item.name}</span>
                                {item.kind === 'file' && item.location && <span className='truncate text-xs text-muted-foreground'>{item.location}</span>}
                              </span>
                              {item.kind === 'skill' && item.is_builtin && <Badge variant='outline'>内置</Badge>}
                            </CommandItem>
                          ))}
                        </CommandGroup>
                      ))}
                      {!choices.length && <p className='py-6 text-center text-sm text-muted-foreground'>
                        {searchingFiles && (fileTerm !== searchTerm || search.isPending) ? '搜索中…' : searchingFiles && search.isError ? '搜索失败' : '暂无结果'}
                      </p>}
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
            ))}
            <DropdownMenu onOpenChange={(next) => { if (next) onOpenOptions() }}>
              <DropdownMenuTrigger asChild>
                <InputGroupButton size='sm' variant='ghost' className='ms-auto max-w-40 min-w-0 rounded-2xl font-normal text-secondary-foreground hover:bg-primary/[0.07] active:bg-primary/[0.07] data-[state=open]:bg-primary/[0.07]'
                  disabled={disabled || busy || waiting || !options}
                  aria-label={modelLabel ? '选择模型，当前为 ' + modelLabel : '选择模型'}>
                  <span className='truncate'>{modelLabel ?? '选择模型'}</span><ChevronDown />
                </InputGroupButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuLabel>{options?.models.length ? '模型' : '暂无可用模型'}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={activeModel?.name ?? ''}
                  onValueChange={(value) => onDraftChange({ model: value === options?.default_model ? null : value })}>
                  {options?.models.map((item) => <DropdownMenuRadioItem value={item.name} key={item.name}>{item.display_name}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <InputGroupButton variant='ghost' size='sm' className='rounded-2xl font-normal text-secondary-foreground hover:bg-primary/[0.07] active:bg-primary/[0.07] data-[state=open]:bg-primary/[0.07]'
                  aria-label={'执行强度，当前为' + executionLevels[difficulty].label}
                  disabled={disabled || busy || waiting}>{executionLevels[difficulty].label}<ChevronDown /></InputGroupButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuLabel>执行强度</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={difficulty} onValueChange={(value) => onDraftChange({ difficulty: value as RunDifficulty })}>
                  {(Object.keys(executionLevels) as RunDifficulty[]).map((level) => {
                    const { label, description } = executionLevels[level]
                    const budget = options?.execution_levels?.[level]
                    const range = budget && budget.initial_rounds !== null && budget.max_rounds !== null
                      ? `${budget.initial_rounds}~${budget.max_rounds} Step` : ''
                    return <DropdownMenuRadioItem key={level} value={level}>
                      <span className='grid gap-0.5'>
                        <span className='flex items-baseline gap-1.5'>
                          <span>{label}</span>
                          {range && <span className='text-xs text-muted-foreground'>{range}</span>}
                        </span>
                        <span className='text-xs text-muted-foreground'>{description}</span>
                      </span>
                    </DropdownMenuRadioItem>
                  })}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            {(busy || waiting || onSupplement) && !text.trim() ? (
              <InputGroupButton type='button' size='icon-sm' variant='ghost' className='rounded-full bg-muted text-secondary-foreground hover:bg-accent hover:text-primary' onClick={onStop} disabled={!canStop}
                aria-label='停止生成' title='停止生成'><Square /></InputGroupButton>
            ) : (
              <InputGroupButton type='submit' size='icon-sm' variant='default' className='rounded-full'
                disabled={onSupplement ? !canSupplement : !canSend}
                aria-label={onSupplement ? '发送补充消息' : '发送消息'}
                title={onSupplement ? '发送补充消息' : '发送消息'}><ArrowUp /></InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>
      </form>
    </div>
  )
}
