const $ = (id) => document.getElementById(id);
const kind = /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : /Android/.test(navigator.userAgent) ? 'Android phone' : 'Other device';
async function go() {
  $('go').disabled = true;
  $('fault').textContent = '';
  try {
    const res = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: $('code').value, name: kind }) });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    location.replace('/');
  } catch (e) { $('fault').textContent = e.message || 'That did not work. Try again.'; $('go').disabled = false; $('code').select(); }
}
// Some browsers hold the login back on the first load. Ask once more from here
// before asking for a code. Only once, so this can never go round in circles.
try {
  if (!sessionStorage.getItem('asked')) {
    sessionStorage.setItem('asked', '1');
    fetch('/app.js').then((r) => { if (r.ok) location.replace('/'); }).catch(() => {});
  }
} catch { /* private window */ }
$('go').onclick = go;
$('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
$('code').focus();
