/* ==========================================================================
   CRIS LGU MODULE — LOGIN UI CONTROLLER (lgu-login-ui.js)
   ========================================================================== */

import { authenticateLguPersonnel } from '../db/lgu-login-db.js';

const loginForm = document.getElementById('loginForm');
const loginBtn = document.getElementById('loginBtn');

function setButtonLoading(isLoading) {
    if (!loginBtn) return;
    loginBtn.disabled = isLoading;
    loginBtn.textContent = isLoading ? 'Authenticating...' : 'Login';
}

if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const email = document.getElementById('email')?.value.trim() || '';
        const password = document.getElementById('password')?.value || '';

        if (!email || !password) {
            alert('Please enter both your official email address and password.');
            return;
        }

        try {
            setButtonLoading(true);

            const result = await authenticateLguPersonnel({
                email,
                password
            });

            window.location.href = result.redirectUrl;

        } catch (error) {
            console.error('LGU Login failure:', error);
            alert('Login Failed: ' + error.message);
        } finally {
            setButtonLoading(false);
        }
    });
}