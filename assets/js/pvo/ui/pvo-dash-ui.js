/* ==========================================================================
   CRIS PVO MODULE — DASHBOARD UI CONTROLLER (pvo-dash-ui.js)
   Handles PVO KPI Cards (Total Animal Incidents, Animal Population,
   Vaccination Coverage %, Animals Under Observation), PHO Outbreak Alert
   Banner, Surveillance Chart, Anonymized Incident Log, & Calendar.
   ========================================================================== */

import { auth } from '../../firebase/firebase-config.js';
import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';

import {
    waitForPvoAuthReady,
    fetchCurrentOfficerProfile,
    subscribeToLiveAnimalRegistry,
    subscribeToLivePvoPatients,
    subscribeToPvoOutbreakAlerts,
    acknowledgePvoOutbreakAlert,
    fetchCalendarEventsForMonth,
    getCalendarEvent,
    saveCalendarEvent,
    signOutPvoSession
} from '../db/pvo-dash-db.js';

let surveillanceChart = null;
let liveAnimalRecords = [];
let liveIncidentRecords = [];
let liveLogsCache = [];
let activeOutbreakAlerts = [];
let currentPvoOfficerName = 'PVO Surveillance Officer';
const availableSurveillanceYears = new Set();

let currentDate = new Date();
let selectedDateStr = '';
const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));

document.addEventListener('DOMContentLoaded', async () => {
    initAuthWatcher();
    initSurveillanceChart();
    initCalendarSystem();
    wireOutbreakAlertBanner();
    wireLogoutButton();

    await waitForPvoAuthReady();
    startRealtimeStreams();
});

function initAuthWatcher() {
    onAuthStateChanged(auth, async (user) => {
        const topProfileName = document.getElementById('topProfileName');
        const welcomeGreeting = document.getElementById('welcomeGreeting');

        if (!user) {
            if (topProfileName) topProfileName.textContent = 'Authorized Officer';
            if (welcomeGreeting) welcomeGreeting.textContent = 'Hello, Authorized Personnel';
            return;
        }

        const data = await fetchCurrentOfficerProfile(user.uid);
        let displayName = user.displayName || '';
        if (data) {
            const parts = [
                data.firstName,
                data.middleName ? `${data.middleName[0]}.` : '',
                data.lastName,
                data.suffix
            ].filter(Boolean);
            if (parts.length > 0) displayName = parts.join(' ');
        }
        if (!displayName) displayName = user.email ? user.email.split('@')[0] : 'Officer';

        currentPvoOfficerName = displayName;
        if (topProfileName) topProfileName.textContent = displayName;
        if (welcomeGreeting) welcomeGreeting.textContent = `Hello, ${displayName}`;
    });
}

function startRealtimeStreams() {
    subscribeToLiveAnimalRegistry((animals) => {
        liveAnimalRecords = animals;
        rebuildDashboardState();
    });

    subscribeToLivePvoPatients(({ liveIncidentsMetrics, liveIncidentLogs }) => {
        liveIncidentRecords = liveIncidentsMetrics;
        liveLogsCache = liveIncidentLogs;
        rebuildDashboardState();
        renderSurveillanceLogs();
    });

    subscribeToPvoOutbreakAlerts((alerts) => {
        activeOutbreakAlerts = alerts;
        renderOutbreakAlertBanner();
    });
}

function rebuildDashboardState() {
    availableSurveillanceYears.clear();

    liveIncidentRecords.forEach((r) => {
        if (r.year) availableSurveillanceYears.add(Number(r.year));
    });

    liveAnimalRecords.forEach((a) => {
        if (a.regYear) availableSurveillanceYears.add(Number(a.regYear));
        if (a.vaxYear) availableSurveillanceYears.add(Number(a.vaxYear));
    });

    populateFilters();
    updateStatistics();
    updateChartData();
}

function populateFilters() {
    const yearFilter = document.getElementById('yearFilter');
    if (!yearFilter) return;

    const prevVal = yearFilter.value;
    yearFilter.innerHTML = '<option value="all">All Years</option>';
    const sortedYears = Array.from(availableSurveillanceYears).sort((a, b) => b - a);
    sortedYears.forEach((yr) => {
        const opt = document.createElement('option');
        opt.value = String(yr);
        opt.textContent = String(yr);
        yearFilter.appendChild(opt);
    });

    if (prevVal && (prevVal === 'all' || sortedYears.map(String).includes(prevVal))) {
        yearFilter.value = prevVal;
    } else {
        yearFilter.value = 'all';
    }

    yearFilter.onchange = () => {
        updateStatistics();
        updateChartData();
    };
    const monthFilter = document.getElementById('monthFilter');
    if (monthFilter) {
        monthFilter.onchange = () => {
            updateStatistics();
            updateChartData();
        };
    }
}

function matchesYearMonth(year, month, selectedYear, selectedMonth) {
    if (selectedYear !== 'all' && String(year || '') !== String(selectedYear)) {
        return false;
    }
    if (selectedMonth !== 'all' && month !== parseInt(selectedMonth, 10)) {
        return false;
    }
    return true;
}

function updateStatistics() {
    const yearFilter = document.getElementById('yearFilter');
    const monthFilter = document.getElementById('monthFilter');
    const selectedYear = yearFilter ? yearFilter.value : 'all';
    const selectedMonth = monthFilter ? monthFilter.value : 'all';

    // 1. Live Animal Incidents & Animals Under Observation (from `patients`)
    let totalIncidents = 0;
    let totalObserved = 0;

    liveIncidentRecords.forEach((rec) => {
        if (!matchesYearMonth(rec.year, rec.month, selectedYear, selectedMonth)) return;
        totalIncidents += rec.incidents || 0;
        totalObserved += rec.observed || 0;
    });

    // 2. Live Animal Population & Vaccination Coverage % (from `animal_owners`)
    let totalAnimalPop = 0;
    let totalVaccinated = 0;
    let dogCount = 0;
    let catCount = 0;

    liveAnimalRecords.forEach((pet) => {
        if (matchesYearMonth(pet.regYear, pet.regMonth, selectedYear, selectedMonth)) {
            totalAnimalPop += 1;
            if (pet.species === 'dog') dogCount += 1;
            else if (pet.species === 'cat') catCount += 1;
        }

        if (
            pet.isVaccinated &&
            matchesYearMonth(pet.vaxYear, pet.vaxMonth, selectedYear, selectedMonth)
        ) {
            totalVaccinated += 1;
        }
    });

    const coverageRate =
        totalAnimalPop > 0 ? ((totalVaccinated / totalAnimalPop) * 100).toFixed(2) : '0.00';

    const totalIncidentsElem = document.getElementById('totalBiteCases');
    const populationElem = document.getElementById('animalPopulationTotal');
    const popBadgeElem = document.getElementById('animalPopBreakdownBadge');
    const coverageElem = document.getElementById('vaccinationCoverage');
    const vacBadgeElem = document.getElementById('vaccinationCountBadge');
    const observedElem = document.getElementById('animalsObserved');

    if (totalIncidentsElem) totalIncidentsElem.textContent = totalIncidents.toLocaleString();
    if (populationElem) populationElem.textContent = totalAnimalPop.toLocaleString();
    if (popBadgeElem) {
        popBadgeElem.textContent = `${dogCount.toLocaleString()} Dogs • ${catCount.toLocaleString()} Cats`;
    }
    if (coverageElem) coverageElem.textContent = `${coverageRate}%`;
    if (vacBadgeElem) {
        vacBadgeElem.textContent = `${totalVaccinated.toLocaleString()} Vaccinated (Target: 70%)`;
    }
    if (observedElem) observedElem.textContent = totalObserved.toLocaleString();
}

/* ==========================================================================
   PHO-CONFIRMED HUMAN RABIES OUTBREAK ALERT BANNER
   ========================================================================== */

function renderOutbreakAlertBanner() {
    const banner = document.getElementById('pvoOutbreakAlertBanner');
    const countEl = document.getElementById('pvoOutbreakAlertCount');
    const detailsEl = document.getElementById('pvoOutbreakAlertDetails');
    const ackBtn = document.getElementById('btnAcknowledgePvoAlert');

    if (!banner) return;

    if (activeOutbreakAlerts.length === 0) {
        banner.style.display = 'none';
        return;
    }

    banner.style.display = 'flex';
    if (countEl) countEl.textContent = String(activeOutbreakAlerts.length);
    const latest = activeOutbreakAlerts[0];
    if (detailsEl) {
        detailsEl.textContent = `PHO-Confirmed Rabies Fatality in Brgy. ${latest.barangay || 'N/A'}, ${latest.municipality || 'Iloilo'} (${latest.animalType || 'Animal'} exposure • CIF: ${latest.cifRefNo || 'N/A'}) — Initiate trace-back & ring vaccination.`;
    }
    if (ackBtn) {
        ackBtn.dataset.alertId = latest.id;
    }
}

function wireOutbreakAlertBanner() {
    document
        .getElementById('btnAcknowledgePvoAlert')
        ?.addEventListener('click', async (e) => {
            const alertId = e.currentTarget.dataset.alertId;
            if (!alertId) return;
            if (
                !confirm(
                    'Acknowledge this PHO Rabies Outbreak Alert and log dispatch of PVO field trace-back team?'
                )
            ) {
                return;
            }
            try {
                await acknowledgePvoOutbreakAlert(alertId, currentPvoOfficerName);
                alert('Alert acknowledged. Field response logged.');
            } catch (err) {
                alert('Failed to acknowledge alert: ' + err.message);
            }
        });
}

/* ==========================================================================
   CHART & SURVEILLANCE LOGS
   ========================================================================== */

function initSurveillanceChart() {
    const ctx = document.getElementById('pvoSurveillanceChart')?.getContext('2d');
    if (!ctx || typeof Chart === 'undefined') return;

    surveillanceChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: shortMonths,
            datasets: [
                {
                    label: 'Animal Bite Incidents',
                    data: new Array(12).fill(0),
                    borderColor: '#e65100',
                    backgroundColor: 'rgba(230, 81, 0, 0.08)',
                    borderWidth: 3,
                    fill: true,
                    tension: 0.35,
                    pointRadius: 4,
                    pointBackgroundColor: '#e65100'
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                x: { grid: { display: false } },
                y: { beginAtZero: true, grid: { color: '#f0f0f0' } }
            }
        }
    });

    document.getElementById('chartMetricSelect')?.addEventListener('change', updateChartData);
}

function updateChartData() {
    if (!surveillanceChart) return;
    const yearFilter = document.getElementById('yearFilter');
    const metricSelect = document.getElementById('chartMetricSelect');
    const selectedYear = yearFilter ? yearFilter.value : 'all';
    const selectedMetric = metricSelect ? metricSelect.value : 'incidents';

    const monthlyAggregation = new Array(12).fill(0);

    if (selectedMetric === 'vaccinations') {
        surveillanceChart.data.datasets[0].label = 'Animals Vaccinated';
        liveAnimalRecords.forEach((pet) => {
            if (!pet.isVaccinated) return;
            if (selectedYear !== 'all' && String(pet.vaxYear || '') !== String(selectedYear)) {
                return;
            }
            if (pet.vaxMonth !== null && pet.vaxMonth >= 0 && pet.vaxMonth < 12) {
                monthlyAggregation[pet.vaxMonth] += 1;
            }
        });
    } else if (selectedMetric === 'observed') {
        surveillanceChart.data.datasets[0].label = 'Animals Under Observation';
        liveIncidentRecords.forEach((rec) => {
            if (selectedYear !== 'all' && String(rec.year || '') !== String(selectedYear)) {
                return;
            }
            if (rec.month !== null && rec.month >= 0 && rec.month < 12) {
                monthlyAggregation[rec.month] += rec.observed || 0;
            }
        });
    } else {
        surveillanceChart.data.datasets[0].label = 'Animal Bite Incidents';
        liveIncidentRecords.forEach((rec) => {
            if (selectedYear !== 'all' && String(rec.year || '') !== String(selectedYear)) {
                return;
            }
            if (rec.month !== null && rec.month >= 0 && rec.month < 12) {
                monthlyAggregation[rec.month] += rec.incidents || 0;
            }
        });
    }

    surveillanceChart.data.datasets[0].data = monthlyAggregation;
    surveillanceChart.update();
}

function renderSurveillanceLogs() {
    const tableBody = document.querySelector('.surveillance-table tbody, #incidentLogTableBody');
    if (!tableBody) return;

    if (!liveLogsCache.length) {
        tableBody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 20px; color: #7E8B9B;">No recent animal incident records reported.</td></tr>`;
        return;
    }

    tableBody.innerHTML = liveLogsCache
        .map(
            (data) => `
            <tr>
                <td>${esc(data.incidentDate || '—')}</td>
                <td>${esc(data.municipality || '—')}</td>
                <td>${esc(data.animalSpecies || 'Unknown')}</td>
                <td><span class="badge badge-cat2">${esc(data.exposureCategory || 'Category II')}</span></td>
                <td><span class="badge ${data.isUnderObservation ? 'badge-cleared' : ''}">${esc(data.status)}</span></td>
            </tr>
        `
        )
        .join('');
}

/* ==========================================================================
   CALENDAR & LOGOUT
   ========================================================================== */

function initCalendarSystem() {
    renderCalendar();
    document.getElementById('prevMonth')?.addEventListener('click', () => {
        currentDate.setMonth(currentDate.getMonth() - 1);
        renderCalendar();
    });
    document.getElementById('nextMonth')?.addEventListener('click', () => {
        currentDate.setMonth(currentDate.getMonth() + 1);
        renderCalendar();
    });
    document.getElementById('saveEventBtn')?.addEventListener('click', async () => {
        const text = document.getElementById('eventInput')?.value.trim() || '';
        if (!selectedDateStr) return;
        await saveCalendarEvent(selectedDateStr, text);
        alert('Announcement saved successfully!');
        renderCalendar();
    });
}

async function renderCalendar() {
    const monthYear = document.getElementById('monthYear');
    const calendarGrid = document.getElementById('calendarGrid');
    if (!monthYear || !calendarGrid) return;

    calendarGrid.innerHTML = '';
    const year = currentDate.getFullYear();
    const month = currentDate.getMonth();

    monthYear.textContent = currentDate.toLocaleString('default', {
        month: 'long',
        year: 'numeric'
    });
    const firstDay = new Date(year, month, 1).getDay();
    const lastDate = new Date(year, month + 1, 0).getDate();

    const startStr = `${year}-${String(month + 1).padStart(2, '0')}-01`;
    const endStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(lastDate).padStart(2, '0')}`;
    const activeEvents = await fetchCalendarEventsForMonth(startStr, endStr);

    for (let i = 0; i < firstDay; i++) {
        const empty = document.createElement('div');
        empty.classList.add('calendar-date', 'empty');
        calendarGrid.appendChild(empty);
    }

    for (let day = 1; day <= lastDate; day++) {
        const dateCell = document.createElement('div');
        dateCell.classList.add('calendar-date');
        dateCell.textContent = day;
        const formattedStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

        if (activeEvents.has(formattedStr)) dateCell.classList.add('has-event');

        dateCell.addEventListener('click', async () => {
            document
                .querySelectorAll('.calendar-date')
                .forEach((d) => d.classList.remove('selected'));
            dateCell.classList.add('selected');
            selectedDateStr = formattedStr;

            const selectedLabel = document.getElementById('selectedDate');
            if (selectedLabel) {
                selectedLabel.textContent = new Date(year, month, day).toLocaleDateString('en-US', {
                    weekday: 'long',
                    month: 'long',
                    day: 'numeric',
                    year: 'numeric'
                });
            }

            const input = document.getElementById('eventInput');
            if (input) input.value = await getCalendarEvent(formattedStr);
        });
        calendarGrid.appendChild(dateCell);
    }
}

function wireLogoutButton() {
    document.getElementById('logout-btn')?.addEventListener('click', async (e) => {
        e.preventDefault();
        if (confirm('Are you sure you want to log out?')) {
            try {
                await signOutPvoSession();
            } catch (err) {
                console.warn('Logout warning:', err);
            }
            ['userUid', 'userEmail', 'userRole', 'userDesignation', 'userStatus'].forEach((k) =>
                localStorage.removeItem(k)
            );
            window.location.href = 'pvo-login.html';
        }
    });
}