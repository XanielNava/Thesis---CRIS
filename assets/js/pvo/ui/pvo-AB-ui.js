/* ==========================================================================
   CRIS PVO MODULE — ANIMAL SURVEILLANCE & VACCINATION UI CONTROLLER
   Handles Module Tabs (Vaccination vs. Incidents), View Toggle (Summary vs.
   Detailed Table), Data Source Isolation (Live vs. Historical), Filtering,
   Pagination, Excel Export, Print, and Logout.
   ========================================================================== */

import {
    fetchSurveillanceData,
    signOutPvoSession
} from '../db/pvo-AB-db.js';

const ROWS_PER_PAGE = 43;

const state = {
    activeModule: 'vaccination', // 'vaccination' | 'incidents'
    activeView: 'summary',       // 'summary' | 'table'
    dataSource: 'live',          // 'live' | 'historical'
    district: 'all',
    year: 'all',
    quarter: 'all',
    search: '',
    vacPage: 1,
    incPage: 1,
    vaccinationRecords: [],
    incidentRecords: [],
    filteredVaccination: [],
    filteredIncidents: []
};

const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));

const num = (v) => {
    const parsed = Number(v);
    return Number.isFinite(parsed) ? parsed : 0;
};

const fmtInt = (v) => Math.round(num(v)).toLocaleString();
const fmtPct = (v) => `${num(v).toFixed(2)}%`;

function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

function buildPeriodLabel() {
    const parts = [];
    if (state.district !== 'all') parts.push(`${state.district} District`);
    if (state.year !== 'all') parts.push(state.year);
    if (state.quarter !== 'all') parts.push(state.quarter);
    const scope = parts.length > 0 ? parts.join(' • ') : 'All Surveillance Years & Districts';
    const sourceTag = state.dataSource === 'live' ? 'Live System Data' : 'Historical Database';
    return `${scope} (${sourceTag})`;
}

function updateSourceBadges() {
    const isLive = state.dataSource === 'live';
    const badgeText = isLive ? 'LIVE SYSTEM RECORDS' : 'HISTORICAL DATABASE (ARCHIVED)';

    ['vacSourceBadge', 'incSourceBadge'].forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = badgeText;
        el.classList.toggle('is-live', isLive);
        el.classList.toggle('is-historical', !isLive);
    });

    const periodText = buildPeriodLabel();
    setText('vacPeriodLabel', periodText);
    setText('incPeriodLabel', periodText);
}

/* ================= FILTERING ================= */
function matchesCommonFilters(rec) {
    if (state.district !== 'all') {
        const recDist = String(rec.district || '').toLowerCase();
        if (!recDist.startsWith(state.district.toLowerCase())) return false;
    }

    if (state.year !== 'all') {
        if (String(rec.year || '') !== state.year) return false;
    }

    if (state.quarter !== 'all') {
        if (String(rec.quarter || '').toUpperCase() !== state.quarter.toUpperCase()) return false;
    }

    if (state.search) {
        const q = state.search.toLowerCase();
        const dist = String(rec.district || '').toLowerCase();
        const muni = String(rec.municipality || '').toLowerCase();
        if (!dist.includes(q) && !muni.includes(q)) return false;
    }

    return true;
}

function applyFilters(resetPage = true) {
    state.filteredVaccination = state.vaccinationRecords.filter(matchesCommonFilters);
    state.filteredIncidents = state.incidentRecords.filter(matchesCommonFilters);

    if (resetPage) {
        state.vacPage = 1;
        state.incPage = 1;
    }

    updateSourceBadges();
    renderVaccinationSummary();
    renderVaccinationTable();
    renderIncidentsSummary();
    renderIncidentsTable();
}

/* ================= SUB-PAGE 1: VACCINATION & POPULATION ================= */
function renderVaccinationSummary() {
    const rows = state.filteredVaccination;
    const totals = rows.reduce(
        (acc, r) => {
            acc.popDogs += num(r.popDogs);
            acc.popCats += num(r.popCats);
            acc.popOthers += num(r.popOthers);
            acc.regOwners += num(r.registeredOwners);
            acc.regAnimals += num(r.registeredAnimals);
            acc.vacDogs += num(r.vaccinatedDogs);
            acc.vacCats += num(r.vaccinatedCats);
            acc.castrated += num(r.castrated);
            acc.spayed += num(r.spayed);
            return acc;
        },
        {
            popDogs: 0,
            popCats: 0,
            popOthers: 0,
            regOwners: 0,
            regAnimals: 0,
            vacDogs: 0,
            vacCats: 0,
            castrated: 0,
            spayed: 0
        }
    );

    const popTotal = totals.popDogs + totals.popCats + totals.popOthers;
    const vacTotal = totals.vacDogs + totals.vacCats;
    const neuteredTotal = totals.castrated + totals.spayed;
    const regRate = popTotal > 0 ? (totals.regAnimals / popTotal) * 100 : 0;
    const vacCoverage = popTotal > 0 ? (vacTotal / popTotal) * 100 : 0;

    setText('sumVacTotal', fmtInt(vacTotal));
    setText('sumPopDogs', fmtInt(totals.popDogs));
    setText('sumPopCats', fmtInt(totals.popCats));
    setText('sumPopOthers', fmtInt(totals.popOthers));
    setText('sumPopTotal', fmtInt(popTotal));

    setText('sumRegOwners', fmtInt(totals.regOwners));
    setText('sumRegAnimals', fmtInt(totals.regAnimals));
    setText('sumRegRate', fmtPct(regRate));

    setText('sumVacDogs', fmtInt(totals.vacDogs));
    setText('sumVacCats', fmtInt(totals.vacCats));
    setText('sumVacPercent', fmtPct(vacCoverage));

    setText('sumCastrated', fmtInt(totals.castrated));
    setText('sumSpayed', fmtInt(totals.spayed));
    setText('sumNeuteredTotal', fmtInt(neuteredTotal));

    const uniqueLgus = new Set(rows.map((r) => `${r.district}-${r.municipality}`)).size;
    setText(
        'vacReportingNote',
        `Based on ${uniqueLgus} reporting municipalities / cities (${state.dataSource === 'live' ? 'Live System' : 'Historical Archive'})`
    );
}

function renderVaccinationTable() {
    const tbody = document.getElementById('vaccinationTableBody');
    const tfoot = document.getElementById('vaccinationTableFoot');
    if (!tbody) return;

    const totalRecords = state.filteredVaccination.length;
    const totalPages = Math.ceil(totalRecords / ROWS_PER_PAGE);

    if (totalRecords === 0) {
        setText('vacTableCaption', 'Showing 0 reporting municipalities');
        tbody.innerHTML = `<tr><td colspan="13">No vaccination or animal population records found for the selected filter.</td></tr>`;
        if (tfoot) tfoot.innerHTML = '';
        renderPagination('vacPagination', 0, state.vacPage, () => {});
        return;
    }

    if (state.vacPage > totalPages) state.vacPage = Math.max(1, totalPages);
    const start = (state.vacPage - 1) * ROWS_PER_PAGE;
    const end = start + ROWS_PER_PAGE;
    const pageRows = state.filteredVaccination.slice(start, end);

    setText(
        'vacTableCaption',
        `Showing ${start + 1}–${Math.min(end, totalRecords)} of ${totalRecords} municipal records`
    );

    tbody.innerHTML = pageRows
        .map((r) => {
            const totalPop = num(r.popDogs) + num(r.popCats) + num(r.popOthers);
            const totalVac = num(r.vaccinatedDogs) + num(r.vaccinatedCats);
            const covPct = totalPop > 0 ? (totalVac / totalPop) * 100 : 0;
            const totalSterilized = num(r.castrated) + num(r.spayed);

            return `
                <tr>
                    <td><strong>${esc(r.district)}</strong></td>
                    <td>${esc(r.municipality)}</td>
                    <td>${fmtInt(r.popDogs)}</td>
                    <td>${fmtInt(r.popCats)}</td>
                    <td>${fmtInt(r.popOthers)}</td>
                    <td>${fmtInt(r.registeredOwners)}</td>
                    <td>${fmtInt(r.registeredAnimals)}</td>
                    <td>${fmtInt(r.vaccinatedDogs)}</td>
                    <td>${fmtInt(r.vaccinatedCats)}</td>
                    <td>${fmtPct(covPct)}</td>
                    <td>${fmtInt(r.castrated)}</td>
                    <td>${fmtInt(r.spayed)}</td>
                    <td><strong>${fmtInt(totalSterilized)}</strong></td>
                </tr>
            `;
        })
        .join('');

    if (tfoot) {
        const totals = state.filteredVaccination.reduce(
            (acc, r) => {
                acc.popDogs += num(r.popDogs);
                acc.popCats += num(r.popCats);
                acc.popOthers += num(r.popOthers);
                acc.regOwners += num(r.registeredOwners);
                acc.regAnimals += num(r.registeredAnimals);
                acc.vacDogs += num(r.vaccinatedDogs);
                acc.vacCats += num(r.vaccinatedCats);
                acc.castrated += num(r.castrated);
                acc.spayed += num(r.spayed);
                return acc;
            },
            {
                popDogs: 0,
                popCats: 0,
                popOthers: 0,
                regOwners: 0,
                regAnimals: 0,
                vacDogs: 0,
                vacCats: 0,
                castrated: 0,
                spayed: 0
            }
        );

        const allPop = totals.popDogs + totals.popCats + totals.popOthers;
        const allVac = totals.vacDogs + totals.vacCats;
        const allCov = allPop > 0 ? (allVac / allPop) * 100 : 0;

        tfoot.innerHTML = `
            <tr>
                <td colspan="2">PROVINCIAL TOTAL</td>
                <td>${fmtInt(totals.popDogs)}</td>
                <td>${fmtInt(totals.popCats)}</td>
                <td>${fmtInt(totals.popOthers)}</td>
                <td>${fmtInt(totals.regOwners)}</td>
                <td>${fmtInt(totals.regAnimals)}</td>
                <td>${fmtInt(totals.vacDogs)}</td>
                <td>${fmtInt(totals.vacCats)}</td>
                <td>${fmtPct(allCov)}</td>
                <td>${fmtInt(totals.castrated)}</td>
                <td>${fmtInt(totals.spayed)}</td>
                <td>${fmtInt(totals.castrated + totals.spayed)}</td>
            </tr>
        `;
    }

    renderPagination('vacPagination', totalPages, state.vacPage, (nextPage) => {
        state.vacPage = nextPage;
        renderVaccinationTable();
    });
}

/* ================= SUB-PAGE 2: ANIMAL INCIDENTS (ANONYMIZED) ================= */
function renderIncidentsSummary() {
    const rows = state.filteredIncidents;
    const totals = rows.reduce(
        (acc, r) => {
            acc.patients += num(r.patients);
            acc.ageUnder15 += num(r.ageUnder15);
            acc.age15Plus += num(r.age15Plus);
            acc.male += num(r.male);
            acc.female += num(r.female);
            acc.dog += num(r.bitingDog);
            acc.cat += num(r.bitingCat);
            acc.others += num(r.bitingOthers);
            acc.cat1 += num(r.category1);
            acc.cat2 += num(r.category2);
            acc.cat3 += num(r.category3);
            acc.underObs += num(r.underObservation);
            acc.clearedObs += num(r.clearedObservation);
            return acc;
        },
        {
            patients: 0,
            ageUnder15: 0,
            age15Plus: 0,
            male: 0,
            female: 0,
            dog: 0,
            cat: 0,
            others: 0,
            cat1: 0,
            cat2: 0,
            cat3: 0,
            underObs: 0,
            clearedObs: 0
        }
    );

    setText('sumIncPatients', fmtInt(totals.patients));
    setText('sumIncMale', fmtInt(totals.male));
    setText('sumIncFemale', fmtInt(totals.female));
    setText('sumIncAgeUnder15', fmtInt(totals.ageUnder15));
    setText('sumIncAge15Plus', fmtInt(totals.age15Plus));
    setText('sumIncDog', fmtInt(totals.dog));
    setText('sumIncCat', fmtInt(totals.cat));
    setText('sumIncOtherAnimal', fmtInt(totals.others));
    setText('sumIncCat1', fmtInt(totals.cat1));
    setText('sumIncCat2', fmtInt(totals.cat2));
    setText('sumIncCat3', fmtInt(totals.cat3));
    setText('sumIncUnderObs', fmtInt(totals.underObs));
    setText('sumIncClearedObs', fmtInt(totals.clearedObs));

    const uniqueLgus = new Set(rows.map((r) => `${r.district}-${r.municipality}`)).size;
    setText(
        'incReportingNote',
        `Based on ${uniqueLgus} reporting municipalities / cities (Anonymized Surveillance Only)`
    );
}

function renderIncidentsTable() {
    const tbody = document.getElementById('incidentsTableBody');
    const tfoot = document.getElementById('incidentsTableFoot');
    if (!tbody) return;

    const totalRecords = state.filteredIncidents.length;
    const totalPages = Math.ceil(totalRecords / ROWS_PER_PAGE);

    if (totalRecords === 0) {
        setText('incTableCaption', 'Showing 0 anonymized incident records');
        tbody.innerHTML = `<tr><td colspan="14">No anonymized animal incident records found for the selected filter.</td></tr>`;
        if (tfoot) tfoot.innerHTML = '';
        renderPagination('incPagination', 0, state.incPage, () => {});
        return;
    }

    if (state.incPage > totalPages) state.incPage = Math.max(1, totalPages);
    const start = (state.incPage - 1) * ROWS_PER_PAGE;
    const end = start + ROWS_PER_PAGE;
    const pageRows = state.filteredIncidents.slice(start, end);

    setText(
        'incTableCaption',
        `Showing ${start + 1}–${Math.min(end, totalRecords)} of ${totalRecords} anonymized municipal incident summaries`
    );

    tbody.innerHTML = pageRows
        .map(
            (r) => `
            <tr>
                <td><strong>${esc(r.district)}</strong></td>
                <td>${esc(r.municipality)}</td>
                <td><strong>${fmtInt(r.patients)}</strong></td>
                <td>${fmtInt(r.ageUnder15)}</td>
                <td>${fmtInt(r.age15Plus)}</td>
                <td>${fmtInt(r.male)}</td>
                <td>${fmtInt(r.female)}</td>
                <td>${fmtInt(r.bitingDog)}</td>
                <td>${fmtInt(r.bitingCat)}</td>
                <td>${fmtInt(r.bitingOthers)}</td>
                <td>${fmtInt(r.category1)}</td>
                <td>${fmtInt(r.category2)}</td>
                <td>${fmtInt(r.category3)}</td>
                <td><strong>${fmtInt(r.underObservation)}</strong></td>
            </tr>
        `
        )
        .join('');

    if (tfoot) {
        const totals = state.filteredIncidents.reduce(
            (acc, r) => {
                acc.patients += num(r.patients);
                acc.ageUnder15 += num(r.ageUnder15);
                acc.age15Plus += num(r.age15Plus);
                acc.male += num(r.male);
                acc.female += num(r.female);
                acc.dog += num(r.bitingDog);
                acc.cat += num(r.bitingCat);
                acc.others += num(r.bitingOthers);
                acc.cat1 += num(r.category1);
                acc.cat2 += num(r.category2);
                acc.cat3 += num(r.category3);
                acc.underObs += num(r.underObservation);
                return acc;
            },
            {
                patients: 0,
                ageUnder15: 0,
                age15Plus: 0,
                male: 0,
                female: 0,
                dog: 0,
                cat: 0,
                others: 0,
                cat1: 0,
                cat2: 0,
                cat3: 0,
                underObs: 0
            }
        );

        tfoot.innerHTML = `
            <tr>
                <td colspan="2">PROVINCIAL TOTAL</td>
                <td>${fmtInt(totals.patients)}</td>
                <td>${fmtInt(totals.ageUnder15)}</td>
                <td>${fmtInt(totals.age15Plus)}</td>
                <td>${fmtInt(totals.male)}</td>
                <td>${fmtInt(totals.female)}</td>
                <td>${fmtInt(totals.dog)}</td>
                <td>${fmtInt(totals.cat)}</td>
                <td>${fmtInt(totals.others)}</td>
                <td>${fmtInt(totals.cat1)}</td>
                <td>${fmtInt(totals.cat2)}</td>
                <td>${fmtInt(totals.cat3)}</td>
                <td>${fmtInt(totals.underObs)}</td>
            </tr>
        `;
    }

    renderPagination('incPagination', totalPages, state.incPage, (nextPage) => {
        state.incPage = nextPage;
        renderIncidentsTable();
    });
}

/* ================= SHARED PAGINATION, VIEW TOGGLES & EXPORT ================= */
function renderPagination(containerId, totalPages, currentPage, onPageChange) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '';
    if (totalPages <= 1) return;

    const prev = document.createElement('button');
    prev.type = 'button';
    prev.innerHTML = `<i class="fa-solid fa-angle-left"></i> Prev`;
    prev.disabled = currentPage === 1;
    prev.onclick = () => onPageChange(currentPage - 1);
    container.appendChild(prev);

    for (let i = 1; i <= totalPages; i++) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = i;
        if (i === currentPage) btn.classList.add('active');
        btn.onclick = () => onPageChange(i);
        container.appendChild(btn);
    }

    const next = document.createElement('button');
    next.type = 'button';
    next.innerHTML = `Next <i class="fa-solid fa-angle-right"></i>`;
    next.disabled = currentPage === totalPages;
    next.onclick = () => onPageChange(currentPage + 1);
    container.appendChild(next);
}

function switchModule(moduleName) {
    state.activeModule = moduleName;

    document.querySelectorAll('.module-tab').forEach((tab) => {
        const isTarget = tab.dataset.module === moduleName;
        tab.classList.toggle('active', isTarget);
        tab.setAttribute('aria-selected', String(isTarget));
    });

    const vacPanel = document.getElementById('moduleVaccination');
    const incPanel = document.getElementById('moduleIncidents');
    if (vacPanel) vacPanel.hidden = moduleName !== 'vaccination';
    if (incPanel) incPanel.hidden = moduleName !== 'incidents';
}

function switchView(viewName) {
    state.activeView = viewName;

    document.querySelectorAll('.toggle-pill').forEach((pill) => {
        const isTarget = pill.dataset.view === viewName;
        pill.classList.toggle('active', isTarget);
        pill.setAttribute('aria-selected', String(isTarget));
    });

    const vacSummary = document.getElementById('vacSummaryView');
    const vacTable = document.getElementById('vacTableView');
    const incSummary = document.getElementById('incSummaryView');
    const incTable = document.getElementById('incTableView');

    if (vacSummary) vacSummary.hidden = viewName !== 'summary';
    if (vacTable) vacTable.hidden = viewName !== 'table';
    if (incSummary) incSummary.hidden = viewName !== 'summary';
    if (incTable) incTable.hidden = viewName !== 'table';
}

function exportActiveModuleToExcel() {
    if (typeof XLSX === 'undefined') {
        alert('Excel export library is still loading. Please try again.');
        return;
    }

    const dateStamp = new Date().toISOString().split('T')[0];
    const sourceTag = state.dataSource === 'live' ? 'Live' : 'Historical';

    if (state.activeModule === 'vaccination') {
        if (state.filteredVaccination.length === 0) {
            alert('No vaccination records available to export.');
            return;
        }

        const rows = state.filteredVaccination.map((r) => {
            const totalPop = num(r.popDogs) + num(r.popCats) + num(r.popOthers);
            const totalVac = num(r.vaccinatedDogs) + num(r.vaccinatedCats);
            const covPct = totalPop > 0 ? (totalVac / totalPop) * 100 : 0;

            return {
                District: r.district,
                'Municipality / City': r.municipality,
                'Dogs Population': num(r.popDogs),
                'Cats Population': num(r.popCats),
                'Others Population': num(r.popOthers),
                'No. Registered Owners': num(r.registeredOwners),
                'No. Registered Animals': num(r.registeredAnimals),
                'Vaccinated Dogs': num(r.vaccinatedDogs),
                'Vaccinated Cats': num(r.vaccinatedCats),
                'Vaccination Coverage %': fmtPct(covPct),
                Castrated: num(r.castrated),
                Spayed: num(r.spayed),
                'Total Neutered/Spayed': num(r.castrated) + num(r.spayed)
            };
        });

        const ws = XLSX.utils.json_to_sheet(rows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Vaccination & Population');
        XLSX.writeFile(wb, `PVO_Animal_Vaccination_${sourceTag}_${dateStamp}.xlsx`);
        return;
    }

    if (state.filteredIncidents.length === 0) {
        alert('No animal incident records available to export.');
        return;
    }

    const rows = state.filteredIncidents.map((r) => ({
        District: r.district,
        'Municipality / City': r.municipality,
        'No. of Patients': num(r.patients),
        'Age (< 15 yrs)': num(r.ageUnder15),
        'Age (>= 15 yrs)': num(r.age15Plus),
        Male: num(r.male),
        Female: num(r.female),
        'Biting Animal - Dog': num(r.bitingDog),
        'Biting Animal - Cat': num(r.bitingCat),
        'Biting Animal - Others': num(r.bitingOthers),
        'Category I': num(r.category1),
        'Category II': num(r.category2),
        'Category III': num(r.category3),
        'Under Observation': num(r.underObservation)
    }));

    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Animal Incidents');
    XLSX.writeFile(wb, `PVO_Animal_Incidents_${sourceTag}_${dateStamp}.xlsx`);
}

/* ================= DATA LOADING HOOK (LIVE VS. HISTORICAL) ================= */
export async function loadSurveillanceData() {
    try {
        const payload = await fetchSurveillanceData({
            source: state.dataSource
        });

        state.vaccinationRecords = Array.isArray(payload?.vaccination)
            ? payload.vaccination
            : [];
        state.incidentRecords = Array.isArray(payload?.incidents)
            ? payload.incidents
            : [];

        applyFilters(true);
    } catch (error) {
        console.error('Failed to load PVO surveillance dataset:', error);
        state.vaccinationRecords = [];
        state.incidentRecords = [];
        applyFilters(true);
    }
}

document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.module-tab').forEach((tab) => {
        tab.addEventListener('click', () => switchModule(tab.dataset.module));
    });

    document.querySelectorAll('.toggle-pill').forEach((pill) => {
        pill.addEventListener('click', () => switchView(pill.dataset.view));
    });

    document.getElementById('caseSearch')?.addEventListener('input', (e) => {
        state.search = e.target.value.trim();
        applyFilters(true);
    });

    document.getElementById('districtFilter')?.addEventListener('change', (e) => {
        state.district = e.target.value;
        applyFilters(true);
    });

    document.getElementById('yearFilter')?.addEventListener('change', (e) => {
        state.year = e.target.value;
        applyFilters(true);
    });

    document.getElementById('quarterFilter')?.addEventListener('change', (e) => {
        state.quarter = e.target.value;
        applyFilters(true);
    });

    document.getElementById('dataSourceFilter')?.addEventListener('change', async (e) => {
        state.dataSource = e.target.value === 'historical' ? 'historical' : 'live';
        await loadSurveillanceData();
    });

    document.getElementById('excelBtn')?.addEventListener('click', exportActiveModuleToExcel);
    document.getElementById('printBtn')?.addEventListener('click', () => window.print());

    document.getElementById('logout-btn')?.addEventListener('click', async (e) => {
        e.preventDefault();
        if (confirm('Are you sure you want to log out?')) {
            try {
                await signOutPvoSession();
            } catch (err) {
                console.warn('Logout error:', err);
            }
            ['userUid', 'userEmail', 'userRole', 'userDesignation', 'userStatus'].forEach((k) =>
                localStorage.removeItem(k)
            );
            window.location.href = 'pvo-login.html';
        }
    });

    switchModule('vaccination');
    switchView('summary');
    loadSurveillanceData();
});