const form = document.querySelector('#query');
const editor = document.querySelector('#editor');
const output = document.querySelector('#result');
const status = document.querySelector('#status');
const list = document.querySelector('#queries');
const workbenchInput = document.querySelector('#workbench');
const buttons = Object.fromEntries(['new-query', 'test-query', 'delete-query', 'publish-query', 'withdraw-query', 'import-queries']
  .map((id) => [id, document.getElementById(id)]));
const prefix = 'local-query:';
const bridgeId = 'browser-data-workbench';
const sourceExtension = !chrome.runtime.getManifest().content_scripts?.length;
const records = new Map();
let selected;
let testedPolicy;
let busy = false;

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function webUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请输入不含账号和密码的 HTTP 或 HTTPS 地址。');
  }
  return url;
}

function sitePattern(url) {
  return `${url.protocol}//${url.hostname}/*`;
}

function readForm() {
  const field = (name) => form.elements.namedItem(name).value.trim();
  const list = (name, separator) => field(name).split(separator).map((value) => value.trim()).filter(Boolean);
  return {
    name: field('name'), description: field('description'),
    policy: { url: webUrl(field('url')).href, parameters: list('parameters', ','), rows: list('rows', '.'), fields: list('fields', ',') },
  };
}

function render() {
  list.replaceChildren();
  for (const record of records.values()) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = record.name;
    button.disabled = busy || record.id === selected?.id;
    button.addEventListener('click', () => select(record));
    item.append(button, record.publication ? ' 已发布' : ' 本地');
    list.append(item);
  }
  editor.disabled = busy;
  for (const button of Object.values(buttons)) button.disabled = busy;
  buttons['delete-query'].hidden = !selected || Boolean(selected.publication);
  buttons['withdraw-query'].hidden = !selected?.publication;
}

function select(record) {
  selected = record;
  testedPolicy = record?.testedPolicy;
  form.reset();
  output.hidden = true;
  status.textContent = '';
  if (record) {
    const { url, parameters, rows, fields } = record.policy;
    const values = { name: record.name, description: record.description, url, parameters: parameters.join(','),
      rows: rows.join('.'), fields: fields.join(',') };
    for (const [name, value] of Object.entries(values)) form.elements.namedItem(name).value = value;
    if (record.publication) workbenchInput.value = record.publication.workbench;
  }
  render();
}

async function run(operation) {
  if (busy) return;
  busy = true;
  status.textContent = '';
  render();
  try {
    await operation();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    render();
  }
}

async function askExtension(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (response?.error || !response) throw new Error(response?.error || '扩展后台未响应，请重新加载扩展');
  return response;
}

async function save(input, validatedPolicy = input.policy) {
  const previous = selected;
  const tested = JSON.stringify(validatedPolicy) === testedPolicy ? testedPolicy : undefined;
  const record = { ...previous, ...input, id: previous?.id ?? randomHex(10), policy: validatedPolicy, testedPolicy: tested };
  await store(record);
  return record;
}

async function store(record) {
  await chrome.storage.local.set({ [prefix + record.id]: record });
  records.set(record.id, record);
  selected = record;
}

async function contact(tab, operation, payload) {
  let result;
  try {
    result = await chrome.tabs.sendMessage(tab.id, { type: 'browser-data-publication', operation, payload }, { frameId: 0 });
  } catch {
    throw new Error('工作台未响应，请刷新已登录的工作台页面后重试。');
  }
  if (!result || result.error) throw new Error(result?.error || '工作台未返回发布结果');
  return result;
}

async function publicationContext() {
  const url = webUrl(workbenchInput.value.trim() || selected?.publication?.workbench || '');
  const saved = selected?.publication;
  if (saved && saved.workbench !== url.origin) throw new Error('请使用原工作台管理已发布的查询。');
  if (!sourceExtension && url.origin !== workbenchInput.dataset.packagedOrigin) {
    throw new Error('请使用下载扩展时的工作台地址。');
  }
  const pattern = sitePattern(url);
  if (!await chrome.permissions.request({ origins: [pattern] })) throw new Error('请允许扩展访问工作台。');
  const tabs = await chrome.tabs.query({ url: [pattern] });
  const tab = tabs.find((candidate) => !candidate.incognito && candidate.url && new URL(candidate.url).origin === url.origin);
  if (!tab) throw new Error('请打开并登录填写的工作台，再重试发布操作。');
  if (sourceExtension) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['bridge.js'] });
  const catalog = await contact(tab, 'catalog');
  if (!/^[a-f0-9]{64}$/.test(catalog.scope) || !Array.isArray(catalog.items)) {
    throw new Error('请先登录支持数据连接器的工作台。');
  }
  if (saved && saved.scope !== catalog.scope) throw new Error('请登录原发布账号后重试。');
  if (sourceExtension) {
    const registration = { id: bridgeId, matches: [pattern], js: ['bridge.js'] };
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [bridgeId] });
    if (existing.length) await chrome.scripting.updateContentScripts([registration]);
    else await chrome.scripting.registerContentScripts([registration]);
    await chrome.storage.local.set({ workbench: url.origin });
  }
  return { tab, scope: catalog.scope, items: catalog.items, workbench: url.origin };
}

buttons['new-query'].addEventListener('click', () => select());
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const input = readForm();
    const { policy } = await askExtension({ type: 'validate-local-query', policy: input.policy });
    await save(input, policy);
    status.textContent = '已保存到浏览器。';
  });
});

buttons['test-query'].addEventListener('click', () => {
  if (!form.reportValidity()) return;
  void run(async () => {
    const input = readForm();
    const args = JSON.parse(document.querySelector('#arguments').value.trim() || '{}');
    if (!await chrome.permissions.request({ origins: [sitePattern(webUrl(input.policy.url))] })) {
      throw new Error('请允许扩展访问此业务站点。');
    }
    output.hidden = true;
    const { data } = await askExtension({ type: 'test-local-query', policy: input.policy, arguments: args });
    testedPolicy = JSON.stringify(input.policy);
    await save(input);
    output.textContent = JSON.stringify(JSON.parse(data), null, 2);
    output.hidden = false;
    status.textContent = '测试成功，配置已保存到浏览器。';
  });
});

buttons['publish-query'].addEventListener('click', () => {
  if (!form.reportValidity()) return;
  void run(async () => {
    const input = readForm();
    if (JSON.stringify(input.policy) !== testedPolicy) throw new Error('请先测试当前接口配置。');
    const { tab, scope, items, workbench } = await publicationContext();
    const record = await save(input);
    const before = record.publication;
    const revision = randomHex(32);
    const tool = before?.tool ?? 'query';
    const existing = items.find((item) => item.id === 'local.browser-data.' + record.id);
    if (existing && existing.revision !== before?.revision) throw new Error('工作台上的发布版本已变更，请先导入已发布的查询。');
    await chrome.storage.local.set({ [`query:${scope}:${revision}`]: record.policy });
    await contact(tab, 'publish', { id: record.id, name: record.name, description: record.description,
      parameters: record.policy.parameters, revision, tool, scope, expected_revision: existing?.revision });
    await store({ ...record, publication: { scope, revision, tool, workbench } });
    if (before) await chrome.storage.local.remove(`query:${before.scope}:${before.revision}`);
    status.textContent = '查询已发布，可在智能体能力配置中启用。';
  });
});

buttons['withdraw-query'].addEventListener('click', () => void run(async () => {
  if (!selected?.publication) return;
  const { tab } = await publicationContext();
  const { publication, ...local } = selected;
  await contact(tab, 'withdraw', { id: local.id });
  await store(local);
  await chrome.storage.local.remove(`query:${publication.scope}:${publication.revision}`);
  status.textContent = '已撤下 Agent 工具，本地查询已保留。';
}));

buttons['delete-query'].addEventListener('click', () => void run(async () => {
  if (!selected || selected.publication || !confirm(`删除本地查询「${selected.name}」？`)) return;
  await chrome.storage.local.remove(prefix + selected.id);
  records.delete(selected.id);
  select();
  status.textContent = '已删除本地查询。';
}));

buttons['import-queries'].addEventListener('click', () => void run(async () => {
  const { scope, items, workbench } = await publicationContext();
  const imported = [];
  for (const item of items) {
    const id = item.id.replace(/^local\.browser-data\./, '');
    if (records.get(id)?.publication?.revision === item.revision) continue;
    const key = `query:${scope}:${item.revision}`;
    const policy = (await chrome.storage.local.get(key))[key];
    if (!policy) continue;
    const record = { id, name: item.name, description: item.description, policy, testedPolicy: JSON.stringify(policy),
      publication: { scope, revision: item.revision, tool: item.tool_id, workbench } };
    await store(record);
    imported.push(record);
  }
  if (imported.length) select(imported[0]);
  status.textContent = imported.length ? `已导入 ${imported.length} 条查询。` : '当前浏览器没有可导入的查询。';
}));

async function start() {
  const stored = await chrome.storage.local.get(null);
  for (const [key, value] of Object.entries(stored)) {
    if (key.startsWith(prefix)) records.set(value.id, value);
  }
  if (sourceExtension) {
    workbenchInput.value = stored.workbench || '';
  } else {
    const response = await fetch(chrome.runtime.getURL('policy.json'));
    const { workbench } = await response.json();
    workbenchInput.value = workbench;
    workbenchInput.dataset.packagedOrigin = workbench;
    workbenchInput.readOnly = true;
  }
  select(records.values().next().value);
}

void run(start);
