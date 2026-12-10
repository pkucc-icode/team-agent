import type { StatusTone } from '@/components/status-badge'

export const publicationLabels = { draft: '草稿', published: '已发布', pending: '待审核', rejected: '未通过' }

export const publicationTones = { draft: 'neutral', published: 'success', pending: 'warning', rejected: 'danger' } satisfies Record<keyof typeof publicationLabels, StatusTone>

export type Visibility = 'private' | 'team' | 'private_template' | 'template'
export const isTemplate = (visibility: Visibility) => visibility === 'private_template' || visibility === 'template'

export type AgentFields = {
  name: string
  description: string
  visibility: Visibility
  runtime: 'agent' | 'user'
  tags: string[]
  status?: 'draft' | 'published'
}

export type AgentSummary = Omit<AgentFields, 'status'> & {
  status: 'draft' | 'published' | 'pending' | 'rejected' | null
  can_request_team_template: boolean
  can_create_team_template: boolean
  can_delete: boolean
  delete_mode: 'direct' | 'approval' | null
  can_share: boolean
  can_create_team: boolean
  pending_action: 'publish' | 'delete' | null
  withdraw_approval_id: string | null
  creator_username?: string | null
  id: string
  version: number
  can_edit: boolean
  created_at: string
  updated_at: string
}

type ModelConfig = {
  provider_id?: string | null
  provider: string
  name: string
  url: string | null
  multimodal: boolean
  long_term_memory: boolean
}

export type LocalConnector = {
  id: string
  name: string
  description: string
  protocol: 'browser' | 'browser-data' | 'mcp'
  tools: string[]
}
export type Capabilities = Record<'tools' | 'skills' | 'mcp' | 'knowledge_bases', string[]>
export type Profiles = { agents: string }
export type AgentDetail = AgentSummary & {
  model: ModelConfig & { api_key_configured: boolean }
  capabilities: Capabilities
  profiles: Profiles
}

export type AgentInput = AgentFields & {
  model: ModelConfig & { api_key?: string | null }
  capabilities: Capabilities
  profiles: Profiles
}

export class AgentRequestError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

async function request<T>(path: string, method = 'GET', payload?: unknown): Promise<T> {
  const response = await fetch('/api/v1/agents' + path, {
    method,
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { detail?: unknown } | null
    throw new AgentRequestError(response.status, typeof data?.detail === 'string' ? data.detail : '智能体请求失败')
  }
  return (response.status === 204 || response.status === 202) ? undefined as T : await response.json() as T
}

export const agentApi = {
  localConnectors: () => request<{ items: LocalConnector[] }>('/local-connectors'),
  modelProviders: () => request<{ items: { id: string; display_name: string; default_model: string | null }[] }>('/model-providers'),
  list: () => request<{ items: AgentSummary[] }>(''),
  detail: (id: string) => request<AgentDetail>('/' + encodeURIComponent(id)),
  create: (input: AgentInput) => request<AgentDetail>('', 'POST', input),
  edit: (id: string, version: number, input: AgentInput) =>
    request<AgentDetail>('/' + encodeURIComponent(id), 'PUT', { ...input, version }),
  instantiate: (id: string, version: number, input: AgentInput, direct = false) =>
    request<AgentDetail>('/' + encodeURIComponent(id) + '/instantiate', 'POST', { ...input, version, direct }),
  saveTemplate: (id: string, version: number, input: AgentInput) =>
    request<AgentDetail>('/' + encodeURIComponent(id) + '/save-template', 'POST', { ...input, version }),
  publishTemplate: (id: string, version: number, input: AgentInput, direct: boolean) =>
    request<AgentDetail>('/' + encodeURIComponent(id) + '/publish-template', 'POST', { ...input, version, direct }),
  share: (id: string, version: number, input: AgentInput, direct = false) =>
    request<AgentDetail>('/' + encodeURIComponent(id) + '/share', 'POST', { ...input, version, direct }),
  remove: (id: string, version: number, mode: NonNullable<AgentSummary['delete_mode']>) =>
    request<undefined>('/' + encodeURIComponent(id) + '?' + new URLSearchParams({ version: String(version), expected_mode: mode }), 'DELETE'),
}
