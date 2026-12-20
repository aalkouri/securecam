// The admin's "Viewing account" bar. Every signed-in page loads this and calls
// accountBar.show(me) with the reply of /api/me; other accounts never see it.
window.accountBar = (() => {
  function fill(select, accounts, chosen, prompt) {
    select.replaceChildren();
    if (prompt) select.add(new Option('Choose an account…', ''));
    for (const account of accounts) {
      select.add(new Option(account.name + (account.role === 'admin' ? ' (admin)' : ''), account.id));
    }
    select.value = String(chosen);
  }

  // The choice is kept in the session, so it applies to every page.
  async function view(userId, goTo = null) {
    const res = await fetch('/api/accounts/view', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    if (res.status === 401) return location.replace('/login.html');
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not switch account');
    if (goTo) location.assign(goTo); else location.reload();
  }

  // `goTo`: where to go after switching, for a page about something that only
  // the previous account has. `prompt`: no account has been chosen yet.
  function show(me, { goTo = null, prompt = false } = {}) {
    if (!me.isAdmin) return;
    const bar = document.createElement('div');
    bar.className = 'account-switcher';
    bar.id = 'account-switcher';
    const label = document.createElement('label');
    label.htmlFor = 'account-select';
    label.textContent = 'Viewing account';
    const select = document.createElement('select');
    select.id = 'account-select';
    const chosen = prompt ? '' : me.viewingId;
    fill(select, me.accounts, chosen, prompt);
    select.addEventListener('change', async () => {
      if (!select.value) return;
      try {
        await view(select.value, goTo);
      } catch (err) {
        select.value = String(chosen);
        (window.showNotice || window.alert)(err.message);
      }
    });
    bar.append(label, select);
    document.getElementById('account-switcher')?.remove();
    document.querySelector('header .brand').after(bar);
  }

  return { show, fill, view };
})();
