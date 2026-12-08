const $ = id => document.getElementById(id);
const form = $('account-form');
const usernameInput = form.elements.username;
const secretInput = form.elements.secret;
const enabledInput = form.elements.enabled;
let accounts = [];
let permissions;
let editing = null;

function notice(text, error = false) {
  $('account-message').textContent = text;
  $('account-message').classList.toggle('error', error);
}

async function request(path = '/api/accounts', method = 'GET', value) {
  const response = await fetch(path, {
    method,
    headers: value ? { 'Content-Type': 'application/json' } : {},
    body: value ? JSON.stringify(value) : undefined,
    signal: AbortSignal.timeout(8000)
  });
  if (response.status === 401) location.replace('/login/');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '账号操作失败。');
  return result;
}

function edit(account = null) {
  editing = account?.username ?? null;
  $('editor-heading').textContent = account ? `编辑 ${account.username}` : '新建账号';
  usernameInput.value = editing ?? '';
  usernameInput.readOnly = Boolean(account);
  secretInput.value = '';
  secretInput.required = !account;
  $('secret-hint').textContent = account ? '留空时保留原密码' : '8 至 128 个字符';
  enabledInput.checked = account?.enabled ?? true;
  $('enabled-field').hidden = !account;
  $('delete-account').hidden = !account;
  for (const input of form.querySelectorAll('[name="permissions"]')) {
    input.checked = account?.permissions.includes(input.value) ?? false;
  }
}

function renderAccounts() {
  const rows = accounts.map(account => {
    const row = $('account-row').content.firstElementChild.cloneNode(true);
    row.querySelector('.account-name').textContent = account.username;
    row.querySelector('.account-detail').textContent = account.admin ? '内置管理员' : account.enabled ? '已启用' : '已停用';
    row.querySelector('.account-grants').textContent = account.admin ? '全部服务' :
      account.permissions.map(permission => permissions[permission]).join('、') || '暂无服务权限';
    const button = row.querySelector('button');
    button.hidden = account.admin;
    button.setAttribute('aria-label', `编辑 ${account.username}`);
    button.addEventListener('click', () => {
      edit(account);
      notice('');
      secretInput.focus();
    });
    return row;
  });
  $('account-list').replaceChildren(...rows);
}

function setBusy(busy) {
  $('account-fields').disabled = busy;
  $('new-account').disabled = busy;
  for (const button of $('account-list').querySelectorAll('button')) button.disabled = busy;
}

async function save(action) {
  setBusy(true);
  notice('');
  try {
    const text = await action();
    renderAccounts();
    notice(text);
  } catch (error) {
    notice(error.message || '账号操作失败。', true);
  } finally {
    setBusy(false);
  }
}

$('new-account').addEventListener('click', () => {
  edit();
  notice('');
  usernameInput.focus();
});

form.addEventListener('submit', event => {
  event.preventDefault();
  const fields = new FormData(form);
  const value = { permissions: fields.getAll('permissions') };
  if (secretInput.value) value.secret = secretInput.value;
  if (editing) value.enabled = enabledInput.checked;
  else value.username = usernameInput.value;
  const target = editing ? `/api/accounts/${encodeURIComponent(editing)}` : '/api/accounts';
  save(async () => {
    const { account } = await request(target, editing ? 'PUT' : 'POST', value);
    accounts = [...accounts.filter(entry => entry.username !== account.username), account];
    edit(account);
    return '账号已保存。';
  });
});

$('delete-account').addEventListener('click', () => {
  const name = editing;
  if (!name || !confirm(`删除账号「${name}」并结束其登录会话？`)) return;
  save(async () => {
    await request(`/api/accounts/${encodeURIComponent(name)}`, 'DELETE');
    accounts = accounts.filter(account => account.username !== name);
    edit();
    return '账号已删除。';
  });
});

async function load() {
  try {
    ({ accounts, permissions } = await request());
    for (const [permission, title] of Object.entries(permissions)) {
      const label = document.createElement('label');
      label.className = 'check-field';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.name = 'permissions';
      input.value = permission;
      label.append(input, title);
      $('permission-options').append(label);
    }
    renderAccounts();
    setBusy(false);
    notice('');
  } catch {
    notice('无法读取账号，请刷新页面重试。', true);
  }
}

load();
