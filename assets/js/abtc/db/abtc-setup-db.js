/* ==========================================================================
   CRIS ABTC MODULE — FACILITY SETUP DATABASE SERVICE (abtc-setup-db.js)
   Handles Firebase Auth registration, RA 10173 consent, unique auto-acronym
   resolution, Firestore persistence, and audit logging.
   ========================================================================== */

import {
    createUserWithEmailAndPassword,
    signOut
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
    collection,
    doc,
    setDoc,
    addDoc,
    getDocs,
    query,
    where,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import { auth, db } from '../../firebase/firebase-config.js';

function buildPrivacyConsentRecord(fallbackConsent) {
    const consent = window.crisPrivacyConsent || fallbackConsent;
    if (!consent || !consent.accepted) {
        throw new Error('Data Privacy Act (RA 10173) consent is required before submitting a facility application.');
    }

    return {
        accepted: true,
        acceptedAt: consent.acceptedAt || new Date().toISOString(),
        serverRecordedAt: serverTimestamp(),
        policyVersion: consent.policyVersion || 'RA-10173-v1.0',
        lawReference: consent.lawReference || 'Republic Act No. 10173 (Data Privacy Act of 2012)',
        consentMethod: consent.consentMethod || 'Explicit Checkbox Modal'
    };
}

async function resolveUniqueAcronym(baseAcronym) {
    const root = (baseAcronym || 'ABTC').toUpperCase().trim();
    const existing = new Set();

    for (const colName of ['facilities', 'facility_applications']) {
        const snap = await getDocs(
            query(collection(db, colName), where('acronym', '>=', root), where('acronym', '<=', `${root}\uf8ff`))
        );
        snap.forEach((d) => {
            const val = String(d.data()?.acronym || '').toUpperCase().trim();
            if (val) existing.add(val);
        });
    }

    if (!existing.has(root)) return root;

    let counter = 2;
    while (existing.has(`${root}-${counter}`)) {
        counter++;
    }
    return `${root}-${counter}`;
}

export async function submitAbtcFacilityApplication(applicationData, password) {
    const privacyConsent = buildPrivacyConsentRecord(applicationData.privacyConsent);

    const cleanEmail = applicationData.email.toLowerCase().trim();
    const facilityName = applicationData.facilityName.trim();
    const contactPerson = applicationData.contactPerson.trim();
    const position = applicationData.position.trim();
    const city = applicationData.city.trim();

    const validLat = typeof applicationData.lat === 'number' && !Number.isNaN(applicationData.lat)
        ? applicationData.lat
        : null;
    const validLng = typeof applicationData.lng === 'number' && !Number.isNaN(applicationData.lng)
        ? applicationData.lng
        : null;

    try {
        const userCredential = await createUserWithEmailAndPassword(auth, cleanEmail, password);
        const userUid = userCredential.user.uid;
        const cleanAcronym = await resolveUniqueAcronym(applicationData.acronym);

        await setDoc(doc(db, 'users', userUid), {
            uid: userUid,
            email: cleanEmail,
            fullName: contactPerson,
            position,
            designation: 'Facility Head',
            globalRole: 'staff',
            module: 'ABTC',
            privacyConsent,
            status: 'Pending',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp()
        });

        const applicationId = `app_${userUid}`;
        await setDoc(doc(db, 'facility_applications', applicationId), {
            applicantUid: userUid,
            facilityName,
            acronym: cleanAcronym,
            code: cleanAcronym,
            facilityType: applicationData.facilityType,
            address: {
                street: applicationData.street.trim(),
                barangay: applicationData.barangay.trim(),
                city,
                province: applicationData.province.trim()
            },
            coordinates: {
                lat: validLat,
                lng: validLng
            },
            location: {
                latitude: validLat,
                longitude: validLng
            },
            contactInfo: {
                contactPerson,
                position,
                phone: applicationData.phone.trim(),
                email: cleanEmail
            },
            regulatoryData: {
                dohLto: applicationData.dohLto.trim(),
                ownershipType: applicationData.ownershipType,
                coldChainCompliant: Boolean(applicationData.hasColdChain)
            },
            privacyConsent,
            reviewStatus: 'Pending',
            submittedAt: serverTimestamp()
        });

        try {
            await addDoc(collection(db, 'audit_logs'), {
                action: 'ABTC Facility Application Submitted',
                module: 'PHO',
                affected: `${facilityName} (${cleanAcronym})`,
                performedBy: contactPerson,
                actorUid: userUid,
                actorEmail: cleanEmail,
                details: {
                    applicationId,
                    facilityName,
                    acronym: cleanAcronym,
                    city,
                    privacyPolicyVersion: privacyConsent.policyVersion,
                    privacyAcceptedAt: privacyConsent.acceptedAt,
                    notes: `ABTC Facility Application submitted by ${contactPerson} (${position}) — Pending PHO Review`
                },
                timestamp: serverTimestamp()
            });
        } catch (auditErr) {
            console.warn('Audit log write skipped:', auditErr);
        }

        await signOut(auth);

        return {
            uid: userUid,
            applicationId,
            facilityName,
            acronym: cleanAcronym,
            lat: validLat,
            lng: validLng
        };
    } catch (error) {
        const authMessages = {
            'auth/email-already-in-use': 'This email address is already registered in the system.',
            'auth/invalid-email': 'Invalid email address format.',
            'auth/weak-password': 'Password must be at least 6 characters long.'
        };

        const customError = new Error(authMessages[error.code] || error.message);
        customError.code = error.code;
        throw customError;
    }
}