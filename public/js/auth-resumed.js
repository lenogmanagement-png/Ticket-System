const error = new URLSearchParams(location.search).get('sso_error');
if (error) document.getElementById('result').textContent = 'Sign-in could not be completed. Close this window and try Continue sign-in again on your LENOG Management System page.';
else window.close();
