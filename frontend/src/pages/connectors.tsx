import { KeyRound, Monitor, Network, RefreshCw } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { BrowserConnectorCard } from '@/features/browser-extension/connector-card'
import { BrowserDataCard } from '@/features/browser-extension/data-card'
import { browserApi, releaseKey } from '@/features/browser-extension/api'
import { useBrowserStatus } from '@/features/browser-extension/use-browser-status'
import type { ConnectorStatus } from '@/state/queries'

const local = [
  { id: 'desktop', name: '桌面客户端', icon: Monitor, desc: '通过桌面客户端连接企业数据源。' },
]

const remote = [
  { id: 'remote', name: '远程连接', icon: Network, desc: '连接部署在内网的企业服务。' },
  { id: 'oauth', name: 'OAuth 授权', icon: KeyRound, desc: '通过用户授权连接第三方平台。' },
]

export function ConnectorsPage({ plugin }: { plugin: ConnectorStatus }) {
  const [selected, setSelected] = useState('本地化插件')
  const client = useQueryClient()
  const release = useQuery({ queryKey: releaseKey, queryFn: ({ signal }) => browserApi.release(signal) })
  const localStatus = useBrowserStatus()
  const refreshing = release.isFetching || localStatus.isFetching
  const groups = [
    { label: '本地化插件', items: local.filter((item) => plugin.providers.includes(item.id)), status: plugin.enabled ? '已启用' : '未接入' },
    { label: '远程与授权', items: remote, status: '待接入' },
  ]

  return (
    <Tabs value={selected} onValueChange={setSelected} className='min-w-0'>
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <TabsList aria-label='连接器类型'>
          {groups.map((group) => <TabsTrigger key={group.label} value={group.label}>{group.label}</TabsTrigger>)}
        </TabsList>
        <Button size='sm' variant='outline' disabled={refreshing}
          onClick={() => void client.invalidateQueries({ queryKey: ['connectors'] })}>
          <RefreshCw className={refreshing ? 'animate-spin' : undefined} />刷新
        </Button>
      </div>
      {groups.map((group) => (
        <TabsContent key={group.label} value={group.label}>
          <div className='grid items-start gap-3 pt-2 sm:grid-cols-2 lg:grid-cols-3'>
            {group.label === '本地化插件' && plugin.providers.includes('browser-extension') && (
              <BrowserConnectorCard release={release.data} connection={localStatus.data} checking={localStatus.isPending}
                failed={release.isError} onPublished={(next) => client.setQueryData(releaseKey, next)} />
            )}
            {group === groups[0] && <BrowserDataCard />}
            {group.items.map((item) => (
              <Card key={item.id}>
                <CardHeader>
                  <CardTitle>
                    <span className='flex items-center gap-2'>
                      <item.icon className='size-4 shrink-0 text-primary' aria-hidden='true' />
                      {item.name}
                    </span>
                  </CardTitle>
                  <CardDescription>{item.desc}</CardDescription>
                  <CardAction><Badge variant='outline'>{group.status}</Badge></CardAction>
                </CardHeader>
              </Card>
            ))}
          </div>
        </TabsContent>
      ))}
    </Tabs>
  )
}
