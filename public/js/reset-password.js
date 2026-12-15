(function () {
  'use strict';

  document.addEventListener('DOMContentLoaded', () => {
    const hash = String(window.location.hash || '').replace(/^#/, '');
    const hiddenSupa = document.getElementById('hiddenSupabaseAccessToken');
    const hiddenToken = document.getElementById('hiddenResetToken');
    if (hash && hiddenSupa) {
      const hashParams = new URLSearchParams(hash);
      const accessToken = hashParams.get('access_token');
      const linkType = hashParams.get('type');
      if (accessToken && (!linkType || linkType === 'recovery')) {
        hiddenSupa.value = accessToken;
      }
    }

    const form = document.getElementById('completeResetPasswordForm');
    if (form && hiddenToken && hiddenSupa && !hiddenToken.value && !hiddenSupa.value) {
      const errBox = document.getElementById('resetPasswordErrorAlert');
      if (!errBox) {
        const alertDiv = document.createElement('div');
        alertDiv.className = 'portal-alert portal-alert-danger';
        alertDiv.setAttribute('role', 'alert');
        alertDiv.innerHTML = '<div class="alert-body">This reset link appears incomplete or expired. Please request a fresh password reset link or ask the Registrar for a 1-time code.</div>';
        form.parentElement.insertBefore(alertDiv, form);
      }
    }
  });
})();
