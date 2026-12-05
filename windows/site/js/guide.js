// The step-by-step guide (get-started.html): a page of reading, plus the install line's Copy button.
import './doc.js';

const $ = id => document.getElementById(id);
$('copyCmd').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('installCmd').textContent);
    $('copyStatus').textContent = 'Copied. Now paste it into PowerShell.';
  } catch {
    const r = document.createRange();
    r.selectNodeContents($('installCmd'));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    $('copyStatus').textContent = 'Selected: press Ctrl+C to copy it.';
  }
});
