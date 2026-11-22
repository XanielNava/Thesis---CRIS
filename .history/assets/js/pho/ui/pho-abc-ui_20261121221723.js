/* ==========================================================================
   CRIS PHO MODULE — ANIMAL BITE CASES UI CONTROLLER (pho-abc-ui.js)

   Page 1: Summary Report, laid out after the Rabies and Bite Victim Report Form
   Page 2: Detailed facility table (unchanged columns and roll-up)
   Filters: search, year, quarter (Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec), month.
   Also: pagination, Excel export (summary and detailed sheets), print, logout.

   Data loading and classification live in pho-abc-db.js and are not changed here.
   ========================================================================== */

import {
    loadFacilitiesRegistry,
    fetchLegacyProvincialRows,
    subscribeToLiveProvincialCases,
    signOutPhoSession
} from '../db/pho-abc-db.js';

const ROWS_PER_PAGE = 40;

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const QUARTER_ORDINALS = ['1st', '2nd', '3rd', '4th'];

// Every counted field produced by the database
const METRIC_KEYS = [
    'maleCases', 'femaleCases', 'ageLt15', 'ageGt15',
    'bitingDog', 'bitingCat', 'bitingOthers',
    'humanCat1', 'humanCat2', 'humanCatNew', 'humanCatBooster',
    'hr', 'petTcv', 'petHrig', 'petErig', 'total',
    'remarksCompII', 'remarksCompIII',
    'remarksIncompleteII', 'remarksIncompleteIII',
    'remarksNoneII', 'remarksNoneIII',
    'rep', 'prep'
];

// Columns of the detailed table, in order (after the facility name)
const TABLE_COLUMNS = [
    'maleCases', 'femaleCases', 'ageLt15', 'ageGt15',
    'bitingDog', 'bitingCat', 'bitingOthers',
    'humanCat1', 'humanCat2', 'humanCatNew', 'humanCatBooster',
    'hr', 'petTcv', 'petHrig', 'petErig', 'total',
    'remarksCompII', 'remarksCompIII',
    'remarksIncompleteII', 'remarksIncompleteIII',
    'remarksNoneII', 'remarksNoneIII',
    'rep'
];

const HR_KEY = 'hr';

let currentPage = 1;
let facilitiesMap = new Map();
let legacyCases = [];
let liveCases = [];
let aggregatedFacilityRows = [];
let availableYears = new Set();
let unsubscribeLive = null;

/* ==========================================================================
   1. HELPERS
   ========================================================================== */

const $ = (id) => document.getElementById(id);

const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));

const num = (value) => Number(value) || 0;

const fmt = (value) => num(value).toLocaleString();

const todayStamp = () => new Date().toISOString().split('T')[0];

const emptyMetrics = () => Object.fromEntries(METRIC_KEYS.map((k) => [k, 0]));

// Sums every metric across the given facility rows
function computeTotals(rows) {
    const totals = emptyMetrics();
    rows.forEach((row) => {
        METRIC_KEYS.forEach((k) => {
            totals[k] += num(row[k]);
        });
    });
    totals.catIII = totals.humanCatNew + totals.humanCatBooster;
    return totals;
}

function formatCell(value, isAlert = false) {
    const n = num(value);
    if (n === 0) return `<span class="val-zero">0</span>`;
    if (isAlert) return `<span class="val-alert">${n.toLocaleString()}</span>`;
    return `<span class="val-nonzero">${n.toLocaleString()}</span>`;
}

/* ==========================================================================
   2. PERIOD (YEAR / QUARTER / MONTH)
   ========================================================================== */

function getPeriodFilter() {
    return {
        year: $('yearSelectFilter')?.value || 'All',
        quarter: $('quarterSelectFilter')?.value || 'All',
        month: $('monthSelectFilter')?.value || 'All'
    };
}

// Month selection overrides quarter selection
function matchesPeriod(record, period) {
    if (period.year !== 'All' && String(record.year) !== period.year) return false;

    if (period.month !== 'All') {
        return record.month != null && String(record.month) === period.month;
    }

    if (period.quarter !== 'All') {
        if (record.month == null) return false;
        const quarterOfRecord = Math.floor(Number(record.month) / 3) + 1;
        return quarterOfRecord === Number(period.quarter);
    }

    return true;
}

// Text for "Period Covered", e.g. "3rd Qtr. 2025" or "January 2025"
function getPeriodLabel() {
    const period = getPeriodFilter();
    const yearText = period.year === 'All' ? '(All Years)' : period.year;

    if (period.month !== 'All') {
        return `${MONTH_NAMES[Number(period.month)]} ${yearText}`;
    }
    if (period.quarter !== 'All') {
        return `${QUARTER_ORDINALS[Number(period.quarter) - 1]} Qtr. ${yearText}`;
    }
    return period.year === 'All' ? 'All Years' : period.year;
}

/* ==========================================================================
   3. DATA LOADING
   ========================================================================== */

async function initProvincialLedger() {
    const tbody = $('casesTableBody');
    if (tbody) {
        tbody.innerHTML = `
            <tr>
                <td colspan="24">
                    <div style="padding: 35px; text-align: center; color: #7E8B9B;">
                        <i class="fa-solid fa-circle-notch fa-spin fa-2x" style="color: #EA6113; margin-bottom: 12px;"></i>
                        <p style="font-weight: 700; color: #412110; margin-bottom: 4px;">Loading Provincial Case Ledger...</p>
                        <span style="font-size: 12px;">Synchronizing live ABTC bite case records</span>
                    </div>
                </td>
            </tr>
        `;
    }

    facilitiesMap = await loadFacilitiesRegistry();
    legacyCases = await fetchLegacyProvincialRows(facilitiesMap);

    if (unsubscribeLive) unsubscribeLive();
    unsubscribeLive = subscribeToLiveProvincialCases(
        facilitiesMap,
        (liveRows) => {
            liveCases = liveRows;
            rebuildYearsAndFilters();
        },
        () => {
            liveCases = [];
            rebuildYearsAndFilters();
        }
    );
}

function rebuildYearsAndFilters() {
    const yearSelect = $('yearSelectFilter');
    const previousYear = yearSelect ? yearSelect.value : 'All';

    availableYears.clear();
    [...legacyCases, ...liveCases].forEach((row) => {
        if (row.year) availableYears.add(Number(row.year));
    });

    if (yearSelect) {
        const sortedYears = Array.from(availableYears).sort((a, b) => b - a);
        yearSelect.innerHTML = '<option value="All">All Surveillance Years</option>';
        sortedYears.forEach((year) => {
            const option = document.createElement('option');
            option.value = String(year);
            option.textContent = String(year);
            yearSelect.appendChild(option);
        });

        if (previousYear !== 'All' && sortedYears.includes(Number(previousYear))) {
            yearSelect.value = previousYear;
        }
    }

    applyFilters();
}

/* ==========================================================================
   4. FILTERING AND PER-FACILITY ROLL-UP
   ========================================================================== */

function applyFilters() {
    const searchQuery = ($('caseSearch')?.value || '').toLowerCase().trim();
    const period = getPeriodFilter();

    const matching = [...legacyCases, ...liveCases].filter((record) => {
        if (!matchesPeriod(record, period)) return false;

        if (searchQuery) {
            const name = String(record.abtc || '').toLowerCase();
            const yr = String(record.year || '');
            if (!name.includes(searchQuery) && !yr.includes(searchQuery)) return false;
        }
        return true;
    });

    // Roll up monthly slices into one row per ABTC / Health Facility
    const byFacility = new Map();
    matching.forEach((slice) => {
        const key = String(slice.abtc || slice.facilityId || 'Unassigned').trim();

        if (!byFacility.has(key)) {
            byFacility.set(key, { abtc: key, ...emptyMetrics() });
        }

        const target = byFacility.get(key);
        METRIC_KEYS.forEach((k) => {
            target[k] += num(slice[k]);
        });
    });

    aggregatedFacilityRows = Array.from(byFacility.values())
        .sort((a, b) => a.abtc.localeCompare(b.abtc));

    currentPage = 1;
    renderAll();
}

function renderAll() {
    renderSummary();
    renderTable();
}

/* ==========================================================================
   5. SUMMARY REPORT (PAGE 1)
   Values are read from the rolled-up rows and written into the [data-sum] slots.
   ========================================================================== */

function renderSummary() {
    const totals = computeTotals(aggregatedFacilityRows);

    const setValue = (key, value) => {
        document.querySelectorAll(`[data-sum="${key}"]`).forEach((el) => {
            el.textContent = fmt(value);
        });
    };

    setValue('total', totals.total);
    setValue('male', totals.maleCases);
    setValue('female', totals.femaleCases);
    setValue('ageLt15', totals.ageLt15);
    setValue('ageGt15', totals.ageGt15);
    setValue('dog', totals.bitingDog);
    setValue('cat', totals.bitingCat);
    setValue('others', totals.bitingOthers);
    setValue('cat1', totals.humanCat1);
    setValue('cat2', totals.humanCat2);
    setValue('catNew', totals.humanCatNew);
    setValue('catBooster', totals.humanCatBooster);
    setValue('catIII', totals.catIII);
    setValue('hrig', totals.petHrig);
    setValue('erig', totals.petErig);
    setValue('tcv', totals.petTcv);
    setValue('hr', totals.hr);
    setValue('prep', totals.prep);

    const facilityCount = aggregatedFacilityRows.length;

    if ($('summaryPeriod')) $('summaryPeriod').textContent = getPeriodLabel();
    if ($('summaryFacilityCount')) {
        $('summaryFacilityCount').textContent =
            `Based on ${facilityCount} reporting ABTC / health facilit${facilityCount === 1 ? 'y' : 'ies'}`;
    }
    if ($('summaryEmpty')) $('summaryEmpty').hidden = facilityCount > 0;
}

/* ==========================================================================
   6. DETAILED TABLE (PAGE 2)
   ========================================================================== */

function renderTable() {
    const tbody = $('casesTableBody');
    const countInfo = $('recordCountInfo');
    if (!tbody) return;

    const totalRecords = aggregatedFacilityRows.length;
    const totalPages = Math.ceil(totalRecords / ROWS_PER_PAGE);

    if (countInfo) {
        countInfo.textContent = `Showing ${totalRecords} reporting ABTC facilities for ${getPeriodLabel()}`;
    }

    if (totalRecords === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="24" style="text-align:center; padding: 35px; color: #64748b;">
                    <i class="fa-solid fa-folder-open" style="font-size:26px; opacity:0.4; margin-bottom: 8px;"></i>
                    <p style="font-weight: 700; color: #412110;">No matching bite records found</p>
                    <span style="font-size: 12px;">Try adjusting your search query, year, quarter, or month filter</span>
                </td>
            </tr>
        `;
        createPagination(0);
        return;
    }

    if (currentPage > totalPages) {
        currentPage = Math.max(1, totalPages);
    }

    const start = (currentPage - 1) * ROWS_PER_PAGE;
    const records = aggregatedFacilityRows.slice(start, start + ROWS_PER_PAGE);

    const rows = records.map((row) => `
        <tr>
            <td class="sticky-col"><strong>${esc(row.abtc || 'N/A')}</strong></td>
            ${TABLE_COLUMNS.map((k) => {
                if (k === 'total') return `<td><strong>${formatCell(row[k])}</strong></td>`;
                return `<td>${formatCell(row[k], k === HR_KEY)}</td>`;
            }).join('')}
        </tr>`);

    const totals = computeTotals(aggregatedFacilityRows);
    rows.push(`
        <tr class="total-row">
            <td class="sticky-col">PROVINCIAL TOTAL</td>
            ${TABLE_COLUMNS.map((k) => {
                const alert = k === HR_KEY && totals.hr > 0 ? 'text-danger' : '';
                return `<td class="${alert}">${fmt(totals[k])}</td>`;
            }).join('')}
        </tr>`);

    tbody.innerHTML = rows.join('\n');
    createPagination(totalPages);
}

function createPagination(totalPages) {
    const pagination = $('pagination');
    if (!pagination) return;

    pagination.innerHTML = '';
    if (totalPages <= 1) return;

    const prev = document.createElement('button');
    prev.innerHTML = '<i class="fa-solid fa-angle-left"></i> Prev';
    prev.disabled = currentPage === 1;
    prev.onclick = () => {
        currentPage--;
        renderTable();
    };
    pagination.appendChild(prev);

    for (let i = 1; i <= totalPages; i++) {
        const btn = document.createElement('button');
        btn.textContent = i;
        if (i === currentPage) btn.classList.add('active');
        btn.onclick = () => {
            currentPage = i;
            renderTable();
        };
        pagination.appendChild(btn);
    }

    const next = document.createElement('button');
    next.innerHTML = 'Next <i class="fa-solid fa-angle-right"></i>';
    next.disabled = currentPage === totalPages;
    next.onclick = () => {
        currentPage++;
        renderTable();
    };
    pagination.appendChild(next);
}

/* ==========================================================================
   7. VIEW SWITCH
   ========================================================================== */

function setView(view) {
    document.querySelectorAll('[data-view]').forEach((btn) => {
        const active = btn.dataset.view === view;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
    });

    $('summaryView')?.classList.toggle('is-active', view === 'summary');
    $('tableView')?.classList.toggle('is-active', view === 'table');
}

/* ==========================================================================
   8. EXCEL EXPORT
   Sheet 1 mirrors the summary report; sheet 2 is the detailed table.
   ========================================================================== */

function exportExcel() {
    if (typeof XLSX === 'undefined') {
        alert('SheetJS library is loading. Please try again.');
        return;
    }

    if (aggregatedFacilityRows.length === 0) {
        alert('No data available to export.');
        return;
    }

    const periodLabel = getPeriodLabel();
    const t = computeTotals(aggregatedFacilityRows);

    const summaryRows = [
        ['Rabies and Bite Victim Report Form'],
        ['Period Covered', periodLabel],
        [],
        ['I. Total Number of Animal Bite Victims Seen', t.total],
        [],
        ['A. According to Sex'],
        ['Males', t.maleCases],
        ['Females', t.femaleCases],
        [],
        ['B. According to Age'],
        ['Less than 15 years old', t.ageLt15],
        ['More than 15 years old', t.ageGt15],
        [],
        ['C. Biting Animal'],
        ['Dog', t.bitingDog],
        ['Cat', t.bitingCat],
        ['Others', t.bitingOthers],
        [],
        ['D. Category of Exposure'],
        ['Category I', t.humanCat1],
        ['Category II', t.humanCat2],
        ['Category III (New)', t.humanCatNew],
        ['Category III (Booster)', t.humanCatBooster],
        ['Category III (Total)', t.catIII],
        [],
        ['E. Post-Exposure Treatment'],
        ['HRIG', t.petHrig],
        ['ERIG', t.petErig],
        ['TCV', t.petTcv],
        [],
        ['II. Total number of Rabies cases seen', t.hr],
        ['III. Total number of Pre-Exposure Prophylaxis (PrEP) Given', t.prep],
        [],
        ['Based on', `${aggregatedFacilityRows.length} reporting ABTC / health facilities`]
    ];

    const detailRows = aggregatedFacilityRows.map((item) => ({
        'ABTC / Health Facility': item.abtc,
        'Surveillance Period': periodLabel,
        Male: item.maleCases,
        Female: item.femaleCases,
        'Age <15': item.ageLt15,
        'Age >=15': item.ageGt15,
        'Dog Bites': item.bitingDog,
        'Cat Bites': item.bitingCat,
        'Other Bites': item.bitingOthers,
        'Category I': item.humanCat1,
        'Category II': item.humanCat2,
        'New Patients': item.humanCatNew,
        Booster: item.humanCatBooster,
        'Human Rabies (HR)': item.hr,
        'TCV Administered': item.petTcv,
        'RIG (HRIG)': item.petHrig,
        'RIG (ERIG)': item.petErig,
        'Total Cases': item.total,
        'Completed Cat II': item.remarksCompII,
        'Completed Cat III': item.remarksCompIII,
        'Incomplete Cat II': item.remarksIncompleteII,
        'Incomplete Cat III': item.remarksIncompleteIII,
        'No Tx Cat II': item.remarksNoneII,
        'No Tx Cat III': item.remarksNoneIII,
        REP: item.rep
    }));

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
        workbook,
        XLSX.utils.aoa_to_sheet(summaryRows),
        'Summary Report'
    );
    XLSX.utils.book_append_sheet(
        workbook,
        XLSX.utils.json_to_sheet(detailRows),
        'Detailed Table'
    );
    XLSX.writeFile(workbook, `PHO_Animal_Bite_Cases_${todayStamp()}.xlsx`);
}

/* ==========================================================================
   9. TOOLBAR BINDING
   ========================================================================== */

function bindToolbar() {
    $('caseSearch')?.addEventListener('input', applyFilters);
    $('yearSelectFilter')?.addEventListener('change', applyFilters);

    $('quarterSelectFilter')?.addEventListener('change', applyFilters);

    $('monthSelectFilter')?.addEventListener('change', () => {
        const monthChosen = $('monthSelectFilter').value !== 'All';
        const quarterSelect = $('quarterSelectFilter');
        if (quarterSelect) {
            if (monthChosen) quarterSelect.value = 'All';
            quarterSelect.disabled = monthChosen;
        }
        applyFilters();
    });

    document.querySelectorAll('[data-view]').forEach((btn) => {
        btn.addEventListener('click', () => setView(btn.dataset.view));
    });

    $('excelBtn')?.addEventListener('click', exportExcel);

    // Printing outputs both pages (summary first, then the detailed table)
    $('printBtn')?.addEventListener('click', () => window.print());
}

/* ==========================================================================
   10. LOGOUT DIALOG
   ========================================================================== */

export function setupLogoutModal() {
    const logoutBtn = $('logoutBtn') || $('logout-btn');
    const logoutModal = $('logoutModal');
    const cancelBtn = $('logoutCancelBtn');
    const confirmBtn = $('logoutConfirmBtn');

    const clearSession = () => {
        ['userUid', 'userEmail', 'userRole', 'userDesignation', 'userStatus']
            .forEach((key) => localStorage.removeItem(key));
    };

    if (!logoutModal) {
        logoutBtn?.addEventListener('click', async (e) => {
            e.preventDefault();
            if (confirm('Are you sure you want to log out?')) {
                try {
                    await signOutPhoSession();
                } catch (err) {
                    console.warn('Logout warning:', err);
                }
                clearSession();
                window.location.href = 'pho-login.html';
            }
        });
        return;
    }

    const openLogout = () => {
        logoutModal.classList.add('open');
        logoutModal.setAttribute('aria-hidden', 'false');
    };

    const closeLogout = () => {
        logoutModal.classList.remove('open');
        logoutModal.setAttribute('aria-hidden', 'true');
    };

    logoutBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        openLogout();
    });

    cancelBtn?.addEventListener('click', closeLogout);

    logoutModal.addEventListener('click', (e) => {
        if (e.target === logoutModal) closeLogout();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && logoutModal.classList.contains('open')) {
            closeLogout();
        }
    });

    confirmBtn?.addEventListener('click', async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Logging out...';

        try {
            await signOutPhoSession();
        } catch (err) {
            console.error('Logout error:', err);
        } finally {
            clearSession();
            window.location.href = 'pho-login.html';
        }
    });
}

/* ==========================================================================
   11. INITIALIZATION
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
    setupLogoutModal();
    bindToolbar();
    setView('summary');
    initProvincialLedger();
});