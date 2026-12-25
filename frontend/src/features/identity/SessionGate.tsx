import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { useAppName, workspaceSubtitle } from '@/context/app-name'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { identitySessionKey, type IdentitySession, signIn, signOut, useIdentitySession } from './session'

type RememberedAccount = { department_code: string; username: string }

const rememberedAccountKey = 'identity.remembered-account'

function readRememberedAccount(): RememberedAccount | null {
  try {
    const account = JSON.parse(localStorage.getItem(rememberedAccountKey) ?? 'null')
    if (typeof account?.department_code === 'string' && account.department_code.length > 0 && account.department_code.length <= 64 &&
        typeof account.username === 'string' && account.username.length > 0 && account.username.length <= 254) {
      return { department_code: account.department_code, username: account.username }
    }
  } catch {
    // Missing browser storage or invalid saved data should not block login.
  }
  return null
}

function saveRememberedAccount(account: RememberedAccount | null) {
  try {
    if (account) localStorage.setItem(rememberedAccountKey, JSON.stringify(account))
    else localStorage.removeItem(rememberedAccountKey)
  } catch {
    // Login still works when browser storage is unavailable.
  }
}

const hiveRows = [
  '........', '..o.....', '.o.oo...', 'o.oaxo..',
  '.oaxaoo.', '..oaoo..', '...o.o..', '........',
]

// Half a column is 535 units. Each 890-unit row alternates sloped and vertical seams.
const hiveRoutes = [
  'M500 5318 L1035 5627 1570 5318 V4737 L2105 4428 2640 4737 3175 4428 V3847 L3710 3538 4245 3847 4780 3538 V2957 L5315 2648 V2067 L5850 1758 V1177 L6385 868 V287 L6920 -22',
  'M8525 2067 L7990 1758 7455 2067 6920 1758 6385 2067 V2648 L5850 2957 5315 2648 4780 2957 V3538 L5315 3847 V4428 L4780 4737 4245 4428 3710 4737 V5318 L3175 5627 V6208 L2640 6517 V7098',
]

function LoginForm() {
  const fieldsId = useId()
  const appName = useAppName()
  const [rememberedAccount] = useState(readRememberedAccount)
  const [rememberAccount, setRememberAccount] = useState(rememberedAccount !== null)
  const queryClient = useQueryClient()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const credentials = {
      department_code: String(fields.get('department_code') ?? '').trim(),
      username: String(fields.get('username') ?? '').trim(),
      password: String(fields.get('password') ?? ''),
    }
    setPending(true)
    setError('')
    try {
      const session = await signIn(credentials)
      saveRememberedAccount(rememberAccount ? { department_code: credentials.department_code, username: credentials.username } : null)
      await queryClient.cancelQueries()
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'identity' })
      queryClient.setQueryData(identitySessionKey, session)
    } catch (error) {
      setError(error instanceof Error ? error.message : '登录失败，请稍后重试')
    } finally {
      setPending(false)
    }
  }

  return (
    <main className="grid min-h-screen min-h-dvh content-center bg-background px-6 py-12 text-foreground sm:px-10 lg:grid-cols-2 lg:content-stretch lg:p-0">
      <header className="login-form-entry z-10 mb-10 flex w-full max-w-sm items-center gap-4 justify-self-center lg:col-start-1 lg:row-start-1 lg:m-0 lg:w-4/5 lg:max-w-none lg:self-start lg:gap-3 lg:pt-[6vh]">
        <img src="/favicon.svg" alt="" className="size-16 shrink-0 sm:size-20 lg:size-11" />
        <div className="min-w-0">
          <p className="break-words text-3xl font-semibold tracking-tight lg:truncate lg:text-xl">{appName}</p>
          <p className="text-xs text-muted-foreground">{workspaceSubtitle}</p>
        </div>
      </header>
      <aside className="login-hive relative hidden min-w-0 overflow-hidden border-r lg:col-start-1 lg:row-start-1 lg:block">
        <div className="login-hive-grid" aria-hidden="true">
          <div className="login-hive-drift">
            {hiveRows.map((row, index) => (
              <div className="login-hive-row" key={index}>
                {Array.from(row, (tone, column) => (
                  <span key={column} className="login-hive-cell" data-tone={tone}
                    style={{ animationDelay: (index + column) * 55 + 'ms' }} />
                ))}
              </div>
            ))}
            <svg className="login-hive-circuit" viewBox="0 0 9025 7120" preserveAspectRatio="none">
              {hiveRoutes.map((route) => (
                <g key={route}>
                  <path d={route} opacity=".55" />
                  <path d={route} pathLength="1000" className="trail" />
                  <path d={route} pathLength="1000" className="pulse" />
                  <path d={route} pathLength="1000" className="tip" />
                </g>
              ))}
            </svg>
          </div>
        </div>
        <div className="login-form-entry absolute inset-x-[10%] bottom-[8%] top-0 flex flex-col justify-center">
          <p className="text-[clamp(2.125rem,3.2vw,3.25rem)] font-semibold leading-[1.2] tracking-tight text-foreground">
            <span className="block">团队知识</span>
            <span className="mt-2 block text-primary">与智能体协作</span>
          </p>
          <p className="mt-5 max-w-xs text-sm leading-6 text-muted-foreground">共享知识与技能，分派任务，汇总成果。</p>
        </div>
      </aside>
      <section className="flex items-center justify-center lg:col-start-2 lg:row-start-1 lg:px-10 lg:py-12">
        <div className="login-form-entry w-full max-w-sm">
          <h1 id={fieldsId + '-title'} className="mb-6 text-2xl font-semibold tracking-tight lg:mb-8 lg:text-3xl">登录</h1>
          <form className="space-y-5" onSubmit={submit} aria-labelledby={fieldsId + '-title'} aria-busy={pending}>
            <fieldset className="space-y-4" disabled={pending}>
              <div className="space-y-2">
                <Label htmlFor={fieldsId + '-department-code'}>部门编号</Label>
                <Input id={fieldsId + '-department-code'} name="department_code" defaultValue={rememberedAccount?.department_code} autoCapitalize="none" spellCheck={false} required maxLength={64} />
              </div>
              <div className="space-y-2">
                <Label htmlFor={fieldsId + '-user'}>用户名</Label>
                <Input id={fieldsId + '-user'} name="username" defaultValue={rememberedAccount?.username} autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={254} />
              </div>
              <div className="space-y-2">
                <Label htmlFor={fieldsId + '-password'}>密码</Label>
                <Input id={fieldsId + '-password'} name="password" type="password" autoComplete="current-password" required maxLength={256} />
              </div>
              <Field orientation="horizontal" className="gap-2">
                <Checkbox id={fieldsId + '-remember'} checked={rememberAccount} disabled={pending}
                  onCheckedChange={(checked) => {
                    setRememberAccount(checked === true)
                    if (checked !== true) saveRememberedAccount(null)
                  }} />
                <FieldLabel htmlFor={fieldsId + '-remember'}>记住登录账号</FieldLabel>
              </Field>
            </fieldset>
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <Button type="submit" className="w-full" disabled={pending}>{pending ? '正在登录…' : '登录'}</Button>
          </form>
        </div>
      </section>
    </main>
  )
}

export function SessionGate({ children }: { children: (session: IdentitySession) => ReactNode }) {
  const session = useIdentitySession()
  if (session.isPending) {
    return <main className="grid min-h-dvh place-items-center" role="status">正在检查登录状态…</main>
  }
  if (session.isError) {
    return (
      <main className="grid min-h-dvh place-items-center">
        <div className="space-y-4 text-center">
          <p role="alert">无法检查登录状态</p>
          <Button variant="outline" onClick={() => void session.refetch()}>重试</Button>
        </div>
      </main>
    )
  }
  return session.data ? children(session.data) : <LoginForm />
}

export function useSignOut(sessionClient: QueryClient) {
  const [pending, setPending] = useState(false)

  async function logout() {
    setPending(true)
    try {
      await signOut()
      await sessionClient.cancelQueries()
      sessionClient.setQueryData(identitySessionKey, null)
      sessionClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'identity' })
    } catch {
      toast.error('退出失败，请重试')
    } finally {
      setPending(false)
    }
  }

  return { logout, pending }
}
