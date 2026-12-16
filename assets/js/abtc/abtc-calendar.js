// abtc-calendar.js - Dynamic PEP Calendar Engine (Conformed to 'patients')

import {
    collection,
    onSnapshot,
    query,
    where,
    doc,
    getDoc,
    updateDoc
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import { auth, db } from '../firebase/firebase-config.js';

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const DAY_DEFS = [
    { key: 'day0', label: 'Day 0', class: 'badge-day0' },
    { key: 'day3', label: 'Day 3', class: 'badge-day3' },
    { key: 'day7', label: 'Day 7', class: 'badge-day7' },
    { key: 'day14', label: 'Day 14', class: 'badge-day14' },
    { key: 'day28', label: 'Day 28', class: 'badge-day28' }
];

let currentDate = new Date();
let activeFacilityId = sessionStorage.getItem('activeFacilityId') || null;
let allDosesList = [];
let pendingAdministerTarget = null;

const $ = (id) => document.getElementById(id);
const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));

function getLocalTodayIso() {
    const td = new Date();
    const y = td.getFullYear();
    const m = String(td.getMonth() + 1).padStart(2, '0');
    const d = String(td.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function isDoseCompleted(completedDoses, def) {
    const normalizedLabel = def.label.replace(/\s+/g, '').toLowerCase();
    const normalizedKey = def.key.toLowerCase();
    return completedDoses.some((entry) => {
        const val = typeof entry === 'string'
            ? entry
            : entry?.doseLabel || entry?.doseKey || entry?.day || '';
        const clean = String(val).replace(/\s+/g, '').toLowerCase();
        return clean === normalizedLabel || clean === normalizedKey;
    });
}

function initCalendarSession() {
    const userRole = sessionStorage.getItem('activeDesignation') || 'Nurse';
    const activePersonnel = sessionStorage.getItem('activePersonnelName') || 'Duty Personnel';
    const profileContainer = $('profileInfoText');

    if (profileContainer) {
        profileContainer.innerHTML = `<strong>${esc(activePersonnel)}</strong><br><span>${esc(userRole)}</span>`;
    }

    if (activeFacilityId) {
        streamPatientSchedules(activeFacilityId);
    }
}

function streamPatientSchedules(facilityId) {
    const q = query(collection(db, 'patients'), where('facilityId', '==', facilityId));

    onSnapshot(q, (snapshot) => {
        allDosesList = [];

        snapshot.forEach((docSnap) => {
            const data = docSnap.data();
            if (data.isArchived === true) return;

            const patientName = data.fullName || data.name || 'Unknown Patient';
            const pepDates = data.pepScheduleDates || {};
            const completedDoses = Array.isArray(data.completedDoses) ? data.completedDoses : [];
            const defaultVaccine = data.vaccineName || data.vaccineBrand || '';

            DAY_DEFS.forEach((def) => {
                const targetDateIso = pepDates[def.key];
                if (!targetDateIso) return;

                allDosesList.push({
                    patientId: docSnap.id,
                    patientName,
                    doseLabel: def.label,
                    doseKey: def.key,
                    targetDateIso,
                    badgeClass: def.class,
                    isDone: isDoseCompleted(completedDoses, def),
                    defaultVaccine
                });
            });
        });

        renderCalendarGrid();
        renderUpcomingQueue();
    });
}

function renderCalendarGrid() {
    const calendarDaysGrid = $('calendarDaysGrid');
    const monthYearLabel = $('currentMonthYearLabel');
    if (!calendarDaysGrid || !monthYearLabel) return;

    calendarDaysGrid.innerHTML = '';

    const year = currentDate.getFullYear();
    const month = currentDate.getMonth();
    monthYearLabel.textContent = `${MONTH_NAMES[month]} ${year}`;

    const firstDayIndex = new Date(year, month, 1).getDay();
    const totalDaysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthDays = new Date(year, month, 0).getDate();
    const todayIso = getLocalTodayIso();

    for (let i = firstDayIndex; i > 0; i--) {
        const cell = document.createElement('div');
        cell.className = 'cal-day-cell other-month';
        cell.innerHTML = `<span class="cell-number">${prevMonthDays - i + 1}</span>`;
        calendarDaysGrid.appendChild(cell);
    }

    for (let day = 1; day <= totalDaysInMonth; day++) {
        const monthFormatted = String(month + 1).padStart(2, '0');
        const dayFormatted = String(day).padStart(2, '0');
        const dateIso = `${year}-${monthFormatted}-${dayFormatted}`;

        const cell = document.createElement('div');
        cell.className = 'cal-day-cell';
        if (dateIso === todayIso) cell.classList.add('today-cell');

        const matches = allDosesList.filter((d) => d.targetDateIso === dateIso);
        const eventsHtml = matches
            .map((item) => {
                const firstName = item.patientName.split(' ')[0];
                const doneClass = item.isDone ? ' is-done' : '';
                return `<div class="event-badge ${esc(item.badgeClass)}${doneClass}" title="${esc(item.patientName)} - ${esc(item.doseLabel)}">${esc(firstName)}: ${esc(item.doseLabel)}</div>`;
            })
            .join('');

        cell.innerHTML = `
            <span class="cell-number">${day}</span>
            <div class="cell-events">${eventsHtml}</div>
        `;

        cell.addEventListener('click', () => openDayDetailsModal(dateIso));
        calendarDaysGrid.appendChild(cell);
    }
}

function renderUpcomingQueue() {
    const upcomingDoseList = $('upcomingDoseList');
    if (!upcomingDoseList) return;

    upcomingDoseList.innerHTML = '';

    const queryText = ($('searchUpcomingInput')?.value || '').trim().toLowerCase();
    const todayIso = getLocalTodayIso();

    const upcoming = allDosesList
        .filter((d) => d.targetDateIso >= todayIso && !d.isDone)
        .filter((d) => d.patientName.toLowerCase().includes(queryText))
        .sort((a, b) => a.targetDateIso.localeCompare(b.targetDateIso))
        .slice(0, 10);

    if (upcoming.length === 0) {
        upcomingDoseList.innerHTML = `
            <div class="upcoming-loading-state">
                ${queryText ? `No doses found for "${esc(queryText)}"` : 'No pending doses scheduled.'}
            </div>
        `;
        return;
    }

    upcoming.forEach((item) => {
        const div = document.createElement('div');
        div.className = 'upcoming-item';
        div.innerHTML = `
            <span class="patient-name">${esc(item.patientName)}</span>
            <div class="dose-tag">
                <span><strong>${esc(item.doseLabel)}</strong></span>
                <span>${esc(item.targetDateIso)}</span>
            </div>
        `;
        div.addEventListener('click', () => openDayDetailsModal(item.targetDateIso));
        upcomingDoseList.appendChild(div);
    });
}

function closeDayModal() {
    $('dayDetailsModal')?.classList.remove('active');
}

function openDayDetailsModal(dateIso) {
    const dayDetailsModal = $('dayDetailsModal');
    const modalSelectedDateTitle = $('modalSelectedDateTitle');
    const modalDoseListBody = $('modalDoseListBody');
    if (!dayDetailsModal || !modalSelectedDateTitle || !modalDoseListBody) return;

    const [year, month, day] = dateIso.split('-').map(Number);
    const dateObj = new Date(year, month - 1, day);
    modalSelectedDateTitle.textContent = dateObj.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
    });

    const dayMatches = allDosesList.filter((d) => d.targetDateIso === dateIso);
    modalDoseListBody.innerHTML = '';

    if (dayMatches.length === 0) {
        modalDoseListBody.innerHTML = `
            <div class="modal-empty-state">
                <i class="fa-regular fa-calendar-xmark"></i>
                <h4>No Scheduled Doses</h4>
                <p>There are no patient vaccination appointments set for this date.</p>
            </div>
        `;
    } else {
        dayMatches.forEach((item) => {
            const card = document.createElement('div');
            card.className = `modal-dose-card ${item.isDone ? 'done' : ''}`;

            card.innerHTML = `
                <div class="modal-patient-info">
                    <span class="modal-patient-name">${esc(item.patientName)}</span>
                    <span class="modal-dose-badge">${esc(item.doseLabel)} Target</span>
                </div>
                <div>
                    ${item.isDone
                        ? `<span class="dose-done-label"><i class="fa-solid fa-check-circle"></i> Done</span>`
                        : `<button type="button" class="btn-mark-administered" data-id="${esc(item.patientId)}" data-name="${esc(item.patientName)}" data-dose="${esc(item.doseLabel)}" data-key="${esc(item.doseKey)}" data-vaccine="${esc(item.defaultVaccine)}">
                            <i class="fa-solid fa-syringe"></i> Administer Dose
                           </button>`
                    }
                </div>
            `;

            card.querySelector('.btn-mark-administered')?.addEventListener('click', (e) => {
                const btn = e.currentTarget;
                openConfirmDoseModal({
                    patientId: btn.dataset.id,
                    patientName: btn.dataset.name,
                    doseLabel: btn.dataset.dose,
                    doseKey: btn.dataset.key,
                    defaultVaccine: btn.dataset.vaccine || ''
                });
            });

            modalDoseListBody.appendChild(card);
        });
    }

    dayDetailsModal.classList.add('active');
}

function togglePurchasedFieldsState() {
    const wrap = $('patientPurchasedFieldsWrap');
    const vaccineInput = $('confirmVaccineName');
    const pharmacyInput = $('confirmPharmacyName');
    const isPurchased = Boolean($('radioPatientPurchased')?.checked);

    if (!wrap || !vaccineInput || !pharmacyInput) return;

    wrap.classList.toggle('is-active', isPurchased);
    wrap.setAttribute('aria-disabled', String(!isPurchased));
    vaccineInput.disabled = !isPurchased;
    pharmacyInput.disabled = !isPurchased;

    if (isPurchased) {
        vaccineInput.focus();
    } else {
        vaccineInput.value = '';
        pharmacyInput.value = '';
    }
}

function openConfirmDoseModal(target) {
    closeDayModal();
    pendingAdministerTarget = target;

    if ($('confirmPatientName')) $('confirmPatientName').textContent = target.patientName;
    if ($('confirmDoseDayLabel')) $('confirmDoseDayLabel').textContent = target.doseLabel;
    if ($('radioFacilityStock')) $('radioFacilityStock').checked = true;
    if ($('radioPatientPurchased')) $('radioPatientPurchased').checked = false;

    togglePurchasedFieldsState();
    $('confirmDoseModal')?.classList.add('active');
}

function closeConfirmDoseModal() {
    $('confirmDoseModal')?.classList.remove('active');
    pendingAdministerTarget = null;
}

async function handleConfirmDoseSubmit() {
    if (!pendingAdministerTarget) return;

    const { patientId, patientName, doseLabel, doseKey, defaultVaccine } = pendingAdministerTarget;
    const isPatientPurchased = Boolean($('radioPatientPurchased')?.checked);
    const pharmacyName = ($('confirmPharmacyName')?.value || '').trim();
    const enteredVaccineName = ($('confirmVaccineName')?.value || '').trim();

    if (isPatientPurchased && !enteredVaccineName) {
        alert('Please enter or select the administered vaccine / vial name for this patient-purchased dose.');
        $('confirmVaccineName')?.focus();
        return;
    }

    const resolvedVaccineName = isPatientPurchased
        ? enteredVaccineName
        : (sessionStorage.getItem('activeVaccineName') || defaultVaccine || 'Facility Stock Vaccine');

    try {
        const patientDocRef = doc(db, 'patients', patientId);
        const patientSnap = await getDoc(patientDocRef);

        if (!patientSnap.exists()) {
            alert('Patient record could not be found.');
            return;
        }

        const patientData = patientSnap.data();
        const completed = Array.isArray(patientData.completedDoses) ? [...patientData.completedDoses] : [];
        const history = Array.isArray(patientData.historyLogs) ? [...patientData.historyLogs] : [];
        const doseRecords = Array.isArray(patientData.doseRecords) ? [...patientData.doseRecords] : [];

        const activeStaff = sessionStorage.getItem('activePersonnelName') || 'Duty Personnel';
        const supplySource = isPatientPurchased ? 'Patient-Purchased' : 'Facility Stock';
        const sourceSummary = isPatientPurchased
            ? `Patient-Purchased (${resolvedVaccineName}${pharmacyName ? ` · ${pharmacyName}` : ''})`
            : `Facility Stock (${resolvedVaccineName})`;

        if (!completed.includes(doseLabel)) {
            completed.push(doseLabel);
        }

        doseRecords.push({
            doseKey: doseKey || doseLabel.toLowerCase().replace(/\s+/g, ''),
            doseLabel,
            vaccineName: resolvedVaccineName,
            vaccineBrand: resolvedVaccineName,
            supplySource,
            pharmacySource: isPatientPurchased ? pharmacyName : '',
            administeredBy: activeStaff,
            administeredAt: new Date().toISOString()
        });

        history.push({
            action: 'Dose Administered',
            timestamp: new Date().toISOString(),
            personnel: activeStaff,
            vaccineName: resolvedVaccineName,
            supplySource,
            pharmacySource: isPatientPurchased ? pharmacyName : '',
            details: `${doseLabel} administered using ${sourceSummary}.`
        });

        await updateDoc(patientDocRef, {
            completedDoses: completed,
            doseRecords,
            historyLogs: history,
            vaccineName: patientData.vaccineName || resolvedVaccineName
        });

        alert(`Success: ${doseLabel} for ${patientName} logged (${sourceSummary}).`);
        closeConfirmDoseModal();
    } catch (err) {
        console.error('Administration logging error:', err);
        alert('Failed to administer dose: ' + err.message);
    }
}

function bindEvents() {
    $('searchUpcomingInput')?.addEventListener('input', renderUpcomingQueue);

    $('closeDayModalBtn')?.addEventListener('click', closeDayModal);
    $('closeDayModalFooterBtn')?.addEventListener('click', closeDayModal);
    $('dayDetailsModal')?.addEventListener('click', (e) => {
        if (e.target === $('dayDetailsModal')) closeDayModal();
    });

    $('radioFacilityStock')?.addEventListener('change', togglePurchasedFieldsState);
    $('radioPatientPurchased')?.addEventListener('change', togglePurchasedFieldsState);

    $('closeConfirmModalBtn')?.addEventListener('click', closeConfirmDoseModal);
    $('cancelConfirmModalBtn')?.addEventListener('click', closeConfirmDoseModal);
    $('confirmDoseModal')?.addEventListener('click', (e) => {
        if (e.target === $('confirmDoseModal')) closeConfirmDoseModal();
    });

    $('btnAcquireVialTicket')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (!pendingAdministerTarget) return;

        const { patientName, doseLabel } = pendingAdministerTarget;
        sessionStorage.setItem('autoOpenRequisition', 'true');
        sessionStorage.setItem('reqTargetPatient', patientName);
        sessionStorage.setItem('reqRemarks', `Requisition for ${patientName} (${doseLabel}) dose administration`);
        window.location.href = 'abtc-inventory.html';
    });

    $('submitConfirmDoseBtn')?.addEventListener('click', handleConfirmDoseSubmit);

    $('prevMonthBtn')?.addEventListener('click', () => {
        currentDate.setMonth(currentDate.getMonth() - 1);
        renderCalendarGrid();
    });

    $('nextMonthBtn')?.addEventListener('click', () => {
        currentDate.setMonth(currentDate.getMonth() + 1);
        renderCalendarGrid();
    });

    $('todayMonthBtn')?.addEventListener('click', () => {
        currentDate = new Date();
        renderCalendarGrid();
    });

    $('logout-btn')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (confirm('Are you sure you want to exit your profile session on this tab?')) {
            sessionStorage.removeItem('activeDesignation');
            sessionStorage.removeItem('activePersonnelName');
            window.location.href = 'abtc-profiles.html';
        }
    });
}

bindEvents();
initCalendarSession();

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
            initCalendarSession();
        }
    });
}