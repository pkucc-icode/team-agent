let policy;
const sitePattern = (url) => `${url.protocol}//${url.hostname}/*`;
const own = (value, key) => value != null && Object.hasOwn(value, key) ? value[key] : undefined;
const responseLimit = 256 * 1024;
const resultLimit = 7500;
const webProtocols = ['http:', 'https:'];
const sourceExtension = !chrome.runtime.getManifest().content_scripts?.length;
const bridgeId = 'browser-data-workbench';
const bindMessage = '请登录工作台，右键点击扩展图标，选择「连接当前页为工作台」。';
const installMessage = '扩展缺少工作台地址，请从工作台「连接器」下载 ZIP，完整解压后重新加载。';

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'configure-query', title: '配置数据查询', contexts: ['action'] });
  if (sourceExtension) {
    chrome.contextMenus.create({ id: 'bind-workbench', title: '连接当前页为工作台', contexts: ['action'] });
  }
});

chrome.contextMenus.onClicked.addListener(async ({ menuItemId }, tab) => {
  if (menuItemId === 'bind-workbench' && sourceExtension) {
    if (!tab?.id || !tab.url || tab.incognito) return;
    try {
      const url = new URL(tab.url);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error(bindMessage);
      const matches = [sitePattern(url)];
      if (!await chrome.permissions.request({ origins: matches })) throw new Error('未授权访问当前工作台。');
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async () => {
          const response = await fetch('/api/v1/connectors/browser-data', { credentials: 'same-origin' });
          if (!response.ok) return false;
          const catalog = await response.json();
          return /^[a-f0-9]{64}$/.test(catalog.scope) && Array.isArray(catalog.items);
        },
      });
      if (!result) throw new Error('请先登录支持数据连接器的工作台，再绑定当前页。');
      const registration = { id: bridgeId, matches, js: ['bridge.js'] };
      const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [bridgeId] });
      if (existing.length) await chrome.scripting.updateContentScripts([registration]);
      else await chrome.scripting.registerContentScripts([registration]);
      await chrome.storage.local.set({ workbench: url.origin });
      await chrome.action.setTitle({ tabId: tab.id, title: '工作台已连接' });
      await chrome.tabs.reload(tab.id);
    } catch (error) {
      await chrome.action.setBadgeText({ tabId: tab.id, text: '!' });
      await chrome.action.setTitle({ tabId: tab.id, title: error.message });
    }
    return;
  }
  if (menuItemId !== 'configure-query') return;
  try {
    const config = await loadPolicy();
    await chrome.tabs.create({ url: config.workbench + '/#connectors' });
  } catch (error) {
    await chrome.action.setTitle({ title: error.message });
  }
});

async function loadPolicy() {
  if (sourceExtension) {
    const { workbench } = await chrome.storage.local.get('workbench');
    if (!workbench) throw new Error(bindMessage);
    return { workbench };
  }
  if (policy) return policy;
  try {
    const response = await fetch(chrome.runtime.getURL('policy.json'));
    if (!response.ok) throw new Error();
    const config = await response.json();
    if (!config || typeof config.workbench !== 'string') throw new Error();
    policy = config;
    return policy;
  } catch {
    throw new Error(installMessage);
  }
}

chrome.action.onClicked.addListener((tab) => {
  if (!tab.url || tab.incognito) return;
  const url = new URL(tab.url);
  if (!webProtocols.includes(url.protocol)) return;
  chrome.permissions.request({ origins: [sitePattern(url)] }).then(
    (allowed) => chrome.action.setBadgeText({ tabId: tab.id, text: allowed ? 'OK' : '' }),
    () => chrome.action.setBadgeText({ tabId: tab.id, text: '!' }),
  );
});

async function readText(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('接口未返回数据');
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(response.headers.get('content-type') ?? '');
  let decoder;
  try {
    decoder = new TextDecoder(charset?.[1]);
  } catch {
    decoder = new TextDecoder();
  }
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimit) throw new Error('接口响应超过大小限制');
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function textResult(format, text) {
  let content = text.slice(0, resultLimit);
  while (true) {
    const result = JSON.stringify({ format, content, truncated: content.length < text.length });
    if (result.length <= resultLimit) return { data: result };
    content = content.slice(0, Math.floor(content.length * 0.8));
  }
}

function jsonResult(value, tool) {
  for (const key of tool.rows) value = own(value, key);
  if (value === undefined) throw new Error('返回数据与配置的记录路径不匹配');
  if (!tool.fields.length) {
    const truncated = Array.isArray(value) && value.length > 50;
    const data = JSON.stringify({ value: truncated ? value.slice(0, 50) : value, truncated });
    return data.length <= resultLimit ? { data } : textResult('json-preview', JSON.stringify(value));
  }
  const rows = Array.isArray(value) ? value : [value];
  const result = [];
  for (const row of rows.slice(0, 50)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const fields = Object.create(null);
    for (const key of tool.fields) {
      const field = own(row, key);
      if (typeof field === 'string') fields[key] = field.slice(0, 500);
      else if (field === null || typeof field === 'number' || typeof field === 'boolean') fields[key] = field;
    }
    if (JSON.stringify({ rows: [...result, fields], truncated: true }).length > resultLimit) break;
    result.push(fields);
  }
  return { data: JSON.stringify({ rows: result, truncated: result.length < rows.length }) };
}

async function execute(config, tool, parameters) {
  const url = new URL(tool.url);
  if (url.origin === config.workbench) throw new Error('查询地址不能指向工作台');
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new Error('查询参数格式不正确');
  }
  for (const [name, value] of Object.entries(parameters)) {
    if (!tool.parameters.includes(name) || typeof value !== 'string' || value.length > 300) {
      throw new Error('查询参数不符合配置');
    }
    url.searchParams.set(name, value);
  }
  if (!await chrome.permissions.contains({ origins: [sitePattern(url)] })) {
    throw new Error('请打开业务系统并点击浏览器数据连接器图标授权');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, { method: 'GET', credentials: 'include', redirect: 'manual',
      cache: 'no-store', signal: controller.signal });
    if ([401, 403].includes(response.status) || response.type === 'opaqueredirect') {
      throw new Error('业务系统拒绝查询或发生跳转，请检查登录和访问权限');
    }
    if (!response.ok) throw new Error(`业务接口请求失败（${response.status}）`);
    const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (contentType === 'application/json' || contentType.endsWith('+json')) {
      return jsonResult(JSON.parse(await readText(response)), tool);
    }
    if (['text/html', 'application/xhtml+xml'].includes(contentType)) {
      return textResult('html', await readText(response));
    }
    throw new Error('接口响应类型不受支持，请使用返回 JSON 或 HTML 的地址');
  } catch (error) {
    if (controller.signal.aborted) throw new Error('业务接口查询超时');
    if (error instanceof SyntaxError) throw new Error('业务接口返回了无效 JSON');
    if (error instanceof TypeError) throw new Error('无法访问业务系统，请检查内网连接');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

const identifier = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const digest = /^[a-f0-9]{64}$/;

function storageKey(scope, revision) {
  if (!digest.test(scope) || !digest.test(revision)) throw new Error('查询配置或登录状态无效');
  return `query:${scope}:${revision}`;
}

function validateFields(fields, maximum) {
  if (!Array.isArray(fields) || fields.length > maximum ||
      fields.some((field) => typeof field !== 'string' || !identifier.test(field))) {
    throw new Error('参数、记录路径或返回字段格式无效');
  }
}

async function configure(config, action) {
  const tool = action?.policy;
  if (!tool || typeof tool.url !== 'string' || tool.url.length > 2048) throw new Error('请输入有效的接口地址');
  const url = new URL(tool.url);
  if (!webProtocols.includes(url.protocol)) throw new Error('接口地址必须使用 HTTP 或 HTTPS');
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('接口地址不能包含账号、密码、查询参数或片段');
  }
  validateFields(tool.parameters, 12);
  validateFields(tool.rows, 8);
  validateFields(tool.fields, 24);
  if (new Set(tool.parameters).size !== tool.parameters.length || new Set(tool.fields).size !== tool.fields.length) {
    throw new Error('查询参数和返回字段不能重复');
  }
  const revision = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const key = storageKey(action.scope, revision);
  const result = await execute(config, tool, action.arguments);
  await chrome.storage.local.set({ [key]: { url: url.href, parameters: tool.parameters, rows: tool.rows, fields: tool.fields } });
  return { ...result, revision, scope: action.scope };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  async function handle() {
    const config = await loadPolicy();
    if (!sender.tab || sender.tab.incognito || sender.frameId !== 0 || sender.origin !== config.workbench) {
      throw new Error('请从已配置的工作台打开数据连接器');
    }
    if (message.type === 'status') return { version: chrome.runtime.getManifest().version, browserLocalQueries: true };
    if (message.type === 'configure') return configure(config, message.action);
    if (message.type === 'execute') {
      const key = storageKey(message.action?.scope, message.action?.revision);
      const tool = (await chrome.storage.local.get(key))[key];
      if (!tool) throw new Error('当前浏览器没有此查询配置，请使用发布查询时的浏览器');
      return execute(config, tool, message.action.arguments);
    }
    throw new Error('未知的数据连接器请求');
  }
  handle().then(reply, (error) => reply({ error: error.message }));
  return true;
});
