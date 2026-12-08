const form = document.querySelector('#sign-in');
const message = document.querySelector('#sign-in-message');
const submit = form.querySelector('button');

form.addEventListener('submit', async event => {
  event.preventDefault();
  submit.disabled = true;
  message.textContent = '';
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      location.replace('/');
      return;
    }
    if (response.status === 429) {
      message.textContent = '登录尝试过于频繁，请稍后重试。';
    } else {
      const result = await response.json();
      message.textContent = result.error || '登录失败，请稍后重试。';
    }
  } catch {
    message.textContent = '暂时无法登录，请稍后重试。';
  }
  submit.disabled = false;
});
