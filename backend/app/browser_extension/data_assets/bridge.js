if (!globalThis.teamAgentDataBridge) {
  globalThis.teamAgentDataBridge = true;
  window.addEventListener('message', receiveBrowserDataRequest);
}

async function receiveBrowserDataRequest(event) {
  const message = event.data;
  if (event.source !== window || event.origin !== location.origin ||
      message?.source !== 'team-agent-data-web' || typeof message.id !== 'string' ||
      !['status', 'execute', 'configure', 'inspect'].includes(message.type)) return;
  function reply(result) {
    window.postMessage({ source: 'team-agent-data-extension', id: message.id, result }, location.origin);
  }
  try {
    let action;
    if (message.type === 'execute' || message.type === 'inspect') {
      const { tool, revision, arguments: parameters } = message.action ?? {};
      const response = await fetch('/api/v1/connectors/browser-data/resolve', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool, revision, arguments: parameters }),
      });
      const result = await response.json();
      if (!response.ok) return reply({ error: typeof result.detail === 'string' ? result.detail : '查询配置或参数无效' });
      action = result;
    }
    if (message.type === 'configure') {
      const response = await fetch('/api/v1/connectors/browser-data', { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) return reply({ error: '请先登录工作台' });
      const { scope } = await response.json();
      action = { ...message.action, scope };
    }
    reply(await chrome.runtime.sendMessage({ type: message.type, action }));
  } catch {
    reply({ error: '无法验证查询或连接浏览器数据扩展' });
  }
}
