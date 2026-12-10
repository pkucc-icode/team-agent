const options = document.querySelector('#options');
const currentSite = document.querySelector('#current-site');
const allSites = document.querySelector('#all-sites');
const message = document.querySelector('#message');
const allWebsites = ['http://*/*', 'https://*/*'];

function showError(error) {
  message.textContent = error.message;
}

async function start() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = /^https?:\/\//.test(tab?.url ?? '') && !tab.incognito ? new URL(tab.url) : null;
  const site = url ? `${url.protocol}//${url.hostname}/*` : null;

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
      await chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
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
