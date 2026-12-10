const options = document.querySelector('#options');
const currentSite = document.querySelector('#current-site');
const allSites = document.querySelector('#all-sites');
const message = document.querySelector('#message');
const allWebsites = ['http://*/*', 'https://*/*'];
const bridgeId = 'browser-data-workbench';

function showError(error) {
  message.textContent = error.message;
}

async function start() {
  const manifest = chrome.runtime.getManifest();
  const sourceExtension = !manifest.content_scripts?.length;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = /^https?:\/\//.test(tab?.url ?? '') && !tab.incognito ? new URL(tab.url) : null;
  const site = url ? `${url.protocol}//${url.hostname}/*` : null;
  let workbench = sourceExtension
    ? (await chrome.storage.local.get('workbench')).workbench
    : (await (await fetch(chrome.runtime.getURL('policy.json'))).json()).workbench;

  async function updatePermissions() {
    const allGranted = await chrome.permissions.contains({ origins: allWebsites });
    allSites.textContent = allGranted ? '已允许访问所有网站' : '允许访问所有网站';
    allSites.disabled = allGranted;
    const siteGranted = site && await chrome.permissions.contains({ origins: [site] });
    currentSite.textContent = siteGranted ? '已允许访问当前网站' : '允许访问当前网站';
    currentSite.disabled = !site || siteGranted;
  }

  function authorize(button, origins) {
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const granted = await chrome.permissions.request({ origins });
        message.textContent = granted ? '访问权限已授予。' : '访问权限未授予。';
      } catch (error) {
        showError(error);
      } finally {
        await updatePermissions();
      }
    });
  }

  authorize(allSites, allWebsites);
  if (site) authorize(currentSite, [site]);

  options.addEventListener('click', async () => {
    options.disabled = true;
    try {
      if (!workbench) {
        if (!sourceExtension || !url) throw new Error('首次使用请从已登录的工作台打开「选项」。');
        if (!await chrome.permissions.request({ origins: [site] })) throw new Error('需要允许访问工作台。');
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: async () => {
            const response = await fetch('/api/v1/connectors/browser-data', { credentials: 'same-origin' });
            if (!response.ok) return false;
            const catalog = await response.json();
            return /^[a-f0-9]{64}$/.test(catalog.scope) && Array.isArray(catalog.items);
          },
        });
        if (!result) throw new Error('首次使用请从已登录的工作台打开「选项」。');
        const registration = { id: bridgeId, matches: [site], js: ['bridge.js'] };
        const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [bridgeId] });
        if (existing.length) await chrome.scripting.updateContentScripts([registration]);
        else await chrome.scripting.registerContentScripts([registration]);
        await chrome.storage.local.set({ workbench: url.origin });
        workbench = url.origin;
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['bridge.js'] });
      }
      await chrome.tabs.create({ url: workbench + '/#browser-data-settings' });
    } catch (error) {
      showError(error);
    } finally {
      options.disabled = false;
      await updatePermissions();
    }
  });

  options.disabled = false;
  await updatePermissions();
}

start().catch(showError);
