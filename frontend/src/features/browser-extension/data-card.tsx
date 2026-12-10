import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { browserDataDownloadUrl, useBrowserDataStatus } from './data-api'

export function BrowserDataCard() {
  const status = useBrowserDataStatus()
  const connected = status.data?.browserLocalQueries === true

  return (
    <Card>
      <CardHeader>
        <CardTitle>浏览器数据连接器</CardTitle>
        <CardDescription>通过浏览器扩展向 Agent 发布本地业务查询。</CardDescription>
        <CardAction><Badge variant='outline'>{status.isPending ? '检查中' : connected ? '已连接' : '未连接'}</Badge></CardAction>
      </CardHeader>
      <CardContent className='flex flex-col gap-4'>
        {status.data?.error && <p role='alert' className='text-sm text-destructive'>{status.data.error}</p>}
        <p className='text-sm text-muted-foreground'>点击 Chrome 工具栏上的数据连接器图标，再点「选项」，即可配置、测试和发布查询。</p>
        <div><Button asChild size='sm' variant='outline'><a href={browserDataDownloadUrl()}>下载数据扩展</a></Button></div>
      </CardContent>
    </Card>
  )
}
