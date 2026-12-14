import {
    collection,
    onSnapshot,
    query,
    where,
    getDocs,
    doc,
    getDoc,
    deleteDoc,
    updateDoc,
    serverTimestamp,
    arrayUnion
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { auth, db } from '../../firebase/firebase-config.js';

export const ARCHIVE_WINDOW_DAYS = 30;
export const ARCHIVE_WINDOW_MS = ARCHIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000;

const FACILITY_STOP_WORDS = new Set(['OF', 'THE', 'AND', 'IN', 'AT', 'FOR']);
const FACILITY_OWNER_FIELDS = ['applicantUid', 'ownerUid', 'adminUid'];

/**
 * Derives an uppercase acronym or code from a facility name.
 * Example: "Western Visayas Medical Center" -> "WVMC"
 */
export function deriveFacilityCode(facilityName = '') {
    const words = String(facilityName)
        .toUpperCase()
        .replace(/[^A-Z0-9\s]/g, '')
        .split(/\s+/)
        .filter((word) => word && !FACILITY_STOP_WORDS.has(word));

    if (words.length === 0) return 'ABTC';
    if (words.length === 1) return words[0].slice(0, 6);
    return words.map((word) => word[0]).join('');
}

export function toEpochMs(value) {
    if (!value) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
        const parsed = Date.parse(value);
        return Number.isNaN(parsed) ? null : parsed;
    }
    if (typeof value === 'object') {
        if (typeof value.toMillis === 'function') return value.toMillis();
        if (typeof value.seconds === 'number') return value.seconds * 1000;
    }
    return null;
}

export function getArchiveRemainingDays(archiveExpiresAt, nowMs = Date.now()) {
    const expiresMs = toEpochMs(archiveExpiresAt);
    if (!expiresMs) return null;
    const diffMs = expiresMs - nowMs;
    if (diffMs <= 0) return 0;
    return Math.ceil(diffMs / (24 * 60 * 60 * 1000));
}

export function isArchiveExpired(archiveExpiresAt, nowMs = Date.now()) {
    const expiresMs = toEpochMs(archiveExpiresAt);
    return expiresMs !== null && nowMs >= expiresMs;
}

function cacheFacilitySession(facilityId, facilityName, explicitAcronym = '') {
    const resolvedName = facilityName || 'ABTC FACILITY';
    const resolvedAcronym = (
        explicitAcronym ||
        sessionStorage.getItem('activeFacilityAcronym') ||
        sessionStorage.getItem('activeFacilityCode') ||
        deriveFacilityCode(resolvedName)
    ).toUpperCase();

    if (facilityId) sessionStorage.setItem('activeFacilityId', facilityId);
    if (facilityName) sessionStorage.setItem('activeFacilityName', facilityName);
    if (resolvedAcronym) {
        sessionStorage.setItem('activeFacilityAcronym', resolvedAcronym);
        sessionStorage.setItem('activeFacilityCode', resolvedAcronym);
    }

    return {
        facilityId: facilityId || null,
        facilityAcronym: resolvedAcronym,
        facilityCode: resolvedAcronym,
        facilityName: resolvedName
    };
}

function getFacilityAcronymFromDoc(data = {}, fallback = '') {
    return data.facilityAcronym || data.facilityCode || data.acronym || fallback;
}

/**
 * Resolves the active Firestore `facilities` document ID, acronym, and name
 * for the signed-in ABTC user.
 */
export function resolveActiveFacilitySession(onResolved) {
    const finish = (facilityId, facilityName, explicitAcronym = '') => {
        onResolved(cacheFacilitySession(facilityId, facilityName, explicitAcronym));
    };

    const cachedId = sessionStorage.getItem('activeFacilityId') || null;
    const cachedName = sessionStorage.getItem('activeFacilityName') || '';
    const cachedAcronym =
        sessionStorage.getItem('activeFacilityAcronym') ||
        sessionStorage.getItem('activeFacilityCode') ||
        '';

    if (!auth) {
        finish(cachedId, cachedName, cachedAcronym);
        return;
    }

    onAuthStateChanged(auth, async (user) => {
        const currentId = sessionStorage.getItem('activeFacilityId') || cachedId;
        const currentName = sessionStorage.getItem('activeFacilityName') || cachedName;
        const currentAcronym =
            sessionStorage.getItem('activeFacilityAcronym') ||
            sessionStorage.getItem('activeFacilityCode') ||
            cachedAcronym;

        if (currentId) {
            try {
                const directSnap = await getDoc(doc(db, 'facilities', currentId));
                if (directSnap.exists()) {
                    const data = directSnap.data();
                    finish(
                        directSnap.id,
                        data.facilityName || currentName,
                        getFacilityAcronymFromDoc(data, currentAcronym)
                    );
                    return;
                }
            } catch (err) {
                console.warn('Cached facility verification skipped:', err);
            }
        }

        if (!user) {
            finish(currentId, currentName, currentAcronym);
            return;
        }

        try {
            const staffSnap = await getDoc(doc(db, 'abtc_personnel', user.uid));
            if (staffSnap.exists() && staffSnap.data().facilityId) {
                const facSnap = await getDoc(doc(db, 'facilities', staffSnap.data().facilityId));
                if (facSnap.exists()) {
                    const data = facSnap.data();
                    finish(
                        facSnap.id,
                        data.facilityName || currentName,
                        getFacilityAcronymFromDoc(data, currentAcronym)
                    );
                    return;
                }
            }
        } catch (err) {
            console.warn('abtc_personnel lookup skipped:', err);
        }

        for (const fieldName of FACILITY_OWNER_FIELDS) {
            try {
                const q = query(collection(db, 'facilities'), where(fieldName, '==', user.uid));
                const querySnap = await getDocs(q);
                if (!querySnap.empty) {
                    const facDoc = querySnap.docs[0];
                    const data = facDoc.data();
                    finish(
                        facDoc.id,
                        data.facilityName || currentName,
                        getFacilityAcronymFromDoc(data, currentAcronym)
                    );
                    return;
                }
            } catch (err) {
                console.warn(`facilities.${fieldName} lookup skipped:`, err);
            }
        }

        try {
            const uidFacSnap = await getDoc(doc(db, 'facilities', user.uid));
            if (uidFacSnap.exists()) {
                const data = uidFacSnap.data();
                finish(
                    uidFacSnap.id,
                    data.facilityName || currentName,
                    getFacilityAcronymFromDoc(data, currentAcronym)
                );
                return;
            }
        } catch (err) {
            console.warn('Direct UID facility check skipped:', err);
        }

        finish(currentId || user.uid, currentName || 'ABTC FACILITY', currentAcronym);
    });
}

/**
 * Fetches and caches the facility name and acronym from `facilities/{facilityId}`.
 */
export async function fetchFacilityName(facilityId) {
    const cachedName = sessionStorage.getItem('activeFacilityName');
    if (cachedName) return cachedName;
    if (!facilityId) return 'ABTC FACILITY';

    try {
        const snap = await getDoc(doc(db, 'facilities', facilityId));
        if (snap.exists()) {
            const data = snap.data();
            const resolvedName = data.facilityName || 'ABTC FACILITY';
            sessionStorage.setItem('activeFacilityName', resolvedName);

            const acronym = getFacilityAcronymFromDoc(data, '');
            if (acronym) {
                const upper = String(acronym).toUpperCase();
                sessionStorage.setItem('activeFacilityAcronym', upper);
                sessionStorage.setItem('activeFacilityCode', upper);
            }
            return resolvedName;
        }
    } catch (err) {
        console.warn('Facility name read bypassed:', err);
    }

    return 'ABTC FACILITY';
}

function normalizePatientDoc(docSnap) {
    const data = docSnap.data();
    const statusLower = String(data.status || '').toLowerCase();
    const isPending =
        data.claimedByAbtc === false ||
        data.abtcClaimed === false ||
        statusLower.includes('pending');

    const patientObj = data.patient || data.patientInfo || {};
    const animalObj = data.animal || {};
    const exposureObj = data.exposure || data.initialExposure || {};

    const firstName = data.firstName || patientObj.firstName || '';
    const lastName = data.lastName || patientObj.lastName || '';
    const middleName = data.middleName || patientObj.middleName || '';
    const suffix = data.suffix || patientObj.suffix || '';

    let fullName = data.fullName || data.name || patientObj.fullName || '';
    if (!fullName && (firstName || lastName)) {
        const givenPart = [firstName, middleName, suffix].filter(Boolean).join(' ');
        fullName = [lastName, givenPart].filter(Boolean).join(', ');
    }

    const pAddrObj =
        data.patientAddress && typeof data.patientAddress === 'object' ? data.patientAddress : null;
    const street = pAddrObj?.houseStreet || data.address?.houseStreet || patientObj.streetAddress || '';
    const patientBarangay =
        pAddrObj?.barangay || data.address?.barangay || patientObj.barangay || '';
    const patientMunicipality =
        pAddrObj?.cityMunicipality || data.address?.cityMunicipality || patientObj.municipality || '';
    const patientProvince =
        pAddrObj?.province || data.address?.province || patientObj.province || '';

    const incidentBarangay =
        exposureObj.barangay || data.incidentBarangay || data.barangay || patientBarangay;
    const incidentMunicipality =
        exposureObj.municipality || data.incidentMunicipality || data.municipality || patientMunicipality;
    const incidentProvince =
        exposureObj.province || data.incidentProvince || data.province || patientProvince;
    const incidentPlace = exposureObj.place || exposureObj.landmark || data.incidentPlace || '';

    const incidentAddress =
        data.incidentAddress ||
        exposureObj.incidentAddress ||
        [incidentPlace, incidentBarangay, incidentMunicipality, incidentProvince]
            .filter(Boolean)
            .join(', ');

    const fullAddress =
        pAddrObj?.fullAddress ||
        (typeof data.address === 'string' ? data.address : '') ||
        [street, patientBarangay, patientMunicipality, patientProvince].filter(Boolean).join(', ') ||
        data.address?.fullAddress ||
        '';

    const animalType =
        data.animalType || animalObj.species || animalObj.type || exposureObj.animalType || '';
    const animalStatus =
        data.animalStatus || animalObj.ownership || data.animalCaged || 'Unknown';
    const normalizedAcronym = String(getFacilityAcronymFromDoc(data, ''))
        .toUpperCase()
        .trim();

    return {
        id: docSnap.id,
        sourceCollection: 'patients',
        isPending,
        isArchived: Boolean(data.isArchived),
        archivedAt: data.archivedAt || null,
        archiveExpiresAt: data.archiveExpiresAt ?? null,
        archivedBy: data.archivedBy || '',
        ...data,
        facilityId: String(data.facilityId || data.facility?.id || '').trim(),
        facilityAcronym: normalizedAcronym,
        facilityCode: normalizedAcronym,
        firstName,
        lastName,
        middleName,
        suffix,
        fullName: fullName || 'Unknown Patient',
        birthday: data.birthday || patientObj.dateOfBirth || '',
        age: data.age ?? patientObj.age ?? data.ageYears ?? '',
        sex: data.sex || patientObj.sex || 'Male',
        civilStatus: data.civilStatus || patientObj.civilStatus || '',
        contactNo:
            data.contactNo ||
            data.mobileNumber ||
            patientObj.mobileNumber ||
            patientObj.contactNo ||
            patientObj.contactNumber ||
            '',
        emailAddress: data.emailAddress || patientObj.emailAddress || '',
        parentName:
            data.parentName || patientObj.fatherOrMotherName || patientObj.guardianName || '',
        spouseName: data.spouseName || patientObj.husbandOrWife || '',
        barangay: incidentBarangay,
        municipality: incidentMunicipality,
        province: incidentProvince,
        incidentBarangay,
        incidentMunicipality,
        incidentProvince,
        incidentAddress,
        patientAddress: {
            houseStreet: street,
            barangay: patientBarangay,
            cityMunicipality: patientMunicipality,
            province: patientProvince,
            fullAddress
        },
        address: {
            houseStreet: street,
            barangay: incidentBarangay,
            cityMunicipality: incidentMunicipality,
            province: incidentProvince,
            fullAddress: incidentAddress || fullAddress
        },
        animalType,
        animalStatus,
        animalCaged: animalStatus,
        exposureType: data.exposureType || (animalType ? `${animalType} Exposure` : 'N/A'),
        classification:
            data.classification ||
            (data.exposureCategory
                ? `Category ${data.exposureCategory}`
                : exposureObj.category
                ? `Category ${exposureObj.category}`
                : 'N/A')
    };
}

/**
 * Streams `patients` records belonging to the active facility.
 */
export function subscribeToFacilityPatients(
    { facilityId, facilityAcronym, facilityCode, facilityName },
    onRecordsUpdate,
    onError
) {
    const targetId = String(facilityId || '').trim();
    const targetAcronym = String(
        facilityAcronym || facilityCode || deriveFacilityCode(facilityName || '')
    )
        .toUpperCase()
        .trim();

    if (!targetId) {
        onRecordsUpdate([]);
        return () => {};
    }

    const q = query(collection(db, 'patients'), where('facilityId', '==', targetId));

    return onSnapshot(
        q,
        (snapshot) => {
            const records = [];

            snapshot.forEach((docSnap) => {
                const raw = docSnap.data();
                const statusLower = String(raw.status || '').toLowerCase();
                const isPending =
                    raw.claimedByAbtc === false ||
                    raw.abtcClaimed === false ||
                    statusLower.includes('pending');

                const recFacId = String(raw.facilityId || raw.facility?.id || '').trim();
                const recAcronym = String(getFacilityAcronymFromDoc(raw, ''))
                    .toUpperCase()
                    .trim();

                if (recFacId !== targetId) return;

                if (isPending) {
                    if (!recAcronym || recAcronym !== targetAcronym) return;
                } else if (recAcronym && targetAcronym && recAcronym !== targetAcronym) {
                    return;
                }

                records.push(normalizePatientDoc(docSnap));
            });

            onRecordsUpdate(records);
        },
        (error) => {
            console.error('Patient database tracking error:', error);
            if (onError) onError(error);
        }
    );
}

/**
 * Moves a patient record into the 30-day archive instead of hard-deleting it.
 */
export async function archivePatientRecord(docId, personnelName = 'Attending Personnel') {
    const nowMs = Date.now();
    const archiveExpiresAt = nowMs + ARCHIVE_WINDOW_MS;
    const actor = personnelName || 'Attending Personnel';

    await updateDoc(doc(db, 'patients', docId), {
        isArchived: true,
        archivedAt: serverTimestamp(),
        archiveExpiresAt,
        archivedBy: actor,
        historyLogs: arrayUnion({
            action: 'Record Archived',
            timestamp: new Date(nowMs).toISOString(),
            personnel: actor,
            details: `Moved to 30-day archive (expires ${new Date(archiveExpiresAt).toLocaleDateString()}).`
        })
    });
}

/**
 * Restores an archived patient record back to active registry status.
 */
export async function restorePatientRecord(docId, personnelName = 'Attending Personnel') {
    const actor = personnelName || 'Attending Personnel';

    await updateDoc(doc(db, 'patients', docId), {
        isArchived: false,
        archivedAt: null,
        archiveExpiresAt: null,
        archivedBy: null,
        restoredAt: serverTimestamp(),
        historyLogs: arrayUnion({
            action: 'Record Restored',
            timestamp: new Date().toISOString(),
            personnel: actor,
            details: 'Restored from 30-day archive to active patient registry.'
        })
    });
}

/**
 * Purges expired archived records once `archiveExpiresAt` has passed.
 */
export async function purgeExpiredArchivedRecords(records = [], nowMs = Date.now()) {
    const expired = records.filter(
        (rec) => rec.isArchived && isArchiveExpired(rec.archiveExpiresAt, nowMs)
    );
    if (!expired.length) return [];

    const purgedIds = [];
    for (const rec of expired) {
        try {
            await deleteDoc(doc(db, 'patients', rec.id));
            purgedIds.push(rec.id);
        } catch (err) {
            console.warn(`Failed to purge expired archive record ${rec.id}:`, err);
        }
    }
    return purgedIds;
}

/**
 * Deletes a patient record or discarded QR pre-fill form from `patients`.
 */
export async function deletePatientRecord(docId) {
    await deleteDoc(doc(db, 'patients', docId));
}

/**
 * Updates an existing patient record and appends an audit entry to `historyLogs`.
 */
export async function updatePatientRecord(docId, updatedPayload, editorName) {
    const locSummary = [
        updatedPayload.incidentBarangay,
        updatedPayload.incidentMunicipality,
        updatedPayload.incidentProvince
    ]
        .filter(Boolean)
        .join(', ');

    const payloadWithHistory = {
        ...updatedPayload,
        historyLogs: arrayUnion({
            action: 'Record Edited',
            timestamp: new Date().toISOString(),
            personnel: editorName || 'Attending Personnel',
            details: locSummary
                ? `Record updated from registry (Incident location: ${locSummary}).`
                : 'Record details updated from the patient registry.'
        })
    };

    await updateDoc(doc(db, 'patients', docId), payloadWithHistory);
}