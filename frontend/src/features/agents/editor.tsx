import { useQuery } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { Check, Server, X } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { RequiredMark } from '@/components/required-mark'
import { CapabilityCard } from './capability-card'
import { Input } from '@/components/ui/input'
import { Field, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item'
import { ScrollArea } from '@/components/ui/scroll-area'
import { SheetFooter } from '@/components/ui/sheet'
import { ResourcePicker } from './resource-picker'
import { AgentTagPicker } from './tag-picker'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { LEGACY_DELIVERY_ID, TOOLSETS } from './toolsets'
import { agentApi, AgentRequestError, isTemplate, type AgentDetail, type AgentInput, type Visibility } from './api'

const emptyModel = { provider_id: null, provider: '', name: '', url: null, multimodal: false, long_term_memory: false }
const emptyCapabilities = { tools: [], skills: [], mcp: [], knowledge_bases: [] }
const legacyBrowserToolset = 'browser.control'
const legacyDocumentToolset = 'documents.process'
const browserConnectorId = 'local.browser'
const knownToolsetIds = new Set([...TOOLSETS.map((toolset) => toolset.id), LEGACY_DELIVERY_ID, legacyBrowserToolset, legacyDocumentToolset])
const emptyProfiles = { agents: '' }

function initialInput(detail?: AgentDetail, visibility?: Visibility, copying?: boolean): AgentInput {
  return {
    name: copying ? (detail?.name ?? '').slice(0, 120) + ' 副本' : detail?.name ?? '',
    description: detail?.description ?? '',
    visibility: visibility ?? detail?.visibility ?? 'private',
    runtime: detail?.runtime ?? 'agent',
    tags: detail?.tags ?? [],
    status: 'published',
    model: detail ? {
      provider_id: detail.model.provider_id, provider: detail.model.provider, name: detail.model.name, url: detail.model.url,
      multimodal: detail.model.multimodal, long_term_memory: detail.model.long_term_memory,
    } : emptyModel,
    capabilities: detail?.capabilities ?? emptyCapabilities,
    profiles: detail?.profiles ?? emptyProfiles,
  }
}

function parseReferences(value: string) {
  return [...new Set(value.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean))]
}

export function AgentEditor({ scope, detail, newVisibility, copying, requireProvider, tagOptions, submitLabel, readOnly, busy, error, onCancel, onSave, onReload, formId }: {
  scope: string
  detail?: AgentDetail
  newVisibility?: Visibility
  copying?: boolean
  requireProvider: boolean
  tagOptions: string[]
  submitLabel?: string
  readOnly?: boolean
  busy: boolean
  error: Error | null
  onCancel: () => void
  onSave: (input: AgentInput) => void
  onReload: () => void
  formId: string
}) {
  const [input, setInput] = useState(() => initialInput(detail, newVisibility, copying))
  const [tab, setTab] = useState('general')
  const providers = useQuery({
    queryKey: ['agent-model-providers'], queryFn: agentApi.modelProviders, enabled: tab === 'model', staleTime: 0,
  })
  const providerOptions = providers.data?.items ?? []
  const provider = providerOptions.find((item) => item.id === input.model.provider_id)

  const [toolsTab, setToolsTab] = useState('tools')
  const [selectedTools, setSelectedTools] = useState(() => [...new Set(input.capabilities.tools
    .filter((id) => id !== legacyBrowserToolset)
    .map((id) => id === legacyDocumentToolset ? 'platform.files' : id))])
  const [selectedConnectors, setSelectedConnectors] = useState(() => [...new Set([
    ...input.capabilities.mcp,
    ...(input.capabilities.tools.includes(legacyBrowserToolset) ? [browserConnectorId] : []),
  ])])
  const localConnectors = useQuery({
    queryKey: ['agent-local-connectors', scope],
    queryFn: agentApi.localConnectors,
    enabled: tab === 'capabilities' && toolsTab === 'mcp',
  })
  const [references, setReferences] = useState(() => ({
    skills: input.capabilities.skills.join('\n'),
    knowledge_bases: input.capabilities.knowledge_bases.join('\n'),
  }))
  const [invalid, setInvalid] = useState('')
  const conflict = error instanceof AgentRequestError && error.status === 409
  const unknownTools = [...new Set(input.capabilities.tools.filter((tool) => !knownToolsetIds.has(tool)))]

  function update<K extends keyof AgentInput>(field: K, value: AgentInput[K]) {
    setInput((current) => ({ ...current, [field]: value }))
  }

  function model<K extends keyof AgentInput['model']>(field: K, value: AgentInput['model'][K]) {
    setInput((current) => ({ ...current, model: { ...current.model, [field]: value } }))
  }

  function save() {
    setInvalid('')
    if (!input.name.trim()) {
      setTab('general')
      setInvalid('请输入名称')
      return
    }
    if (requireProvider && !input.model.provider_id) {
      setTab('model')
      setInvalid('请选择模型供应商')
      return
    }
    const capabilities = {
      tools: selectedTools, skills: parseReferences(references.skills),
      mcp: selectedConnectors, knowledge_bases: parseReferences(references.knowledge_bases),
    }
    onSave({
      ...input,
      status: isTemplate(input.visibility) || copying ? undefined : input.status,
      name: input.name.trim(),
      capabilities,
      model: input.model,
    })
  }

  return (
    <>
    <form id={formId} noValidate className='flex min-h-0 flex-1 flex-col' onSubmit={(event: FormEvent) => { event.preventDefault(); save() }}>
      <Tabs value={tab} onValueChange={setTab} className='flex min-h-0 flex-1 flex-col'>
        <TabsList className='mx-4 mt-4 flex h-auto shrink-0 flex-wrap justify-start self-start'>
          <TabsTrigger value='general'>基本设置</TabsTrigger>
          <TabsTrigger value='model'>模型</TabsTrigger>
          <TabsTrigger value='capabilities'>能力配置</TabsTrigger>
          <TabsTrigger value='profiles'>画像文件</TabsTrigger>
        </TabsList>

        <TabsContent value='general' className='min-h-0 data-[state=active]:flex'>
          <ScrollArea className='min-h-0 flex-1 px-4 pb-4 pr-5' viewportClassName='p-1.5'>
            <fieldset disabled={readOnly || busy} className='mt-3 grid min-w-0 gap-4 sm:grid-cols-2'>
              <Field className='min-w-0 gap-1.5'>
                <FieldLabel htmlFor={formId + '-name'} className='gap-0'>名称<RequiredMark /></FieldLabel>
                <Input id={formId + '-name'} required value={input.name} maxLength={128}
                  onChange={(event) => update('name', event.target.value)} />
              </Field>
              <AgentTagPicker id={formId + '-tags'} options={tagOptions} value={input.tags}
                onChange={(tags) => update('tags', tags)} disabled={!!readOnly || busy} />
              <Field className='min-w-0 gap-1.5 sm:col-span-2'>
                <FieldLabel htmlFor={formId + '-description'}>描述</FieldLabel>
                <Textarea id={formId + '-description'} rows={3} maxLength={4096} value={input.description}
                  onChange={(event) => update('description', event.target.value)} />
              </Field>
            </fieldset>
          </ScrollArea>
        </TabsContent>

        <TabsContent value='model' className='min-h-0 data-[state=active]:flex'>
          <ScrollArea className='min-h-0 flex-1 px-4 pb-4 pr-5' viewportClassName='p-1.5'>
            <fieldset disabled={readOnly || busy} className='mt-3 grid min-w-0 gap-4'>
              <FieldSet className='min-w-0 gap-2'>
                <FieldLegend variant='label' className='mb-2'>模型供应商{requireProvider && <><RequiredMark /><span className='sr-only'>（必选）</span></>}</FieldLegend>
                {providers.isPending && <p role='status' className='text-sm text-muted-foreground'>正在加载供应商…</p>}
                {providers.isError && <Button variant='outline' size='sm' type='button'
                  onClick={() => void providers.refetch()}>重试加载供应商</Button>}
                {providers.isSuccess && !providerOptions.length &&
                  <p className='text-sm text-muted-foreground'>请先在平台配置的模型管理中添加供应商。</p>}
                {readOnly && <p className='text-sm text-muted-foreground'>当前为只读详情，无法更改供应商。</p>}
                {providerOptions.length > 0 && (
                  <ItemGroup aria-label='模型供应商列表' className='gap-2'>
                    {providerOptions.map((item) => {
                      const selected = item.id === input.model.provider_id
                      return (
                        <div key={item.id} role='listitem'>
                          <Item asChild size='sm' variant='outline' className='w-full flex-nowrap text-left hover:bg-accent/50 data-[selected=true]:border-primary data-[selected=true]:bg-accent disabled:cursor-default disabled:hover:bg-transparent'>
                            <button type='button' aria-pressed={selected} data-selected={selected} disabled={readOnly || busy}
                              onClick={() => {
                                update('model', { ...emptyModel, provider_id: item.id, long_term_memory: input.model.long_term_memory })
                                setInvalid('')
                              }}>
                              <ItemMedia variant='icon' aria-hidden='true'><Server className='size-4' /></ItemMedia>
                              <ItemContent className='min-w-0'>
                                <ItemTitle className='max-w-full break-words'>{item.display_name}</ItemTitle>
                                <ItemDescription className='break-words'>
                                  {item.default_model ? '默认 LLM · ' + item.default_model : '未设置默认 LLM'}
                                </ItemDescription>
                              </ItemContent>
                              <ItemActions className='w-4 shrink-0'>
                                {selected && <Check className='size-4 text-primary' aria-hidden='true' />}
                              </ItemActions>
                            </button>
                          </Item>
                        </div>
                      )
                    })}
                  </ItemGroup>
                )}
                {provider && !readOnly && <p role='status' className='text-xs text-muted-foreground'>已选 {provider.display_name}，保存后生效。</p>}
                {providers.isSuccess && input.model.provider_id && !provider &&
                  <p className='text-sm text-muted-foreground'>原供应商已不可用，请从列表中重新选择。</p>}
                {!input.model.provider_id && input.model.provider &&
                  <p className='text-sm text-muted-foreground'>原配置：{input.model.provider}。请选择平台供应商完成绑定。</p>}
              </FieldSet>
              <Field orientation='horizontal' className='gap-2'>
                <Switch id={formId + '-memory-enabled'} checked={input.model.long_term_memory} disabled={readOnly || busy}
                  onCheckedChange={(value) => model('long_term_memory', value)} />
                <FieldLabel htmlFor={formId + '-memory-enabled'}>长期记忆</FieldLabel>
              </Field>
            </fieldset>
          </ScrollArea>
        </TabsContent>

        <TabsContent value='capabilities' className='min-h-0 data-[state=active]:flex'>
          <Tabs orientation='vertical' value={toolsTab} onValueChange={setToolsTab}
            className='mt-3 grid min-h-0 min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)] gap-3 px-4 sm:grid-cols-[7rem_minmax(0,1fr)] sm:grid-rows-[minmax(0,1fr)] sm:gap-4'>
            <TabsList aria-label='能力类别' onKeyDown={(event) => event.stopPropagation()}
              className='flex h-auto w-full flex-wrap items-stretch justify-start gap-1 rounded-none border-b bg-transparent p-0 pb-2 sm:flex-col sm:self-start sm:border-b-0 sm:border-r sm:pb-0 sm:pr-2'>
              {[
                ['tools', '工具集'], ['skills', '技能'], ['mcp', '连接器'], ['knowledge_bases', '知识库'],
              ].map(([value, label]) => (
                <TabsTrigger key={value} value={value}
                  className='justify-start rounded-md px-2.5 py-1.5 shadow-none data-[state=active]:bg-accent data-[state=active]:text-accent-foreground data-[state=active]:shadow-none sm:w-full'>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
            <ScrollArea className='min-h-0 min-w-0 pb-4 pr-2' viewportClassName='p-1.5'>
            <TabsContent value='tools' className='mt-0 space-y-3'>
              <p className='text-xs text-muted-foreground'>按智能体选择可用工具组。Office 工具集可读取和编辑有权限的对话附件。</p>
              <div className='grid min-w-0 gap-3 sm:grid-cols-2'>
                {TOOLSETS.map((toolset) => (
                  <CapabilityCard key={toolset.id} title={toolset.name} description={toolset.description}
                    checked={selectedTools.includes(toolset.id)} disabled={readOnly || busy}
                    onCheckedChange={(checked) => setSelectedTools((current) => checked
                      ? [...new Set([...current, toolset.id])]
                      : current.filter((id) => id !== toolset.id))}>
                    <ul className='space-y-0.5 break-all font-mono text-xs text-muted-foreground'>
                      {toolset.capabilities.map((id) => <li key={id}>{id}</li>)}
                    </ul>
                  </CapabilityCard>
                ))}
              </div>
              {selectedTools.includes(LEGACY_DELIVERY_ID) && <div className='flex items-center justify-between rounded-md border border-dashed p-3 text-sm'>
                <span><span className='font-medium'>旧配置：成果交付</span><code className='ml-2 font-mono text-xs text-muted-foreground'>{LEGACY_DELIVERY_ID}</code></span>
                <Button type='button' variant='ghost' size='sm' disabled={readOnly || busy} onClick={() => setSelectedTools(current => current.filter(id => id !== LEGACY_DELIVERY_ID))}><X className='mr-1 size-4'/>移除</Button>
              </div>}
              {unknownTools.filter(id => id !== LEGACY_DELIVERY_ID).length > 0 && <div className='space-y-2 rounded-md border border-dashed p-3 text-sm'>
                <p className='font-medium'>旧 / 不可见工具</p>{unknownTools.filter(id => id !== LEGACY_DELIVERY_ID).map(id => <div key={id} className='flex justify-between gap-2'><code className='break-all'>{id}</code><Button type='button' size='sm' variant='ghost' disabled={readOnly || busy} onClick={() => setSelectedTools(current => current.filter(value => value !== id))}>移除</Button></div>)}
              </div>}
            </TabsContent>
            <TabsContent value='skills' className='mt-0'>
              <ResourcePicker kind='skills' selected={parseReferences(references.skills)} disabled={!!readOnly || busy}
                onToggle={(id, checked) => setReferences(current => ({...current, skills: (checked ? [...parseReferences(current.skills), id] : parseReferences(current.skills).filter(value => value !== id)).join('\n')}))} />
            </TabsContent>
            <TabsContent value='knowledge_bases' className='mt-0'>
              <ResourcePicker kind='knowledge_bases' selected={parseReferences(references.knowledge_bases)} disabled={!!readOnly || busy}
                onToggle={(id, checked) => setReferences(current => ({...current, knowledge_bases: (checked ? [...parseReferences(current.knowledge_bases), id] : parseReferences(current.knowledge_bases).filter(value => value !== id)).join('\n')}))} />
            </TabsContent>
            <TabsContent value='mcp' className='mt-0 space-y-3'>
              <p className='text-xs text-muted-foreground'>启用连接器后，智能体可使用当前连接提供的工具。</p>
              {localConnectors.isPending && <p role='status' className='text-sm text-muted-foreground'>正在加载连接器…</p>}
              {localConnectors.isError && (
                <Button type='button' variant='outline' size='sm' onClick={() => void localConnectors.refetch()}>重新加载连接器</Button>
              )}
              {localConnectors.isSuccess && (
                <>
                  <div className='grid min-w-0 gap-3 sm:grid-cols-2'>
                    {localConnectors.data.items.map((connector) => (
                      <CapabilityCard key={connector.id} title={connector.name} description={connector.description}
                        checked={selectedConnectors.includes(connector.id)} disabled={readOnly || busy}
                        onCheckedChange={(checked) => setSelectedConnectors((current) => checked
                          ? [...new Set([...current, connector.id])]
                          : current.filter((id) => id !== connector.id))}>
                        <Badge variant='outline'>{connector.protocol === 'mcp' ? 'MCP' :
                          connector.protocol === 'browser-data' ? '浏览器数据' : '浏览器扩展'}</Badge>
                        <ul className='mt-2 space-y-0.5 break-all font-mono text-xs text-muted-foreground'>
                          {connector.tools.map((tool) => <li key={tool}>{tool}</li>)}
                        </ul>
                      </CapabilityCard>
                    ))}
                  </div>
                  {selectedConnectors.filter((id) => !localConnectors.data.items.some((item) => item.id === id)).map((id) => (
                    <div key={id} className='flex items-center justify-between gap-2 rounded-md border border-dashed p-2 text-sm'>
                      <span className='min-w-0'><Badge variant='outline'>未接入</Badge> <code className='break-all'>{id}</code></span>
                      <Button type='button' variant='ghost' size='sm' disabled={readOnly || busy}
                        onClick={() => setSelectedConnectors((current) => current.filter((value) => value !== id))}>移除</Button>
                    </div>
                  ))}
                </>
              )}
            </TabsContent>
            </ScrollArea>
          </Tabs>
        </TabsContent>

        <TabsContent value='profiles' className='min-h-0 data-[state=active]:flex'>
          <ScrollArea className='min-h-0 flex-1 px-4 pb-4 pr-5' viewportClassName='p-1.5'>
            <Field className='mt-3 min-w-0 gap-1.5'>
              <FieldLabel htmlFor={formId + '-profile-agent'}>AGENT.md</FieldLabel>
              <Textarea id={formId + '-profile-agent'} className='font-mono' rows={12} maxLength={100000}
                placeholder='在此处写下该智能体必须遵守的原则、工作指导'
                value={input.profiles.agents} disabled={readOnly || busy}
                onChange={(event) => update('profiles', { agents: event.target.value })} />
            </Field>
          </ScrollArea>
        </TabsContent>
      </Tabs>

      {(error || invalid) && (
        <Alert variant='destructive' className='mx-4 mb-3 w-auto shrink-0'><AlertDescription>{invalid || error?.message}</AlertDescription></Alert>
      )}
    </form>
    <SheetFooter className='shrink-0 flex-row flex-wrap justify-end border-t'>
      {conflict && <Button type='button' variant='outline' onClick={onReload}>放弃更改并重新加载</Button>}
      <Button type='button' variant='outline' disabled={busy} onClick={onCancel}>{readOnly ? '关闭' : '取消'}</Button>
      {!readOnly && <Button type='submit' form={formId} disabled={busy || conflict}>
        {busy ? '正在保存…' : submitLabel ?? (input.visibility === 'team' && detail?.status !== 'published' ||
          detail?.status === 'pending' || detail?.visibility === 'template' && detail.status === 'rejected' ? '提交申请' : '保存')}
      </Button>}
    </SheetFooter>
    </>
  )
}
