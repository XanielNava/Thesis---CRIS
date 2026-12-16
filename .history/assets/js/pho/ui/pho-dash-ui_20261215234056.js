/* ==========================================================================
   CRIS PHO MODULE — DASHBOARD SCROLL EFFECTS (pho-dash-scroll.js)
   1. Reveals cards and panels as they scroll into view.
   2. Adds a compact state to the sticky header after scrolling.
   Respects the user's "reduce motion" setting.
   This file is independent of pho-dash-ui.js and only touches the layout.
   ========================================================================== */

(function () {
    'use strict';

    const scroller = document.querySelector('.main-content');
    if (!scroller) return;

    const header = scroller.querySelector('.header');
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Enables the hidden starting state in CSS (only when this script runs)
    document.documentElement.classList.add('js-scroll-fx');

    /* ------------------------------------------------------------------
       1. SCROLL REVEAL
       ------------------------------------------------------------------ */
    const revealTargets = scroller.querySelectorAll('[data-reveal]');

    const reveal = (el) => {
        const delay = Number(el.dataset.revealDelay || 0);
        window.setTimeout(() => el.classList.add('is-visible'), delay);
    };

    if (reduceMotion || !('IntersectionObserver' in window)) {
        revealTargets.forEach((el) => el.classList.add('is-visible'));
    } else {
        const observer = new IntersectionObserver(
            (entries) => {
                entries.forEach((entry) => {
                    if (!entry.isIntersecting) return;
                    reveal(entry.target);
                    observer.unobserve(entry.target);
                });
            },
            {
                root: scroller,
                threshold: 0.12,
                rootMargin: '0px 0px -40px 0px'
            }
        );

        revealTargets.forEach((el) => observer.observe(el));
    }

    /* ------------------------------------------------------------------
       2. STICKY HEADER STATE
       ------------------------------------------------------------------ */
    const updateHeaderState = () => {
        if (!header) return;
        header.classList.toggle('is-scrolled', scroller.scrollTop > 12);
    };

    scroller.addEventListener('scroll', updateHeaderState, { passive: true });
    updateHeaderState();
})();