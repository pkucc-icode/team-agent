import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Folder, FolderOpen } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { personalFiles, type Entry } from '@/features/personal-files/api'
import { folderChain } from '@/features/personal-files/dialogs'

export function WorkspacePicker({ scope, value, folder, enabled, disabled, onChange }: {
  scope: string
  value?: string | null
  folder?: Entry | null
  enabled: boolean
  disabled: boolean
  onChange: (entry: Entry | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  useEffect(() => {
    if (!open || disabled) setSearch('')
    if (disabled) setOpen(false)
  }, [open, disabled])
  const tree = useQuery({
    queryKey: ['personal-files', 'workspace-picker', scope],
    queryFn: ({ signal }) => personalFiles.tree(signal),
    enabled: enabled && (open || Boolean(value && !folder)), staleTime: 3000,
  })
  const folders = new Map((tree.data?.items ?? []).map((item) => [item.id, item]))
  const selected = folder ?? (value ? folders.get(value) : undefined)
  const current = selected?.id ?? value
  const label = selected?.name ?? (current ? '工作区不可用' : '默认工作区')
  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type='button' variant='ghost' className='min-w-0 max-w-64 shrink justify-start gap-1.5 px-2 font-normal text-secondary-foreground hover:bg-primary/[0.07] active:bg-primary/[0.07] data-[state=open]:bg-primary/[0.07]'
          aria-label={'工作区，当前为 ' + label} title={label} disabled={!enabled || disabled}>
          <ChevronDown aria-hidden='true' className='size-4 text-muted-foreground' />
          <span className='truncate'>{label}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-72 p-0'>
        <Command shouldFilter={false}>
          <CommandInput placeholder='搜索目录' value={search} onValueChange={setSearch} />
          <CommandList>
            <CommandGroup>
              <CommandItem value='default 默认工作区' data-checked={!current} onSelect={() => {
                setOpen(false)
                onChange(null)
              }}><FolderOpen />默认工作区</CommandItem>
              {[...folders.values()].map((entry) => {
                const path = folderChain(folders, entry.id).map((part) => part.name).join(' / ')
                if (search.trim() && !path.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) return null
                return <CommandItem key={entry.id} value={entry.id + ' ' + path} data-checked={entry.id === current}
                  onSelect={() => { setOpen(false); onChange(entry) }}>
                  <Folder /><span className='min-w-0 truncate' title={path}>{path}</span>
                </CommandItem>
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
