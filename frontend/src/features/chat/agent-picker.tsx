import { ArrowLeftRight } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import type { ChatAgent } from './api'
import { matchNames } from './skill-match'

const groups = [
  { visibility: 'private', label: '个人' },
  { visibility: 'team', label: '平台' },
] as const

export function ChatAgentPicker({ agents, value, unavailableName, loading, disabled, onOpen, onSelect }: {
  agents: ChatAgent[]
  value: string
  unavailableName?: string
  loading: boolean
  disabled: boolean
  onOpen: () => void
  onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const term = query.trim()
  const results = term ? matchNames(agents, term) : agents.slice(0, 5)
  const active = agents.find((agent) => agent.id === value)
  const label = active?.name ?? (unavailableName ? unavailableName + '（不可用）' : loading ? '正在加载智能体' : '选择智能体')

  function changeOpen(next: boolean) {
    setOpen(next)
    if (next) onOpen()
    else setQuery('')
  }

  return (
    <CommandDialog open={open && !disabled && !loading} onOpenChange={changeOpen}
      title='选择智能体' description='按名称搜索个人或平台智能体' className='sm:max-w-sm'
      trigger={
        <Button type='button' variant='ghost' disabled={disabled || loading}
          aria-label={active || unavailableName ? '选择智能体，当前为 ' + label : '选择智能体'}
          className='min-w-0 max-w-64 shrink justify-start gap-2 px-2 text-[15px] font-semibold hover:bg-primary/[0.07] active:bg-primary/[0.07] data-[state=open]:bg-primary/[0.07]'>
          {loading && !active && !unavailableName ? <Skeleton className='h-4 w-24' /> : <span className='truncate'>{label}</span>}
          <ArrowLeftRight aria-hidden='true' className='size-4 text-muted-foreground' />
        </Button>
      }>
      <Command shouldFilter={false}>
        <CommandInput aria-label='搜索智能体' placeholder='搜索智能体' maxLength={128} value={query} onValueChange={setQuery} />
        <CommandList className='max-h-[min(18rem,50vh)]'>
          {results.length === 0 && <CommandEmpty>无结果</CommandEmpty>}
          {groups.map(({ visibility, label }) => {
            const items = results.filter((item) => item.visibility === visibility)
            if (!items.length) return null
            return (
              <CommandGroup heading={label} key={visibility}>
                {items.map((item) => (
                  <CommandItem value={item.id} key={item.id} data-checked={item.id === value} onSelect={() => {
                    changeOpen(false)
                    if (item.id !== value) onSelect(item.id)
                  }}>
                    <span className='min-w-0 truncate'>{item.name}</span>
                    {item.id === value && <span className='sr-only'>当前智能体</span>}
                  </CommandItem>
                ))}
              </CommandGroup>
            )
          })}
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
