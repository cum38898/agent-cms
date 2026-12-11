const button = document.getElementById('copy-request');
const manual = document.getElementById('manual-request');
const request = document.getElementById('request-text');
const status = document.getElementById('copy-status');

if (navigator.clipboard?.writeText) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(request.value);
      status.textContent = '依頼文をコピーしました。';
    } catch {
      manual.open = true;
      request.focus();
      request.select();
      status.textContent = '選択した依頼文をコピーしてください。';
    }
  });
}
