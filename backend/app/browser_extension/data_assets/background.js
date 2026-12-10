let policy;
const sitePattern = (url) => `${url.protocol}//${url.hostname}/*`;
const own = (value, key) => value != null && Object.hasOwn(value, key) ? value[key] : undefined;
const responseLimit = 256 * 1024;
const installMessage = '扩展缺少有效的查询配置，请从工作台「连接器」下载 ZIP，完整解压后重新加载。';

async function loadPolicy() {
  if (policy) return policy;
  try {
    const response = await fetch(chrome.runtime.getURL('policy.json'));
    if (!response.ok) throw new Error();
    const config = await response.json();
    if (!config || typeof config.workbench !== 'string' || !config.tools ||
        typeof config.tools !== 'object' || Array.isArray(config.tools)) throw new Error();
    policy = config;
    return policy;
  } catch {
    throw new Error(installMessage);
  }
}

chrome.action.onClicked.addListener((tab) => {
  if (!tab.url || tab.incognito) return;
  if (!chrome.runtime.getManifest().content_scripts?.length) {
    void chrome.action.setBadgeText({ tabId: tab.id, text: '!' });
    void chrome.action.setTitle({ tabId: tab.id, title: installMessage });
    return;
  }
  const url = new URL(tab.url);
  if (url.protocol !== 'https:') return;
  chrome.permissions.request({ origins: [sitePattern(url)] }).then(
    (allowed) => chrome.action.setBadgeText({ tabId: tab.id, text: allowed ? 'OK' : '' }),
    () => chrome.action.setBadgeText({ tabId: tab.id, text: '!' }),
  );
});

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('接口未返回数据');
  const decoder = new TextDecoder();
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
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function execute(config, action) {
  const tool = own(config.tools, action?.tool);
  if (!tool || tool.revision !== action.revision) throw new Error('查询配置已更新，请重新下载并加载扩展');
  const url = new URL(tool.url);
  if (url.origin === config.workbench) throw new Error('查询地址不能指向工作台');
  const parameters = action.arguments;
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
    if (!/^application\/(?:json|[\w.+-]+\+json)\b/i.test(response.headers.get('content-type') ?? '')) {
      throw new Error('业务系统未返回 JSON，请检查登录状态和接口地址');
    }
    let rows = await readJson(response);
    for (const key of tool.rows) rows = own(rows, key);
    if (rows && typeof rows === 'object' && !Array.isArray(rows)) rows = [rows];
    if (!Array.isArray(rows)) throw new Error('返回数据与配置的记录路径不匹配');
    const result = [];
    for (const row of rows.slice(0, 50)) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const fields = Object.create(null);
      for (const key of tool.fields) {
        const value = own(row, key);
        if (typeof value === 'string') fields[key] = value.slice(0, 500);
        else if (value === null || typeof value === 'number' || typeof value === 'boolean') fields[key] = value;
      }
      if (JSON.stringify([...result, fields]).length > 7500) break;
      result.push(fields);
    }
    return { data: JSON.stringify({ rows: result, truncated: result.length < rows.length }) };
  } catch (error) {
    if (controller.signal.aborted) throw new Error('业务接口查询超时');
    if (error instanceof SyntaxError) throw new Error('业务接口返回了无效 JSON');
    if (error instanceof TypeError) throw new Error('无法访问业务系统，请检查内网连接');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  async function handle() {
    const config = await loadPolicy();
    if (!sender.tab || sender.tab.incognito || sender.frameId !== 0 || sender.origin !== config.workbench) {
      throw new Error('请从已配置的工作台打开数据连接器');
    }
    if (message.type === 'status') return { version: chrome.runtime.getManifest().version };
    if (message.type === 'execute') return execute(config, message.action);
    throw new Error('未知的数据连接器请求');
  }
  handle().then(reply, (error) => reply({ error: error.message }));
  return true;
});
