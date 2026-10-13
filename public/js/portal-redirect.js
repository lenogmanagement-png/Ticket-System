// External script keeps automatic Portal navigation compatible with a CSP that
// blocks inline scripts and event handlers. Health probes do not execute it.
const portalRedirect = document.getElementById('portal-redirect');
if (portalRedirect) window.location.replace(portalRedirect.href);
