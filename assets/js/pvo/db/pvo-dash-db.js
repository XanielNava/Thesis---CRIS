/* ==========================================================================
   CRIS PVO MODULE — DASHBOARD DATABASE SERVICE (pvo-dash-db.js)
   Connects PVO Dashboard KPIs, Charts, and Incident Logs directly to live
   `animal_owners` (Population & Vaccination Coverage) and `patients`
   (Anonymized Animal Incidents & 14-Day Animal Observation Status).
   ========================================================================== */

import { auth, db } from '../../firebase/firebase-config.js';
import { onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
    collection,
    doc,
    getDoc,
    getDocs,
    setDoc,
    updateDoc,
    query,
    where,
    onSnapshot
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function waitForPvoAuthReady() {
    if (!auth) return Promise.resolve(null);
    if (auth.currentUser) return Promise.resolve(auth.currentUser);

    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve(auth.currentUser || null);
            }
        }, 2500);

        const unsub = onAuthStateChanged(auth, (user) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                unsub();
                resolve(user);
            }
        });
    });
}

export async function fetchCurrentOfficerProfile(uid) {
    try {
        const pvoSnap = await getDoc(doc(db, 'pvo-users', uid));
        if (pvoSnap.exists()) return pvoSnap.data();

        const userDocRef = doc(db, 'users', uid);
        const snap = await getDoc(userDocRef);
        return snap.exists() ? snap.data() : null;
    } catch (err) {
        console.warn('PVO officer profile lookup skipped:', err);
        return null;
    }
}

function extractDateParts(rawDate, fallbackData = {}) {
    let year = null;
    let month = null;

    if (fallbackData.year && !isNaN(Number(fallbackData.year))) {
        year = Number(fallbackData.year);
    }
    if (
        fallbackData.month !== undefined &&
        fallbackData.month !== null &&
        !isNaN(Number(fallbackData.month))
    ) {
        const m = Number(fallbackData.month);
        month = m >= 1 && m <= 12 ? m - 1 : m >= 0 && m <= 11 ? m : null;
    }

    if (rawDate && rawDate !== 'N/A') {
        const dt =
            typeof rawDate.toDate === 'function'
                ? rawDate.toDate()
                : typeof rawDate.seconds === 'number'
                ? new Date(rawDate.seconds * 1000)
                : new Date(rawDate);

        if (!isNaN(dt.getTime())) {
            if (!year) year = dt.getFullYear();
            if (month === null) month = dt.getMonth();
        }
    }

    if ((!year || month === null) && Array.isArray(fallbackData.rawData)) {
        for (let i = 0; i < fallbackData.rawData.length; i++) {
            const item = String(fallbackData.rawData[i]).trim();
            if (!year && /^(20\d\d)$/.test(item)) year = Number(item);
            if (month === null) {
                const mIdx = shortMonths.findIndex(
                    (sm) => sm.toLowerCase() === item.substring(0, 3).toLowerCase()
                );
                if (mIdx !== -1) month = mIdx;
            }
        }
    }

    return { year, month };
}

/**
 * Streams live `animal_owners` records to compute accurate Animal Population
 * and Rabies Vaccination Coverage (%) matching the PVO Animal Registry &
 * Surveillance module.
 */
export function subscribeToLiveAnimalRegistry(onUpdate) {
    return onSnapshot(
        collection(db, 'animal_owners'),
        (snapshot) => {
            const animalRecords = [];

            snapshot.forEach((docSnap) => {
                const data = docSnap.data() || {};
                const ownerDate = data.createdAt || data.updatedAt;
                const animals = Array.isArray(data.animals) ? data.animals : [];

                animals.forEach((pet) => {
                    if (!pet || typeof pet !== 'object') return;

                    const species = String(pet.species || pet.animalType || 'Other')
                        .trim()
                        .toLowerCase();
                    const status = String(pet.status || '').trim().toLowerCase();
                    const lastVax = String(pet.lastVax || '').trim();
                    const isVaccinated =
                        status === 'vaccinated' ||
                        (lastVax !== '' && lastVax.toUpperCase() !== 'N/A');

                    // Use vaccination date when available for vaccination trend accuracy,
                    // falling back to owner registration timestamp
                    const regParts = extractDateParts(ownerDate, data);
                    const vaxParts = isVaccinated
                        ? extractDateParts(lastVax !== 'N/A' ? lastVax : ownerDate, data)
                        : regParts;

                    animalRecords.push({
                        species,
                        isVaccinated,
                        regYear: regParts.year,
                        regMonth: regParts.month,
                        vaxYear: vaxParts.year,
                        vaxMonth: vaxParts.month
                    });
                });
            });

            onUpdate(animalRecords);
        },
        (err) => {
            console.error('PVO live animal registry stream error:', err);
            onUpdate([]);
        }
    );
}

/**
 * Determines whether a patient record's biting animal is currently under
 * the 14-day observation protocol based on ITR `physicianOrders.observeAnimal`
 * and `exposure.animalStatus` / `animalStatus`.
 */
function classifyAnimalObservation(data) {
    const orders = data.physicianOrders || {};
    const rawStatus = String(
        data.exposure?.animalStatus || data.animalStatus || ''
    )
        .trim()
        .toLowerCase();

    const isCleared =
        rawStatus.includes('clear') ||
        rawStatus.includes('healthy after') ||
        rawStatus.includes('completed');

    if (isCleared) {
        return { isUnderObservation: false, label: 'Cleared Observation' };
    }

    const isDeadOrLost =
        rawStatus.includes('dead') ||
        rawStatus.includes('died') ||
        rawStatus.includes('killed') ||
        rawStatus.includes('stray') ||
        rawStatus.includes('unknown') ||
        rawStatus.includes('missing') ||
        rawStatus.includes('escaped');

    const hasObserveOrder = Boolean(orders.observeAnimal);
    const hasActiveObsStatus =
        rawStatus.includes('observ') ||
        rawStatus.includes('alive') ||
        rawStatus.includes('caged') ||
        rawStatus.includes('leashed') ||
        rawStatus.includes('confined') ||
        rawStatus.includes('quarantine');

    if (hasObserveOrder || hasActiveObsStatus) {
        return { isUnderObservation: true, label: 'Under 14-Day Observation' };
    }

    if (isDeadOrLost) {
        return {
            isUnderObservation: false,
            label: rawStatus.includes('dead') || rawStatus.includes('died') || rawStatus.includes('killed')
                ? 'Animal Dead / Killed'
                : 'Stray / Untraced'
        };
    }

    return { isUnderObservation: false, label: 'Pending Follow-Up' };
}

/**
 * Streams active `patients` records in real time for PVO Animal Incidents,
 * Animals Under Observation, and the anonymized incident log.
 */
export function subscribeToLivePvoPatients(onUpdate) {
    return onSnapshot(
        collection(db, 'patients'),
        (snapshot) => {
            const liveIncidentsMetrics = [];
            const liveIncidentLogs = [];

            snapshot.forEach((docSnap) => {
                const data = docSnap.data() || {};
                const statusLower = String(data.status || '').toLowerCase();

                // Skip unclaimed mobile QR pre-fills still waiting for ABTC intake
                if (
                    data.claimedByAbtc === false ||
                    data.abtcClaimed === false ||
                    statusLower.includes('pending abtc')
                ) {
                    return;
                }

                const rawDate =
                    data.exposure?.date ||
                    data.exposureDate ||
                    data.consultDateTime ||
                    data.createdAt;
                const { year, month } = extractDateParts(rawDate, data);

                const observation = classifyAnimalObservation(data);
                const catCode = String(
                    data.exposure?.category ||
                        data.exposureCategory ||
                        data.classification ||
                        'Category II'
                );

                liveIncidentsMetrics.push({
                    year,
                    month,
                    incidents: 1,
                    observed: observation.isUnderObservation ? 1 : 0,
                    category: catCode
                });

                const incidentDate =
                    data.exposure?.date ||
                    data.exposureDate ||
                    (data.consultDateTime ? String(data.consultDateTime).split('T')[0] : '—');
                const municipality =
                    data.exposure?.municipality ||
                    data.incidentMunicipality ||
                    data.address?.cityMunicipality ||
                    data.municipality ||
                    'Iloilo';

                liveIncidentLogs.push({
                    id: docSnap.id,
                    incidentDate,
                    municipality,
                    animalSpecies: data.exposure?.animalType || data.animalType || 'Unknown',
                    exposureCategory: catCode.startsWith('Category') ? catCode : `Category ${catCode}`,
                    isUnderObservation: observation.isUnderObservation,
                    status: observation.label
                });
            });

            liveIncidentLogs.sort((a, b) =>
                String(b.incidentDate).localeCompare(String(a.incidentDate))
            );
            onUpdate({
                liveIncidentsMetrics,
                liveIncidentLogs: liveIncidentLogs.slice(0, 10)
            });
        },
        (err) => {
            console.error('PVO live patients stream error:', err);
            onUpdate({ liveIncidentsMetrics: [], liveIncidentLogs: [] });
        }
    );
}

/**
 * Streams active PHO-confirmed human rabies outbreak alerts dispatched to PVO
 * (`rabies_alerts` where `targetAgency == 'PVO'` and `status == 'Active'`).
 */
export function subscribeToPvoOutbreakAlerts(onAlertsUpdate) {
    const q = query(
        collection(db, 'rabies_alerts'),
        where('targetAgency', '==', 'PVO'),
        where('status', '==', 'Active')
    );

    return onSnapshot(
        q,
        (snapshot) => {
            const alerts = [];
            snapshot.forEach((docSnap) => {
                alerts.push({ id: docSnap.id, ...docSnap.data() });
            });
            onAlertsUpdate(alerts);
        },
        (err) => {
            console.warn('PVO outbreak alerts stream skipped:', err);
            onAlertsUpdate([]);
        }
    );
}

export async function acknowledgePvoOutbreakAlert(alertId, officerName) {
    await updateDoc(doc(db, 'rabies_alerts', alertId), {
        status: 'Acknowledged',
        acknowledgedByPvo: officerName || 'PVO Officer',
        acknowledgedAt: new Date().toISOString()
    });
}

export async function fetchCalendarEventsForMonth(startStr, endStr) {
    const q = query(
        collection(db, 'calendar-events'),
        where('date', '>=', startStr),
        where('date', '<=', endStr)
    );
    const snap = await getDocs(q);
    const dates = new Set();
    snap.forEach((d) => dates.add(d.data().date));
    return dates;
}

export async function getCalendarEvent(dateStr) {
    const snap = await getDoc(doc(db, 'calendar-events', dateStr));
    return snap.exists() ? snap.data().description || '' : '';
}

export async function saveCalendarEvent(dateStr, description) {
    await setDoc(
        doc(db, 'calendar-events', dateStr),
        {
            category: 'PVO Announcement',
            date: dateStr,
            description,
            updatedAt: new Date().toISOString()
        },
        { merge: true }
    );
}

export async function signOutPvoSession() {
    if (auth) {
        await signOut(auth);
    }
}