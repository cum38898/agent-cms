const button = document.getElementById('copy-request');
const manual = document.getElementById('manual-request');
const request = document.getElementById('request-text');
const status = document.getElementById('copy-status');

if (navigator.clipboard?.writeText) {
  manual.hidden = true;
  button.hidden = false;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(request.value);
      status.textContent = 'コピーしました。「Code」でサイト用のフォルダを選び、貼り付けてください。';
    } catch {
      manual.hidden = false;
      manual.open = true;
      button.hidden = true;
      request.focus();
      request.select();
      status.textContent = '選択した依頼文をコピーし、「Code」でサイト用のフォルダを選んで貼り付けてください。';
    }
  });
}
