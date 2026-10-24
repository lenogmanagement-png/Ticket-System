const error = new URLSearchParams(location.search).get('sso_error');
if (window.parent !== window) {
  window.parent.postMessage({ type: 'ticketing-session-renewed', ok: !error, error }, location.origin);
} else if (error) document.getElementById('result').textContent = 'Sign-in could not be completed. Close this window and try Continue sign-in again on your LENOG Management System page.';
else {
  window.opener?.postMessage({ type: 'ticketing-session-resumed' }, location.origin);
  if ('BroadcastChannel' in window) {
    const channel = new BroadcastChannel('ticketing'); channel.postMessage('session-resumed'); channel.close();
  }
  window.close();
}
