// ==UserScript==
// @name         Neopets SDB - State Persistence and QoL
// @namespace    http://tampermonkey.net/
// @version      2026-07-04.1
// @description  Preserves SDB page, category, sort and per-page across refreshes and via browser back/forward
// @author       You
// @match        *://www.neopets.com/safetydeposit.phtml*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    // This userscript does two things:
    //   1) State persistence: injects the page/category/sort/per-page/search into
    //      the URL by intercepting the SDB's requests.
    //   2) Duplicate filters and pagination: clone pagination/filters above and below the item list

    // --- Config ---

    const SDB_ENDPOINT = '/np-templates/ajax/safetydeposit/get-items.php';
    const P_PAGE = 'sdb_page';
    const P_CAT  = 'sdb_cat';
    const P_SORT = 'sdb_sort';
    const P_PER  = 'sdb_per';
    const DEFAULT_PER = 30;

    // --- State persistence ---
    // The SDB is a Vue app with zero URL routing of its own, so the query string
    // is the only place we can stash "what you were looking at" that survives a
    // refresh or hitting back/forward.

    function readState() {
        const params = new URLSearchParams(location.search);
        return {
            page:     parseInt(params.get(P_PAGE)) || 1,
            category: params.get(P_CAT) || '',
            sort:     params.get(P_SORT) || '',
            per_page: parseInt(params.get(P_PER)) || DEFAULT_PER,
            search:   params.get('obj_name') || '',
        };
    }

    function writeState(state, mode) {
        const url = new URL(location.href);
        state.page > 1
            ? url.searchParams.set(P_PAGE, state.page)
            : url.searchParams.delete(P_PAGE);
        state.category
            ? url.searchParams.set(P_CAT, state.category)
            : url.searchParams.delete(P_CAT);
        state.sort
            ? url.searchParams.set(P_SORT, state.sort)
            : url.searchParams.delete(P_SORT);
        state.per_page !== DEFAULT_PER
            ? url.searchParams.set(P_PER, state.per_page)
            : url.searchParams.delete(P_PER);
        if (mode === 'push') {
            history.pushState(null, '', url);
        } else {
            history.replaceState(null, '', url);
        }
    }

    // Reads the URL-shaped state off an outgoing request body, whether it was the user
    // clicking around or the script injecting saved state below.
    function stateFromRequestBody(body) {
        return {
            page:     body.page     || 1,
            category: body.category || '',
            sort:     body.sort     || '',
            per_page: body.per_page || DEFAULT_PER,
        };
    }

    // --- Vue app introspection ---
    // The SDB doesn't expose any public API for this, so we just reach into
    // Vue's internals directly.

    // SdbApp is the app root's only child (<sdb-app></sdb-app> inside
    // #sdb-vue-app), so its instance always sits exactly one level below the
    // app root
    function getSdbInstance() {
        const sdbAppEl = document.getElementById('sdb-vue-app');
        if (!sdbAppEl) return null;

        const rootInstance =
            (sdbAppEl._vnode && sdbAppEl._vnode.component) ||
            (sdbAppEl.__vue_app__ && sdbAppEl.__vue_app__._instance) ||
            null;

        return (rootInstance && rootInstance.subTree && rootInstance.subTree.component) || null;
    }

    // Pokes Vue's reactive setupState directly. Only call this right before a
    // fetch we've already hijacked below - it's just cosmetic sync for the
    // dropdowns/page indicator while that request is in flight, not a way to
    // actually navigate on its own.
    function patchVueState(instance, state) {
        if (!instance) return;
        try {
            const setupState = instance.setupState;
            setupState.currentPage      = state.page;
            setupState.selectedCategory = state.category;
            setupState.sortBy           = state.sort;
            setupState.perPage          = state.per_page;
            setupState.searchQuery      = state.search;
        } catch (err) {
            console.warn('[SDB State Persistence and QoL] Vue state patch failed:', err);
        }
    }

    // --- Fetch interception ---
    // This is where the actual syncing happens: sneak saved state into the SDB's
    // very first data request (so a refresh/deep link lands you back where you
    // were), then mirror every later request's params back into the URL as you
    // paginate, filter or sort on-page.

    let isFirstFetch = true;
    let restoringFromHistory = false; // true while replaying a popstate below, so we replace the history entry instead of pushing a new one
    const originalFetch = window.fetch;

    function isSdbListRequest(url, opts) {
        return typeof url === 'string' && url.includes(SDB_ENDPOINT) && opts && opts.method === 'POST';
    }

    window.fetch = function (url, opts) {
        if (isSdbListRequest(url, opts)) {
            let body;
            try { body = JSON.parse(opts.body || '{}'); } catch (_) { body = {}; }

            if (isFirstFetch) {
                isFirstFetch = false;
                const saved = readState();
                const hasNonDefault =
                    saved.page > 1 || saved.category || saved.sort ||
                    saved.per_page !== DEFAULT_PER || saved.search;

                if (hasNonDefault) {
                    body.page     = saved.page;
                    body.category = saved.category;
                    body.sort     = saved.sort;
                    body.per_page = saved.per_page;
                    body.search   = saved.search;
                    opts = Object.assign({}, opts, { body: JSON.stringify(body) });

                    patchVueState(getSdbInstance(), saved);
                }

                writeState(stateFromRequestBody(body), 'replace');

            } else {
                writeState(stateFromRequestBody(body), restoringFromHistory ? 'replace' : 'push');
                restoringFromHistory = false;
            }
        }

        return originalFetch.call(this, url, opts);
    };

    // --- Browser back/forward ---
    // Popstate only hands us the URL back - we still have to shove that state
    // into Vue ourselves. Category/sort/per-page are reactive fields the app
    // already watches, so just assigning them is enough to trigger a re-fetch.
    // The page is the odd one out: it needs the exposed onPageChange handler to
    // actually turn the page, which loops back through the fetch override above

    window.addEventListener('popstate', function () {
        const instance = getSdbInstance();
        if (!instance || !instance.proxy) return;

        restoringFromHistory = true;
        const saved = readState();

        const setupState = instance.setupState;
        setupState.selectedCategory = saved.category;
        setupState.sortBy           = saved.sort;
        setupState.perPage          = saved.per_page;
        setupState.searchQuery      = saved.search;

        if (typeof instance.proxy.onPageChange === 'function') {
            instance.proxy.onPageChange(saved.page);
        }
    });

    // --- Bottom controls ---
    // The SDB only shows pagination/filters above the item list.
    // This clones both below it for convenience

    let reinjecting = false; // stops the observer below from chasing its own tail on our own DOM inserts
    let reinjectTimer = null;

    // Debounces the observer's rapid-fire callbacks (Vue can touch the DOM
    // several times per change), then keeps postponing itself in 300ms steps
    // while the user's focus is inside a clone, so we never yank an input out
    // from under them mid-type.
    function scheduleReinject() {
        clearTimeout(reinjectTimer);
        reinjectTimer = setTimeout(function tryReinject() {
            const active = document.activeElement;
            const isDropdown = active &&
                (active.tagName === 'SELECT' || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
            const inClone = isDropdown && (
                document.getElementById('sdb-top-pagination')?.contains(active) ||
                document.getElementById('sdb-bottom-filters')?.contains(active)
            );
            if (inClone) {
                reinjectTimer = setTimeout(tryReinject, 300);
                return;
            }
            injectBottomControls();
        }, 250);
    }

    // Clicking a button in the clone clicks the matching real one instead of
    // reimplementing prev/next/page-number behavior.
    function wirePaginationButtons(clone, original) {
        clone.addEventListener('click', function (event) {
            const btn = event.target.closest('.sdb-pagination-btn');
            if (!btn || btn.disabled) return;
            event.preventDefault();
            let originalButton;
            if (btn.classList.contains('sdb-pagination-prev')) {
                originalButton = original.querySelector('.sdb-pagination-prev');
            } else if (btn.classList.contains('sdb-pagination-next')) {
                originalButton = original.querySelector('.sdb-pagination-next');
            } else {
                const text = btn.textContent.trim();
                originalButton = [...original.querySelectorAll(
                    '.sdb-pagination-btn:not(.sdb-pagination-prev):not(.sdb-pagination-next)'
                )].find(b => b.textContent.trim() === text);
            }
            if (originalButton && !originalButton.disabled) originalButton.click();
        });
    }

    // The jump-to-page input has no equivalent in the real pagination bar to
    // click, so it drives the Vue instance directly instead.
    function wirePageJumpInput(clone) {
        const cloneJumpInput = clone.querySelector('.np-stepper-input');
        if (!cloneJumpInput) return;

        function forwardJump() {
            const page = parseInt(cloneJumpInput.value, 10);
            if (!page || page < 1) return;
            const sdbInstance = getSdbInstance();
            if (!sdbInstance) return;
            sdbInstance.setupState.pageJumpInput = page;
            if (typeof sdbInstance.proxy.onPageJump === 'function') sdbInstance.proxy.onPageJump();
        }
        cloneJumpInput.addEventListener('change', forwardJump);
        cloneJumpInput.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') forwardJump();
        });
    }

    // Clones the pagination bar above the items and wires its buttons/jump input
    // to the real ones, so paging works without us reimplementing it.
    function injectPaginationClone(paginationEl, itemsEl) {
        const paginationClone = paginationEl.cloneNode(true);
        paginationClone.id = 'sdb-top-pagination';
        paginationClone.style.marginBottom = '1rem';

        wirePaginationButtons(paginationClone, paginationEl);
        wirePageJumpInput(paginationClone);

        itemsEl.before(paginationClone);
    }

    // Mirrors each select's value onto its real counterpart and forwards
    // changes, so filtering works without duplicating the real dropdown logic.
    function wireFilterSelects(clone, original) {
        const cloneSelects = clone.querySelectorAll('.sdb-select');
        const originalSelects = original.querySelectorAll('.sdb-select');
        cloneSelects.forEach((cloneSelect, index) => {
            const originalSelect = originalSelects[index];
            if (!originalSelect) return;
            cloneSelect.value = originalSelect.value;
            cloneSelect.addEventListener('change', function () {
                originalSelect.value = this.value;
                originalSelect.dispatchEvent(new Event('change', { bubbles: true }));
            });
        });
    }

    // Mirrors the search box + button onto the real ones, triggering the real
    // search instead of reimplementing it.
    function wireSearchInput(clone, original) {
        const cloneInput = clone.querySelector('.sdb-search-input');
        const originalInput = original.querySelector('.sdb-search-input');
        const cloneBtn = clone.querySelector('.sdb-search-btn');
        const originalBtn = original.querySelector('.sdb-search-btn');

        if (cloneInput && originalInput) {
            cloneInput.value = originalInput.value;
            cloneInput.addEventListener('keydown', function (event) {
                if (event.key !== 'Enter') return;
                originalInput.value = this.value;
                originalInput.dispatchEvent(new Event('input', { bubbles: true }));
                originalBtn?.click();
            });
        }
        if (cloneBtn && originalBtn) {
            cloneBtn.addEventListener('click', function (event) {
                event.preventDefault();
                if (cloneInput && originalInput) {
                    originalInput.value = cloneInput.value;
                    originalInput.dispatchEvent(new Event('input', { bubbles: true }));
                }
                originalBtn.click();
            });
        }
    }

    // Clones the filter bar below the pagination and mirrors changes onto the
    // real inputs, firing real change/input events so Vue's own handlers pick them up.
    function injectFiltersClone(filtersEl, paginationEl) {
        const filtersClone = filtersEl.cloneNode(true);
        filtersClone.id = 'sdb-bottom-filters';
        filtersClone.style.marginTop = '1rem';

        wireFilterSelects(filtersClone, filtersEl);
        wireSearchInput(filtersClone, filtersEl);

        paginationEl.after(filtersClone);
    }

    function injectBottomControls() {
        reinjecting = true;
        document.getElementById('sdb-top-pagination')?.remove();
        document.getElementById('sdb-bottom-filters')?.remove();

        const filtersEl    = document.querySelector('.sdb-filters');
        const paginationEl = document.querySelector('.sdb-pagination.text-cafeteria');
        const itemsEl      = document.querySelector('.sdb-table, .sdb-grid');
        if (!filtersEl || !paginationEl || !itemsEl) {
            requestAnimationFrame(() => { reinjecting = false; });
            return;
        }

        injectPaginationClone(paginationEl, itemsEl); // above items
        injectFiltersClone(filtersEl, paginationEl);   // below items, after the real pagination

        requestAnimationFrame(() => { reinjecting = false; });
    }

    function startBottomControlsObserver() {
        if (!document.body) {
            document.addEventListener('DOMContentLoaded', startBottomControlsObserver);
            return;
        }
        const observer = new MutationObserver(function () {
            if (reinjecting) return;
            scheduleReinject();
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    startBottomControlsObserver();

})();
