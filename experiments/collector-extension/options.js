const form = document.getElementById('pair-form');
const code = document.getElementById('code');
const status = document.getElementById('status');
const submit = form.querySelector('button[type="submit"]');
let pending = false;
await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
const existing = await chrome.storage.local.get('pairing');
if (existing.pairing?.extensionId === chrome.runtime.id) { status.textContent = 'จับคู่กับ Host ในเครื่องนี้แล้ว'; status.dataset.state = 'success'; }

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (pending) return;
  pending = true; submit.disabled = true; form.setAttribute('aria-busy', 'true');
  status.textContent = 'กำลังจับคู่…';
  status.dataset.state = 'loading';
  try {
    if (!/^[0-9]{8}$/.test(code.value)) throw new Error('กรอกรหัส 8 หลัก');
    const response = await fetch('http://127.0.0.1:17643/v1/pair', {
      method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code.value, extensionId: chrome.runtime.id }),
    });
    if (!response.ok) throw new Error('รหัสไม่ถูกต้อง หมดอายุ หรือ Host ไม่พร้อม');
    const pairing = await response.json();
    if (pairing.version !== 1 || pairing.extensionId !== chrome.runtime.id || !/^[a-f0-9]{64}$/i.test(pairing.secretHex)) {
      throw new Error('คำตอบการจับคู่ไม่ถูกต้อง');
    }
    await chrome.storage.local.set({ pairing: { extensionId: pairing.extensionId, secretHex: pairing.secretHex } });
    code.value = '';
    status.textContent = 'จับคู่สำเร็จ โปรดเปิด Chrome profile นี้ไว้เมื่อถึงเวลาสแกน';
    status.dataset.state = 'success';
    chrome.runtime.sendMessage({ type: 'paired' }).catch(() => {});
  } catch (error) { status.textContent = error instanceof Error ? error.message : 'จับคู่ไม่สำเร็จ'; status.dataset.state = 'error'; }
  finally { pending = false; submit.disabled = false; form.removeAttribute('aria-busy'); }
});
