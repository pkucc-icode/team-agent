import { useId, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { extensionRequest, type BrowserResult } from './api'
import { browserDataDownloadUrl, unpublishBrowserDataQuery, useBrowserDataCatalog, useBrowserDataStatus,
  type BrowserDataConnector } from './data-api'
import { DataQueryEditor } from './data-query-editor'

function QueryPreview({ connector, connected, onUnpublished }: {
  connector: BrowserDataConnector; connected: boolean; onUnpublished: () => void
}) {
  const id = useId()
  const [result, setResult] = useState<BrowserResult>()
  const [pending, setPending] = useState(false)

  async function unpublish() {
    setPending(true)
    try {
      await unpublishBrowserDataQuery(connector.id)
      onUnpublished()
    } catch (error) {
      setResult({ error: error instanceof Error ? error.message : '无法撤下查询' })
    } finally {
      setPending(false)
    }
  }

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const parameters = connector.parameters.flatMap((name) => {
      const value = fields.get(name)
      return typeof value === 'string' && value !== '' ? [[name, value]] : []
    })
    setPending(true)
    setResult(undefined)
    try {
      const response = await extensionRequest<BrowserResult>('execute', {
        tool: connector.tool,
        revision: connector.revision,
        arguments: Object.fromEntries(parameters),
      }, true)
      setResult(response.data ? { data: JSON.stringify(JSON.parse(response.data), null, 2) } : response)
    } catch (error) {
      setResult({ error: error instanceof Error ? error.message : '查询失败' })
    } finally {
      setPending(false)
    }
  }

  return (
    <form className='flex min-w-0 flex-col gap-3' onSubmit={preview}>
      <div>
        <p className='font-medium'>{connector.name}</p>
        <p className='text-sm text-muted-foreground'>{connector.description}</p>
      </div>
      {connector.parameters.map((name) => (
        <div key={name} className='grid gap-2'>
          <Label htmlFor={id + name}>{name}</Label>
          <Input id={id + name} name={name} maxLength={300} />
        </div>
      ))}
      <div className='flex flex-wrap gap-2'>
        <Button size='sm' variant='outline' disabled={!connected || pending}>测试查询</Button>
        <Button size='sm' type='button' variant='ghost' disabled={pending} onClick={() => void unpublish()}>撤下查询</Button>
      </div>
      {result?.error && <p role='alert' className='text-sm text-destructive'>{result.error}</p>}
      {result?.data && <pre aria-label='查询结果' className='whitespace-pre-wrap break-all text-sm'>{result.data}</pre>}
    </form>
  )
}

export function BrowserDataCard() {
  const client = useQueryClient()
  const catalog = useBrowserDataCatalog()
  const status = useBrowserDataStatus()
  const [editing, setEditing] = useState(false)
  const connected = status.data?.browserLocalQueries === true
  function refreshQueries() {
    void catalog.refetch()
    void client.invalidateQueries({ queryKey: ['agent-local-connectors'] })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>浏览器数据连接器</CardTitle>
        <CardDescription>使用当前浏览器会话执行已登记的业务查询。</CardDescription>
        <CardAction><Badge variant='outline'>{status.isPending ? '检查中' : connected ? '已连接' : '未连接'}</Badge></CardAction>
      </CardHeader>
      <CardContent className='flex flex-col gap-4'>
        {catalog.isError && <p role='alert' className='text-sm text-destructive'>无法加载浏览器数据查询。</p>}
        {status.data?.error && <p role='alert' className='text-sm text-destructive'>{status.data.error}</p>}
        {status.data?.version && !connected && <p className='text-sm text-muted-foreground'>请下载新版扩展并重新加载。</p>}
        {catalog.data?.length === 0 && <p className='text-sm text-muted-foreground'>当前账号还没有发布业务查询。</p>}
        <div className='flex flex-wrap gap-2'>
          <Button asChild size='sm' variant='outline'><a href={browserDataDownloadUrl()}>下载数据扩展</a></Button>
          <Button size='sm' disabled={!connected || editing} onClick={() => setEditing(true)}>配置查询</Button>
        </div>
        {editing && connected && <DataQueryEditor onCancel={() => setEditing(false)} onPublished={() => {
          setEditing(false)
          refreshQueries()
        }} />}
        {catalog.data?.map((connector) => (
          <QueryPreview key={connector.revision + connector.id} connector={connector} connected={connected}
            onUnpublished={refreshQueries} />
        ))}
      </CardContent>
    </Card>
  )
}
