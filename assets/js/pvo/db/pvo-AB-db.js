/* ==========================================================================
   CRIS PVO MODULE — ANIMAL SURVEILLANCE & VACCINATION DATABASE SERVICE
   Strictly isolates Live System Data (`animal_owners`, `patients`) from
   Archived Historical Data (`pvo_rabies_cases`).
   ========================================================================== */

import { auth, db } from '../../firebase/firebase-config.js';
import {
    onAuthStateChanged,
    signOut
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
    collection,
    getDocs
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

const OWNERS_COLLECTION = 'animal_owners';
const PATIENTS_COLLECTION = 'patients';

/* ================= AUTH SESSION READY HELPER ================= */
function waitForAuthReady() {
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

        const unsubscribe = onAuthStateChanged(auth, (user) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                unsubscribe();
                resolve(user);
            }
        });
    });
}

/* ================= ILOILO MUNICIPALITY → LEGISLATIVE DISTRICT MAP ================= */
const ILOILO_DISTRICT_MAP = {
    // 1st District
    guimbal: '1st District',
    igbaras: '1st District',
    miagao: '1st District',
    oton: '1st District',
    'san joaquin': '1st District',
    tigbauan: '1st District',
    tubungan: '1st District',
    // 2nd District
    alimodian: '2nd District',
    leganes: '2nd District',
    leon: '2nd District',
    'new lucena': '2nd District',
    pavia: '2nd District',
    'san miguel': '2nd District',
    'santa barbara': '2nd District',
    'sta. barbara': '2nd District',
    zarraga: '2nd District',
    // 3rd District
    badiangan: '3rd District',
    bingawan: '3rd District',
    cabatuan: '3rd District',
    calinog: '3rd District',
    janiuay: '3rd District',
    lambunao: '3rd District',
    maasin: '3rd District',
    mina: '3rd District',
    pototan: '3rd District',
    // 4th District
    anilao: '4th District',
    banate: '4th District',
    'barotac nuevo': '4th District',
    dingle: '4th District',
    duenas: '4th District',
    dueñas: '4th District',
    dumangas: '4th District',
    passi: '4th District',
    'san enrique': '4th District',
    // 5th District
    ajuy: '5th District',
    balasan: '5th District',
    'barotac viejo': '5th District',
    batad: '5th District',
    carles: '5th District',
    concepcion: '5th District',
    estancia: '5th District',
    lemery: '5th District',
    'san dionisio': '5th District',
    'san rafael': '5th District',
    sara: '5th District',
    // Lone / HUC (including Iloilo City districts)
    iloilo: 'Lone District',
    jaro: 'Lone District',
    mandurriao: 'Lone District',
    molo: 'Lone District',
    arevalo: 'Lone District',
    'villa arevalo': 'Lone District',
    'la paz': 'Lone District',
    lapuz: 'Lone District'
};

function normalizeMunicipality(raw) {
    const cleaned = String(raw || '')
        .trim()
        .replace(/^municipality of\s+/i, '')
        .replace(/^city of\s+/i, '')
        .trim();
    return cleaned || 'Unspecified';
}

function resolveDistrict(rawDistrict, municipality) {
    const cleanDist = String(rawDistrict || '').trim();
    if (cleanDist && cleanDist.toUpperCase() !== 'N/A') {
        return cleanDist;
    }

    const key = normalizeMunicipality(municipality)
        .toLowerCase()
        .replace(/\s+city$/i, '')
        .trim();

    return ILOILO_DISTRICT_MAP[key] || 'Unassigned';
}

function extractYearAndQuarter(rawDate) {
    let dateObj = null;

    if (rawDate && typeof rawDate.toDate === 'function') {
        dateObj = rawDate.toDate();
    } else if (rawDate && typeof rawDate.seconds === 'number') {
        dateObj = new Date(rawDate.seconds * 1000);
    } else if (typeof rawDate === 'string' && rawDate.trim() && rawDate.trim() !== 'N/A') {
        const parsed = new Date(rawDate.trim());
        if (!Number.isNaN(parsed.getTime())) dateObj = parsed;
    } else if (rawDate instanceof Date && !Number.isNaN(rawDate.getTime())) {
        dateObj = rawDate;
    }

    if (!dateObj) {
        return { year: '', quarter: '' };
    }

    const year = String(dateObj.getFullYear());
    const month = dateObj.getMonth();
    const quarter = `Q${Math.floor(month / 3) + 1}`;
    return { year, quarter };
}

/* ================= LIVE SOURCE 1: ANIMAL_OWNERS → VACCINATION ================= */
async function fetchLiveVaccinationRecords() {
    const snapshot = await getDocs(collection(db, OWNERS_COLLECTION));
    const grouped = new Map();

    snapshot.forEach((docSnap) => {
        const data = docSnap.data() || {};
        const municipality = normalizeMunicipality(
            data.municipality || data.address?.cityMunicipality
        );
        const district = resolveDistrict(data.district, municipality);
        const { year, quarter } = extractYearAndQuarter(data.createdAt || data.updatedAt);

        const groupKey = `${district}|${municipality}|${year}|${quarter}`;
        if (!grouped.has(groupKey)) {
            grouped.set(groupKey, {
                district,
                municipality,
                year,
                quarter,
                popDogs: 0,
                popCats: 0,
                popOthers: 0,
                registeredOwners: 0,
                registeredAnimals: 0,
                vaccinatedDogs: 0,
                vaccinatedCats: 0,
                castrated: 0,
                spayed: 0
            });
        }

        const bucket = grouped.get(groupKey);
        bucket.registeredOwners += 1;

        const animals = Array.isArray(data.animals) ? data.animals : [];
        animals.forEach((pet) => {
            if (!pet || typeof pet !== 'object') return;
            bucket.registeredAnimals += 1;

            const species = String(pet.species || pet.animalType || '').trim().toLowerCase();
            const status = String(pet.status || '').trim().toLowerCase();
            const lastVax = String(pet.lastVax || '').trim();
            const isVaccinated =
                status === 'vaccinated' || (lastVax !== '' && lastVax.toUpperCase() !== 'N/A');

            const neutered = String(pet.neutered || '').trim().toLowerCase();
            const sex = String(pet.sex || '').trim().toLowerCase();

            if (species === 'dog') {
                bucket.popDogs += 1;
                if (isVaccinated) bucket.vaccinatedDogs += 1;
            } else if (species === 'cat') {
                bucket.popCats += 1;
                if (isVaccinated) bucket.vaccinatedCats += 1;
            } else {
                bucket.popOthers += 1;
            }

            if (neutered === 'castrated' || (neutered === 'neutered' && sex === 'male')) {
                bucket.castrated += 1;
            } else if (neutered === 'spayed' || (neutered === 'neutered' && sex === 'female')) {
                bucket.spayed += 1;
            }
        });
    });

    return Array.from(grouped.values()).sort(
        (a, b) => a.district.localeCompare(b.district) || a.municipality.localeCompare(b.municipality)
    );
}

/* ================= LIVE SOURCE 2: PATIENTS → ANONYMIZED INCIDENTS ================= */
async function fetchLiveIncidentRecords() {
    const snapshot = await getDocs(collection(db, PATIENTS_COLLECTION));
    const grouped = new Map();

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

        const exposure = data.exposure || {};
        const patientMeta = data.patient || {};
        const address = data.address || {};
        const orders = data.physicianOrders || {};

        // Anonymized location only (excludes patient names and personal street addresses)
        const municipality = normalizeMunicipality(
            exposure.municipality ||
                data.incidentMunicipality ||
                address.cityMunicipality ||
                data.municipality ||
                patientMeta.municipality
        );
        const district = resolveDistrict(
            exposure.district || address.district || data.district,
            municipality
        );

        const rawDate =
            exposure.date ||
            data.exposureDate ||
            data.consultDateTime ||
            (Array.isArray(data.historyLogs) && data.historyLogs[0]?.timestamp) ||
            data.createdAt;
        const { year, quarter } = extractYearAndQuarter(rawDate);

        const groupKey = `${district}|${municipality}|${year}|${quarter}`;
        if (!grouped.has(groupKey)) {
            grouped.set(groupKey, {
                district,
                municipality,
                year,
                quarter,
                patients: 0,
                ageUnder15: 0,
                age15Plus: 0,
                male: 0,
                female: 0,
                bitingDog: 0,
                bitingCat: 0,
                bitingOthers: 0,
                category1: 0,
                category2: 0,
                category3: 0,
                underObservation: 0,
                clearedObservation: 0
            });
        }

        const bucket = grouped.get(groupKey);
        bucket.patients += 1;

        // Age (< 15 yrs vs. >= 15 yrs)
        const rawAge = data.age ?? patientMeta.age ?? data.patientAge;
        const ageNum = Number(rawAge);
        if (!Number.isNaN(ageNum) && rawAge !== '' && rawAge !== null && rawAge !== undefined) {
            if (ageNum < 15) bucket.ageUnder15 += 1;
            else bucket.age15Plus += 1;
        }

        // Gender (Male / Female)
        const gender = String(data.sex || data.gender || patientMeta.sex || patientMeta.gender || '')
            .trim()
            .toLowerCase();
        if (gender === 'male' || gender === 'm') bucket.male += 1;
        else if (gender === 'female' || gender === 'f') bucket.female += 1;

        // Biting Animal (Dog / Cat / Others)
        const animal = String(exposure.animalType || data.animalType || data.bitingAnimal || '')
            .trim()
            .toLowerCase();
        if (animal === 'dog') bucket.bitingDog += 1;
        else if (animal === 'cat') bucket.bitingCat += 1;
        else bucket.bitingOthers += 1;

        // Exposure Category (Category I / II / III)
        const cat = String(
            exposure.category || data.exposureCategory || data.classification || data.category || ''
        )
            .trim()
            .toUpperCase();
        if (cat === 'CATEGORY I' || cat === 'I' || cat === '1') bucket.category1 += 1;
        else if (cat === 'CATEGORY II' || cat === 'II' || cat === '2') bucket.category2 += 1;
        else if (cat === 'CATEGORY III' || cat === 'III' || cat === '3') bucket.category3 += 1;

        // Animal Observation Status (matches ITR `physicianOrders.observeAnimal` & `animalStatus`)
        const animalStatus = String(exposure.animalStatus || data.animalStatus || '')
            .trim()
            .toLowerCase();
        const isCleared =
            animalStatus.includes('clear') ||
            animalStatus.includes('healthy after') ||
            animalStatus.includes('complet');

        if (isCleared) {
            bucket.clearedObservation += 1;
        } else if (
            Boolean(orders.observeAnimal) ||
            animalStatus.includes('observ') ||
            animalStatus.includes('alive') ||
            animalStatus.includes('caged') ||
            animalStatus.includes('leashed') ||
            animalStatus.includes('confined') ||
            animalStatus.includes('quarantine')
        ) {
            bucket.underObservation += 1;
        }
    });

    return Array.from(grouped.values()).sort(
        (a, b) => a.district.localeCompare(b.district) || a.municipality.localeCompare(b.municipality)
    );
}

/* ================= ARCHIVED HISTORICAL SOURCE: PVO_RABIES_CASES ================= */
async function fetchHistoricalVaccinationRecords() {
    let snapshot = await getDocs(collection(db, 'pvo_rabies_cases'));
    if (!snapshot || snapshot.empty) {
        snapshot = await getDocs(collection(db, 'rabies_cases'));
    }

    const records = [];
    snapshot.forEach((docSnap) => {
        const data = docSnap.data() || {};
        const getVal = (keys) => {
            for (const k of keys) {
                if (data[k] !== undefined && data[k] !== null) return data[k];
                const match = Object.keys(data).find(
                    (rk) => rk.trim().toLowerCase() === k.trim().toLowerCase()
                );
                if (match && data[match] !== undefined && data[match] !== null) {
                    return data[match];
                }
            }
            return undefined;
        };

        const rawMuni = String(
            getVal(['Mun/City', 'municipality', 'city', 'facilityName']) || docSnap.id || ''
        ).trim();

        if (
            !rawMuni ||
            rawMuni.toLowerCase() === 'total' ||
            rawMuni.toLowerCase().includes('municipality')
        ) {
            return;
        }

        const municipality = normalizeMunicipality(rawMuni);
        const district = resolveDistrict(getVal(['District', 'district']), municipality);
        const dogPop = Number(getVal(['Dog Population', 'dogPopulation', 'dogPop']) || 0);
        const catPop = Number(getVal(['Cat Population', 'catPopulation', 'catPop']) || 0);
        const otherPop = Number(getVal(['Other Population', 'otherPopulation']) || 0);

        records.push({
            district,
            municipality,
            year: String(getVal(['year']) || ''),
            quarter: String(getVal(['quarter']) || ''),
            popDogs: dogPop,
            popCats: catPop,
            popOthers: otherPop,
            registeredOwners: Number(getVal(['Registered Owners', 'registeredOwners']) || 0),
            registeredAnimals: Number(
                getVal(['Registered Animals', 'registeredAnimals']) || dogPop + catPop + otherPop
            ),
            vaccinatedDogs: Number(getVal(['Vaccinated Dogs', 'vaccinatedDogs', 'vDogs']) || 0),
            vaccinatedCats: Number(getVal(['Vaccinated Cats', 'vaccinatedCats', 'vCats']) || 0),
            castrated: Number(getVal(['Castrated', 'castrated']) || 0),
            spayed: Number(getVal(['Spayed', 'spayed']) || 0),
            documentOrder: Number(getVal(['documentOrder']) || 0)
        });
    });

    records.sort((a, b) => a.documentOrder - b.documentOrder);
    return records;
}

/* ================= UNIFIED GATEWAY ================= */
export async function fetchSurveillanceData({ source = 'live' } = {}) {
    await waitForAuthReady();

    if (source === 'historical') {
        const vaccination = await fetchHistoricalVaccinationRecords();
        return {
            vaccination,
            incidents: []
        };
    }

    const [vaccination, incidents] = await Promise.all([
        fetchLiveVaccinationRecords(),
        fetchLiveIncidentRecords()
    ]);

    return { vaccination, incidents };
}

export async function signOutPvoSession() {
    if (auth) {
        await signOut(auth);
    }
}