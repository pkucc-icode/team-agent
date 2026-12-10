if (!globalThis.teamAgentDataBridge) {
  globalThis.teamAgentDataBridge = true;
  window.addEventListener('message', receiveBrowserDataRequest);
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== 'browser-data-publication' || sender.id !== chrome.runtime.id ||
        sender.url !== chrome.runtime.getURL('options.html')) return;
    updatePublication(message).then(reply, (error) => reply({ error: error.message }));
    return true;
  });
}

async function updatePublication({ operation, payload }) {
  const base = '/api/v1/connectors/browser-data';
  const init = { credentials: 'same-origin', cache: 'no-store' };
  let path = base;
  if (operation === 'publish') {
    path += '/publish';
    Object.assign(init, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  } else if (operation === 'withdraw') {
    path += '/' + encodeURIComponent(payload.id);
    init.method = 'DELETE';
  } else if (operation !== 'catalog') {
    throw new Error('未知的发布操作');
  }
  const response = await fetch(path, init);
  if (response.status === 204) return { ok: true };
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : '请检查工作台登录状态和工具配置');
  return result;
}

async function receiveBrowserDataRequest(event) {
  const message = event.data;
  if (event.source !== window || event.origin !== location.origin ||
      message?.source !== 'team-agent-data-web' || typeof message.id !== 'string' ||
      !['status', 'execute'].includes(message.type)) return;
  function reply(result) {
    window.postMessage({ source: 'team-agent-data-extension', id: message.id, result }, location.origin);
  }
  try {
    let action;
    if (message.type === 'execute') {
      const { tool, revision, arguments: parameters } = message.action ?? {};
      const response = await fetch('/api/v1/connectors/browser-data/resolve', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool, revision, arguments: parameters }),
      });
      const result = await response.json();
      if (!response.ok) return reply({ error: typeof result.detail === 'string' ? result.detail : '查询配置或参数无效' });
      action = result;
    }
    reply(await chrome.runtime.sendMessage({ type: message.type, action }));
  } catch {
    reply({ error: '无法验证查询或连接浏览器数据扩展' });
  }
}
