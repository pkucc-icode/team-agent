import { useId, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { createRequestId } from '@/features/uploads/upload-api'
import { extensionRequest, type BrowserResult } from './api'
import { publishBrowserDataQuery, type BrowserDataConnector, type BrowserDataPolicy, type BrowserDataPublication } from './data-api'

const fields = [
  { name: 'name', label: '查询名称', maxLength: 100, required: true },
  { name: 'description', label: 'Agent 工具说明', maxLength: 300, required: true },
  { name: 'url', label: 'HTTP 或 HTTPS 查询地址', type: 'url', maxLength: 2048, required: true },
  { name: 'parameters', label: '查询参数（逗号分隔）', placeholder: 'keyword,page' },
  { name: 'rows', label: 'JSON 记录路径（选填，点分隔）', placeholder: 'data.records' },
  { name: 'fields', label: 'JSON 返回字段（选填，逗号分隔）', placeholder: 'name,status' },
] as const

type TestedQuery = { publication: BrowserDataPublication; data: string }

export function DataQueryEditor({ existing, onPublished, onCancel }: {
  existing?: { connector: BrowserDataConnector; policy: BrowserDataPolicy }
  onPublished: () => void
  onCancel: () => void
}) {
  const formId = useId()
  const [tested, setTested] = useState<TestedQuery>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const defaults = existing && {
    name: existing.connector.name,
    description: existing.connector.description,
    url: existing.policy.url,
    parameters: existing.policy.parameters.join(','),
    rows: existing.policy.rows.join('.'),
    fields: existing.policy.fields.join(','),
  }

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const input = new FormData(event.currentTarget)
    const get = (name: string) => String(input.get(name) ?? '').trim()
    const list = (name: string, delimiter: string) => get(name).split(delimiter).map((value) => value.trim()).filter(Boolean)
    const parameters = list('parameters', ',')
    const policy = { url: get('url'), parameters, rows: list('rows', '.'), fields: list('fields', ',') }
    setPending(true)
    setTested(undefined)
    setError('')
    try {
      const result = await extensionRequest<BrowserResult & { revision?: string; scope?: string }>('configure', {
        policy, arguments: JSON.parse(get('arguments') || '{}') as unknown,
      }, true)
      if (!result.data || !result.revision || !result.scope) throw new Error(result.error || '查询测试失败')
      setTested({
        publication: {
          id: existing?.connector.id.replace(/^local\.browser-data\./, '') ?? createRequestId().replace(/-/g, '').slice(0, 20),
          tool: existing?.connector.tool_id ?? 'query', expected_revision: existing?.connector.revision,
          name: get('name'), description: get('description'), parameters,
          revision: result.revision, scope: result.scope },
        data: JSON.stringify(JSON.parse(result.data), null, 2),
      })
    } catch (err) {
      setError(err instanceof SyntaxError ? '测试参数必须是有效的 JSON 对象' :
        err instanceof Error ? err.message : '查询测试失败')
    } finally {
      setPending(false)
    }
  }

  async function publish() {
    if (!tested) return
    setPending(true)
    setError('')
    try {
      await publishBrowserDataQuery(tested.publication)
      onPublished()
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法发布查询')
    } finally {
      setPending(false)
    }
  }

  return (
    <form className='grid gap-3' onSubmit={preview} onChange={() => setTested(undefined)}>
      <fieldset disabled={pending} className='grid gap-3'>
        <p className='text-sm text-muted-foreground'>通过扩展菜单授予站点权限后，可测试已确认只读的 GET 接口。</p>
        {fields.map(({ label, ...field }) => (
          <div className='grid gap-2' key={field.name}>
            <Label htmlFor={formId + field.name}>{label}</Label>
            <Input id={formId + field.name} defaultValue={defaults?.[field.name]} {...field} />
          </div>
        ))}
        <div className='grid gap-2'>
          <Label htmlFor={formId + 'arguments'}>测试参数（JSON）</Label>
          <Textarea id={formId + 'arguments'} name='arguments' placeholder='{"keyword":"nginx"}' maxLength={4600} />
        </div>
      </fieldset>
      {error && <p role='alert' className='text-sm text-destructive'>{error}</p>}
      {tested && <pre aria-label='测试结果' className='whitespace-pre-wrap break-all text-sm'>{tested.data}</pre>}
      <div className='flex flex-wrap gap-2'>
        <Button size='sm' variant='outline' disabled={pending}>{pending ? '处理中…' : '测试查询'}</Button>
        <Button size='sm' type='button' disabled={!tested || pending} onClick={() => void publish()}>
          {existing ? '保存并发布' : '发布给 Agent'}
        </Button>
        <Button size='sm' type='button' variant='ghost' disabled={pending} onClick={onCancel}>取消</Button>
      </div>
    </form>
  )
}
