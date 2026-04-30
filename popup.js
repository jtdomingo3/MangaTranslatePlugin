document.addEventListener('DOMContentLoaded', async () => {
  const groqKeyInput = document.getElementById('groqKey');
  const saveBtn = document.getElementById('saveKey');
  const translateBtn = document.getElementById('translatePage');
  const statusDiv = document.getElementById('status');

  // Load saved key
  const data = await chrome.storage.local.get('groqKey');
  if (data.groqKey) {
    groqKeyInput.value = data.groqKey;
  }

  saveBtn.addEventListener('click', async () => {
    const key = groqKeyInput.value.trim();
    await chrome.storage.local.set({ groqKey: key });
    showStatus('Groq key saved!', 'success');
  });

  translateBtn.addEventListener('click', async () => {
    // We can translate even without a key if a default is in background.js,
    // but better to encourage the user to save theirs.
    showStatus('Translating with Groq...', 'success');
    
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      try {
        await chrome.tabs.sendMessage(tab.id, { action: 'TRANSLATE_PAGE' });
      } catch (err) {
        showStatus('Error: Refresh the page and try again', 'error');
        console.error(err);
      }
    }
  });

  function showStatus(text, type) {
    statusDiv.textContent = text;
    statusDiv.className = 'status ' + type;
    setTimeout(() => {
      if (statusDiv.textContent === text) {
        statusDiv.textContent = '';
      }
    }, 4000);
  }
});
