/* Public configuration only. This file must never contain private keys. */
window.KODAMESH_CONFIG = {
  API_BASE_URL: "https://YOUR-BACKEND.onrender.com",
  TURNSTILE_SITE_KEY: "YOUR_CLOUDFLARE_TURNSTILE_SITE_KEY"
};
const turnstileWidget = document.querySelector('.cf-turnstile');
if (turnstileWidget && window.KODAMESH_CONFIG.TURNSTILE_SITE_KEY) {
  turnstileWidget.dataset.sitekey = window.KODAMESH_CONFIG.TURNSTILE_SITE_KEY;
}
