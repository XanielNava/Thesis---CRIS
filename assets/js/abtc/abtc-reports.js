import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
    doc,
    getDoc,
    collection,
    query,
    where,
    getDocs
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { auth, db } from '../firebase/firebase-config.js';

const MONTH_LONG = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const MONTH_SHORT = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

let activeFacilityId = sessionStorage.getItem('activeFacilityId') || null;
let currentFacilityName = sessionStorage.getItem('activeFacilityName') || 'ABTC Facility';
let currentPersonnelName = sessionStorage.getItem('activePersonnelName') || 'Facility Administrator';
let currentUserRole = sessionStorage.getItem('activeDesignation') || 'Owner';

let allFacilityPatients = [];
let filteredPatients = [];
let aggregatedMetrics = createEmptyMetrics();

const now = new Date();
const calendarState = {
    A: { type: 'none', monthKey: null, dateStr: null, viewYear: now.getFullYear(), viewMonth: now.getMonth() },
    B: { type: 'none', monthKey: null, dateStr: null, viewYear: now.getFullYear(), viewMonth: now.getMonth() }
};

const $ = (id) => document.getElementById(id);
const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));

function createEmptyMetrics() {
    return {
        male: 0,
        female: 0,
        under15: 0,
        over15: 0,
        dog: 0,
        cat: 0,
        others: 0,
        cat1: 0,
        cat2: 0,
        cat3New: 0,
        cat3Booster: 0,
        rigType: 'HR',
        tcv: 0,
        hrig: 0,
        erig: 0,
        totalDoses: 0,
        compCat2: 0,
        compCat3: 0,
        incompCat2: 0,
        incompCat3: 0,
        noneCat2: 0,
        noneCat3: 0,
        rep: 0
    };
}

function extractPatientDateStr(patient = {}) {
    const exp = patient.exposure && typeof patient.exposure === 'object' ? patient.exposure : {};
    const raw =
        exp.date ??
        exp.exposureDate ??
        exp.incidentDate ??
        patient.consultDateTime ??
        patient.exposureDate ??
        patient.date ??
        patient.createdAt;

    if (!raw) return null;
    if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
        return raw.trim();
    }

    const dt = typeof raw?.toDate === 'function' ? raw.toDate() : new Date(raw);
    if (Number.isNaN(dt.getTime())) return null;

    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function patientMatchesSelection(patient, sel) {
    if (!sel || sel.type === 'none') return true;
    const dateStr = extractPatientDateStr(patient);
    if (!dateStr) return false;
    if (sel.type === 'date' && sel.dateStr) return dateStr === sel.dateStr;
    if (sel.type === 'month' && sel.monthKey) return dateStr.startsWith(sel.monthKey);
    return true;
}

function patientMatchesSearch(patient, searchText) {
    if (!searchText) return true;
    const blob = [
        patient.fullName,
        patient.name,
        patient.sex,
        patient.exposure?.animalType,
        patient.animalType,
        patient.exposure?.category,
        patient.classification,
        patient.status,
        patient.treatmentStatus
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    return blob.includes(searchText);
}

function compileMetrics(records = []) {
    const t = createEmptyMetrics();
    t.rep = records.length;

    records.forEach((patient) => {
        const sexVal = String(patient.sex || '').toLowerCase();
        if (sexVal === 'male') t.male++;
        else if (sexVal === 'female') t.female++;

        const ageNum = Number(patient.age || 0);
        if (ageNum < 15) t.under15++;
        else t.over15++;

        const animal = String(patient.exposure?.animalType || patient.animalType || '').toLowerCase();
        if (animal.includes('dog')) t.dog++;
        else if (animal.includes('cat')) t.cat++;
        else t.others++;

        const category = String(
            patient.exposure?.category || patient.classification || patient.exposureCategory || ''
        ).toUpperCase();
        const isBooster = patient.priorVaccination === 'Yes' || patient.isBooster === true;

        if (category.includes('CAT I') || category === 'CATEGORY I' || category === 'I') {
            t.cat1++;
        } else if (category.includes('CAT II') || category === 'CATEGORY II' || category === 'II') {
            t.cat2++;
        } else if (category.includes('CAT III') || category === 'CATEGORY III' || category === 'III') {
            if (isBooster) t.cat3Booster++;
            else t.cat3New++;
        }

        const rig = String(patient.rigType || patient.immunoglobulinGiven || '').toUpperCase();
        if (rig.includes('HRIG') || rig.includes('HUMAN')) {
            t.hrig++;
            t.rigType = 'HR';
        } else if (rig.includes('ERIG') || rig.includes('EQUINE')) {
            t.erig++;
            t.rigType = 'ER';
        }

        if (patient.completedDoses || patient.pepScheduleDates) {
            t.tcv++;
            t.totalDoses++;
        }

        const status = String(patient.status || patient.treatmentStatus || '').toLowerCase();
        const isCat3 = category.includes('III') || category === 'III';

        if (status.includes('complete')) {
            if (isCat3) t.compCat3++;
            else t.compCat2++;
        } else if (status.includes('incomplete')) {
            if (isCat3) t.incompCat3++;
            else t.incompCat2++;
        } else {
            if (isCat3) t.noneCat3++;
            else t.noneCat2++;
        }
    });

    return t;
}

function formatMonthKeyLabel(monthKey) {
    if (!monthKey) return '';
    const [y, m] = monthKey.split('-').map(Number);
    return `${MONTH_SHORT[m - 1] || m} ${y}`;
}

function formatSlotLabel(slot) {
    const st = calendarState[slot];
    if (!st || st.type === 'none') {
        return slot === 'A' ? 'All Dates' : 'None (Single)';
    }
    if (st.type === 'date' && st.dateStr) return st.dateStr;
    if (st.type === 'month' && st.monthKey) return `${formatMonthKeyLabel(st.monthKey)} (Month)`;
    return slot === 'A' ? 'All Dates' : 'None (Single)';
}

function formatDeltaText(valB, valA) {
    const diff = valB - valA;
    const sign = diff > 0 ? '+' : '';
    if (valA === 0) {
        return diff === 0 ? 'No change vs A' : `${sign}${diff} vs A (New)`;
    }
    const pct = ((diff / valA) * 100).toFixed(1);
    return `${sign}${diff} (${sign}${pct}%) vs A`;
}

function renderCalendarPopover(slot) {
    const popover = $(`calendarPopover${slot}`);
    const labelEl = $(`calendarLabel${slot}`);
    if (labelEl) labelEl.textContent = formatSlotLabel(slot);
    if (!popover) return;

    const st = calendarState[slot];
    const y = st.viewYear;
    const m = st.viewMonth;
    const currentMonthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
    const isWholeMonthSelected = st.type === 'month' && st.monthKey === currentMonthKey;

    const datesWithData = new Set(
        allFacilityPatients.map(extractPatientDateStr).filter(Boolean)
    );

    const firstWeekday = new Date(y, m, 1).getDay();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const daysInPrevMonth = new Date(y, m, 0).getDate();
    const cells = [];

    for (let i = firstWeekday - 1; i >= 0; i--) {
        cells.push(`<button type="button" class="cal-day-btn is-muted" disabled>${daysInPrevMonth - i}</button>`);
    }

    for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const isSelected = st.type === 'date' && st.dateStr === dateStr;
        const hasData = datesWithData.has(dateStr);
        const cls = ['cal-day-btn', isSelected ? 'is-selected' : '', hasData ? 'has-data' : '']
            .filter(Boolean)
            .join(' ');
        cells.push(`<button type="button" class="${cls}" data-date="${esc(dateStr)}">${d}</button>`);
    }

    const remainder = cells.length % 7 === 0 ? 0 : 7 - (cells.length % 7);
    for (let t = 1; t <= remainder; t++) {
        cells.push(`<button type="button" class="cal-day-btn is-muted" disabled>${t}</button>`);
    }

    popover.innerHTML = `
        <div class="cal-header">
            <button type="button" class="cal-nav-btn" data-cal-nav="prev" aria-label="Previous month">
                <i class="fa-solid fa-chevron-left"></i>
            </button>
            <span class="cal-month-title">${esc(MONTH_LONG[m])} ${y}</span>
            <button type="button" class="cal-nav-btn" data-cal-nav="next" aria-label="Next month">
                <i class="fa-solid fa-chevron-right"></i>
            </button>
        </div>
        <button type="button" class="cal-select-month-btn ${isWholeMonthSelected ? 'is-active' : ''}" data-cal-whole-month="${esc(currentMonthKey)}">
            ${isWholeMonthSelected ? '✓ ' : ''}Select Whole Month (${esc(MONTH_SHORT[m])} ${y})
        </button>
        <div class="cal-weekdays">
            <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
        </div>
        <div class="cal-grid">${cells.join('')}</div>
        <div class="cal-footer">
            <button type="button" data-cal-today="true">Today</button>
            <button type="button" data-cal-clear="true">Clear</button>
        </div>
    `;

    popover.querySelector('[data-cal-nav="prev"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (st.viewMonth === 0) {
            st.viewMonth = 11;
            st.viewYear -= 1;
        } else {
            st.viewMonth -= 1;
        }
        renderCalendarPopover(slot);
    });

    popover.querySelector('[data-cal-nav="next"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (st.viewMonth === 11) {
            st.viewMonth = 0;
            st.viewYear += 1;
        } else {
            st.viewMonth += 1;
        }
        renderCalendarPopover(slot);
    });

    popover.querySelector('[data-cal-whole-month]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        st.type = 'month';
        st.monthKey = e.currentTarget.dataset.calWholeMonth;
        st.dateStr = null;
        closeAllPopovers();
        applyFiltersAndRender();
    });

    popover.querySelectorAll('.cal-day-btn[data-date]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            st.type = 'date';
            st.dateStr = btn.dataset.date;
            st.monthKey = null;
            closeAllPopovers();
            applyFiltersAndRender();
        });
    });

    popover.querySelector('[data-cal-today]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const td = new Date();
        st.viewYear = td.getFullYear();
        st.viewMonth = td.getMonth();
        st.type = 'date';
        st.dateStr = `${td.getFullYear()}-${String(td.getMonth() + 1).padStart(2, '0')}-${String(td.getDate()).padStart(2, '0')}`;
        st.monthKey = null;
        closeAllPopovers();
        applyFiltersAndRender();
    });

    popover.querySelector('[data-cal-clear]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        st.type = 'none';
        st.monthKey = null;
        st.dateStr = null;
        closeAllPopovers();
        applyFiltersAndRender();
    });
}

function closeAllPopovers() {
    ['A', 'B'].forEach((slot) => {
        const pop = $(`calendarPopover${slot}`);
        const btn = $(`calendarBtn${slot}`);
        if (pop) pop.hidden = true;
        if (btn) btn.setAttribute('aria-expanded', 'false');
    });
}

function renderKpiCards(metricsA, metricsB) {
    const hasA = calendarState.A.type !== 'none';
    const hasB = calendarState.B.type !== 'none';
    const clearBtn = $('clearComparisonBtn');
    if (clearBtn) clearBtn.hidden = !hasA && !hasB;

    const primary = hasB ? metricsB : metricsA;
    const cat3Primary = primary.cat3New + primary.cat3Booster;
    const compPrimary = primary.compCat2 + primary.compCat3;
    const incPrimary = primary.incompCat2 + primary.incompCat3;
    const nonePrimary = primary.noneCat2 + primary.noneCat3;

    $('kpiTotalCases').textContent = primary.rep.toLocaleString();
    $('kpiTotalSub').textContent = `Male: ${primary.male} · Female: ${primary.female} · <15: ${primary.under15} · >15: ${primary.over15}`;

    $('kpiCat3Cases').textContent = cat3Primary.toLocaleString();
    $('kpiCat3Sub').textContent = `New: ${primary.cat3New} · Booster: ${primary.cat3Booster}`;

    $('kpiPepDoses').textContent = primary.totalDoses.toLocaleString();
    $('kpiPepSub').textContent = `TCV: ${primary.tcv} · HRIG: ${primary.hrig} · ERIG: ${primary.erig}`;

    $('kpiCompleted').textContent = compPrimary.toLocaleString();
    $('kpiCompletedSub').textContent = `Inc: ${incPrimary} · None: ${nonePrimary}`;

    const deltaConfigs = [
        { el: $('kpiTotalDelta'), b: metricsB.rep, a: metricsA.rep },
        { el: $('kpiCat3Delta'), b: metricsB.cat3New + metricsB.cat3Booster, a: metricsA.cat3New + metricsA.cat3Booster },
        { el: $('kpiPepDelta'), b: metricsB.totalDoses, a: metricsA.totalDoses },
        { el: $('kpiCompletedDelta'), b: metricsB.compCat2 + metricsB.compCat3, a: metricsA.compCat2 + metricsA.compCat3 }
    ];

    deltaConfigs.forEach(({ el, b, a }) => {
        if (!el) return;
        if (hasA && hasB) {
            el.hidden = false;
            el.textContent = `${formatSlotLabel('B')}: ${b} vs ${formatSlotLabel('A')}: ${a} (${formatDeltaText(b, a)})`;
            el.classList.toggle('is-up', b > a);
            el.classList.toggle('is-down', b < a);
        } else if (hasA) {
            el.hidden = false;
            el.textContent = `Filtered to A (${formatSlotLabel('A')})`;
            el.classList.remove('is-up', 'is-down');
        } else {
            el.hidden = true;
        }
    });
}

function renderBreakdownPanel(t) {
    const container = $('breakdownContent');
    if (!container) return;

    container.innerHTML = `
        <div class="breakdown-group">
            <h4>Demographics</h4>
            <div class="breakdown-line"><span>Male</span><strong>${t.male}</strong></div>
            <div class="breakdown-line"><span>Female</span><strong>${t.female}</strong></div>
            <div class="breakdown-line"><span>Age &lt; 15</span><strong>${t.under15}</strong></div>
            <div class="breakdown-line"><span>Age &gt; 15</span><strong>${t.over15}</strong></div>
        </div>
        <div class="breakdown-group">
            <h4>Biting Animal</h4>
            <div class="breakdown-line"><span>Dog</span><strong>${t.dog}</strong></div>
            <div class="breakdown-line"><span>Cat</span><strong>${t.cat}</strong></div>
            <div class="breakdown-line"><span>Others</span><strong>${t.others}</strong></div>
        </div>
        <div class="breakdown-group">
            <h4>Exposure Category</h4>
            <div class="breakdown-line"><span>Category I</span><strong>${t.cat1}</strong></div>
            <div class="breakdown-line"><span>Category II</span><strong>${t.cat2}</strong></div>
            <div class="breakdown-line"><span>Category III (New)</span><strong>${t.cat3New}</strong></div>
            <div class="breakdown-line"><span>Category III (Booster)</span><strong>${t.cat3Booster}</strong></div>
        </div>
        <div class="breakdown-group">
            <h4>Treatment &amp; Remarks</h4>
            <div class="breakdown-line"><span>TCV / HRIG / ERIG</span><strong>${t.tcv} / ${t.hrig} / ${t.erig}</strong></div>
            <div class="breakdown-line"><span>Completed (Cat II / III)</span><strong>${t.compCat2} / ${t.compCat3}</strong></div>
            <div class="breakdown-line"><span>Incomplete (Cat II / III)</span><strong>${t.incompCat2} / ${t.incompCat3}</strong></div>
            <div class="breakdown-line"><span>None (Cat II / III)</span><strong>${t.noneCat2} / ${t.noneCat3}</strong></div>
        </div>
    `;
}

function renderPrintTableRow(t) {
    const tbody = $('casesTableBody');
    if (!tbody) return;

    tbody.innerHTML = `
        <tr>
            <td><strong>${esc(currentFacilityName)}</strong></td>
            <td>${t.male}</td>
            <td>${t.female}</td>
            <td>${t.under15}</td>
            <td>${t.over15}</td>
            <td>${t.dog}</td>
            <td>${t.cat}</td>
            <td>${t.others}</td>
            <td>${t.cat1}</td>
            <td>${t.cat2}</td>
            <td>${t.cat3New}</td>
            <td>${t.cat3Booster}</td>
            <td><strong>${esc(t.rigType)}</strong></td>
            <td>${t.tcv}</td>
            <td>${t.hrig}</td>
            <td>${t.erig}</td>
            <td><strong>${t.totalDoses}</strong></td>
            <td>${t.compCat2}</td>
            <td>${t.compCat3}</td>
            <td>${t.incompCat2}</td>
            <td>${t.incompCat3}</td>
            <td>${t.noneCat2}</td>
            <td>${t.noneCat3}</td>
            <td><strong>${t.rep}</strong></td>
        </tr>
    `;
}

function applyFiltersAndRender() {
    const searchVal = ($('caseSearch')?.value || '').trim().toLowerCase();
    const searched = allFacilityPatients.filter((p) => patientMatchesSearch(p, searchVal));

    const hasA = calendarState.A.type !== 'none';
    const hasB = calendarState.B.type !== 'none';

    const listA = hasA ? searched.filter((p) => patientMatchesSelection(p, calendarState.A)) : searched;
    const listB = hasB ? searched.filter((p) => patientMatchesSelection(p, calendarState.B)) : [];

    if (hasA && hasB) {
        const seen = new Set();
        filteredPatients = [...listA, ...listB].filter((item, idx) => {
            const key = item._docId || idx;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    } else {
        filteredPatients = listA;
    }

    const metricsA = compileMetrics(listA);
    const metricsB = compileMetrics(listB);
    const activeMetrics = hasB ? compileMetrics(filteredPatients) : metricsA;

    aggregatedMetrics = activeMetrics;
    renderCalendarPopover('A');
    renderCalendarPopover('B');
    renderKpiCards(metricsA, metricsB);
    renderBreakdownPanel(activeMetrics);
    renderPrintTableRow(activeMetrics);
}

async function loadFacilityPatients() {
    if (!activeFacilityId) return;

    try {
        const patientQuery = query(
            collection(db, 'patients'),
            where('facilityId', '==', activeFacilityId)
        );
        const snapshot = await getDocs(patientQuery);
        allFacilityPatients = snapshot.docs.map((d) => ({ _docId: d.id, ...d.data() }));
        applyFiltersAndRender();
    } catch (error) {
        console.error('Error loading facility report data:', error);
    }
}

function renderHeaderUI() {
    const titleEl = $('facilityHeaderTitle');
    const subTitleEl = $('facilitySubTitle');
    const profileInfoEl = $('profileInfoText');
    const compLabelEl = $('comparisonFacilityLabel');

    const period = new Date().toLocaleString('default', { month: 'long', year: 'numeric' });
    if (titleEl) titleEl.textContent = `${currentFacilityName.toUpperCase()} - BITE CASES REPORT`;
    if (subTitleEl) subTitleEl.textContent = `Summarized Facility Overview & Official DOH Aggregation — ${period}`;
    if (compLabelEl) compLabelEl.textContent = currentFacilityName;

    if (profileInfoEl) {
        const roleText = currentUserRole === 'Owner' ? 'Administrator / Owner' : currentUserRole || 'Nurse Duty Personnel';
        profileInfoEl.innerHTML = `<strong>${esc(currentPersonnelName)}</strong><br><span>${esc(roleText)}</span>`;
    }
}

async function initReportsSession() {
    if (activeFacilityId) {
        try {
            const snap = await getDoc(doc(db, 'facilities', activeFacilityId));
            if (snap.exists()) {
                const data = snap.data();
                const facName = data.facilityName || data.name || 'ABTC Facility';
                const acronym = data.acronym || data.code || 'ABTC';

                currentFacilityName = `${facName} (${acronym.toUpperCase()})`;
                currentPersonnelName =
                    sessionStorage.getItem('activePersonnelName') ||
                    data.contactInfo?.contactPerson ||
                    'Facility Administrator';

                sessionStorage.setItem('activeFacilityName', facName);
                sessionStorage.setItem('activeFacilityAcronym', acronym);

                if (data.logoData && $('sidebarLogoPreview')) {
                    $('sidebarLogoPreview').src = data.logoData;
                }
            }
        } catch (err) {
            console.warn('Facility metadata lookup skipped:', err);
        }
    }

    renderHeaderUI();
    if (activeFacilityId) {
        await loadFacilityPatients();
    }
}

function bindEvents() {
    ['A', 'B'].forEach((slot) => {
        const btn = $(`calendarBtn${slot}`);
        const pop = $(`calendarPopover${slot}`);
        btn?.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = pop.hidden;
            closeAllPopovers();
            pop.hidden = !willOpen;
            btn.setAttribute('aria-expanded', String(willOpen));
        });
        pop?.addEventListener('click', (e) => e.stopPropagation());
    });

    document.addEventListener('click', () => closeAllPopovers());

    $('clearComparisonBtn')?.addEventListener('click', () => {
        calendarState.A = { type: 'none', monthKey: null, dateStr: null, viewYear: now.getFullYear(), viewMonth: now.getMonth() };
        calendarState.B = { type: 'none', monthKey: null, dateStr: null, viewYear: now.getFullYear(), viewMonth: now.getMonth() };
        applyFiltersAndRender();
    });

    $('toggleBreakdownBtn')?.addEventListener('click', () => {
        const panel = $('breakdownPanel');
        const btn = $('toggleBreakdownBtn');
        if (!panel || !btn) return;
        const nextOpen = panel.hidden;
        panel.hidden = !nextOpen;
        btn.classList.toggle('is-active', nextOpen);
        btn.setAttribute('aria-expanded', String(nextOpen));
        const span = btn.querySelector('span');
        if (span) span.textContent = nextOpen ? 'Hide Breakdown' : 'Show Breakdown';
    });

    $('caseSearch')?.addEventListener('input', applyFiltersAndRender);

    $('printReportBtn')?.addEventListener('click', () => {
        renderPrintTableRow(aggregatedMetrics);
        window.print();
    });

    $('exportExcelBtn')?.addEventListener('click', () => {
        if (typeof XLSX === 'undefined') {
            alert('Excel export library is still loading. Please try again.');
            return;
        }

        const t = aggregatedMetrics;
        const period = new Date().toLocaleString('default', { month: 'long', year: 'numeric' });

        const sheetRows = [
            ['DEPARTMENT OF HEALTH - NATIONAL RABIES PREVENTION AND CONTROL PROGRAM'],
            [`MONTHLY ANIMAL BITE TREATMENT CENTER REPORT — ${period.toUpperCase()}`],
            [`Facility: ${currentFacilityName}`],
            [],
            [
                'ABTC',
                'Sex', '',
                'Age', '',
                'Biting Animal', '', '',
                'Human Bite Case', '', '', '',
                'HR',
                'Post Exposure Treatment', '', '', '',
                'Remarks - Comp', '',
                'Remarks - Incomplete', '',
                'Remarks - None', '',
                'REP'
            ],
            [
                '',
                'Male', 'Female',
                '< 15', '> 15',
                'Dog', 'Cat', 'Others',
                'Cat 1', 'Cat 2', 'Cat III (New)', 'Cat III (Booster)',
                '',
                'TCV', 'HRIG', 'ERIG', 'TOTAL',
                'II', 'III',
                'II', 'III',
                'II', 'III',
                ''
            ],
            [
                currentFacilityName,
                t.male || 0, t.female || 0,
                t.under15 || 0, t.over15 || 0,
                t.dog || 0, t.cat || 0, t.others || 0,
                t.cat1 || 0, t.cat2 || 0, t.cat3New || 0, t.cat3Booster || 0,
                t.rigType || 'HR',
                t.tcv || 0, t.hrig || 0, t.erig || 0, t.totalDoses || 0,
                t.compCat2 || 0, t.compCat3 || 0,
                t.incompCat2 || 0, t.incompCat3 || 0,
                t.noneCat2 || 0, t.noneCat3 || 0,
                t.rep || 0
            ]
        ];

        const ws = XLSX.utils.aoa_to_sheet(sheetRows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'DOH Bite Report');

        const safeFacility = currentFacilityName.replace(/[^a-zA-Z0-9]/g, '_');
        const safePeriod = period.replace(/\s+/g, '_');
        XLSX.writeFile(wb, `DOH_NRPCP_Report_${safeFacility}_${safePeriod}.xlsx`);
    });

    $('logout-btn')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (confirm('Are you sure you want to log out?')) {
            sessionStorage.clear();
            localStorage.removeItem('activeDesignation');
            localStorage.removeItem('activePersonnelName');
            window.location.href = 'abtc-login.html';
        }
    });
}

bindEvents();
initReportsSession();

if (auth) {
    onAuthStateChanged(auth, async (user) => {
        if (user && !activeFacilityId) {
            try {
                const uSnap = await getDoc(doc(db, 'users', user.uid));
                activeFacilityId = uSnap.exists() && uSnap.data().facilityId ? uSnap.data().facilityId : user.uid;
            } catch (_) {
                activeFacilityId = user.uid;
            }
            sessionStorage.setItem('activeFacilityId', activeFacilityId);
            initReportsSession();
        }
    });
}