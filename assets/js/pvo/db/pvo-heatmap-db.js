import { db } from '../../firebase/firebase-config.js';
import {
    collection,
    getDocs,
    onSnapshot
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

const FALLBACK_LOCATION = { lat: 10.90, lng: 122.60 };
const MONTH_NAMES = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
];

function parseDateParts(rawDate, fallbackYear) {
    let year = Number(fallbackYear) || null;
    let month = null;
    let dateStr = '';

    if (rawDate) {
        const d = typeof rawDate?.toDate === 'function' ? rawDate.toDate() : new Date(rawDate);
        if (!Number.isNaN(d.getTime())) {
            year = d.getFullYear();
            month = d.getMonth();
            dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            return { year, month, dateStr };
        }

        const str = String(rawDate).trim();
        const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
        if (isoMatch) {
            year = Number(isoMatch[1]);
            month = Number(isoMatch[2]) - 1;
            dateStr = `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
            return { year, month, dateStr };
        }

        const monthIdx = MONTH_NAMES.findIndex((m) => str.toLowerCase().startsWith(m));
        if (monthIdx !== -1) month = monthIdx;
    }

    return { year, month, dateStr };
}

function cleanMunicipalityName(raw) {
    return String(raw ?? '')
        .replace(/(rhu|health center|district hospital|abtc|clinic|lgu)/gi, '')
        .trim();
}

export function listenToProvincePopulation(callback) {
    const populationCollection = collection(db, 'population_data');
    return onSnapshot(populationCollection, (snapshot) => {
        let totalPop = 0;
        const muniPop = {};

        snapshot.forEach((docSnap) => {
            const data = docSnap.data();
            if (docSnap.id === 'ILOILO_TOTAL') {
                totalPop = Number(data.totalPopulation) || 0;
            } else {
                const name = data.municipality || docSnap.id;
                if (name && data.totalPopulation !== undefined) {
                    muniPop[name.trim().toLowerCase()] = Number(data.totalPopulation) || 0;
                }
            }
        });

        if (totalPop === 0) {
            Object.values(muniPop).forEach((val) => {
                totalPop += val;
            });
        }

        callback({ totalPop, muniPop });
    });
}

export async function fetchBiteIncidentRows() {
    const snapshot = await getDocs(collection(db, 'rabies_cases'));
    const rows = [];

    snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        const mun = cleanMunicipalityName(data.municipality || data.facilityName || '') || 'Unknown';
        const lat = Number(data.latitude);
        const lng = Number(data.longitude);
        const incidents = Number(data.totalCases ?? data.biteCases ?? data.incidentCount) || 0;
        const { year, month, dateStr } = parseDateParts(
            data.incidentDate || data.dateReported || data.createdAt,
            data.year || new Date().getFullYear()
        );

        rows.push({
            id: docSnap.id,
            _layerType: 'bite',
            Year: year || new Date().getFullYear(),
            Month: month,
            DateStr: dateStr,
            Municipality: mun,
            Address: data.barangay || data.address || mun,
            Latitude: Number.isFinite(lat) && lat !== 0 ? lat : FALLBACK_LOCATION.lat,
            Longitude: Number.isFinite(lng) && lng !== 0 ? lng : FALLBACK_LOCATION.lng,
            'Animal Bite Incidents': incidents
        });
    });

    return rows;
}

export async function fetchActiveCrisLgus() {
    const collectionsToCheck = ['animal_registry', 'lgu_registry', 'lgus'];
    const lguMap = new Map();

    for (const colName of collectionsToCheck) {
        try {
            const snap = await getDocs(collection(db, colName));
            snap.forEach((docSnap) => {
                const data = docSnap.data();
                const status = String(data.status || 'active').trim().toLowerCase();
                if (status === 'inactive' || status === 'disabled') return;

                const mun =
                    cleanMunicipalityName(
                        data.municipality || data.lguName || data.lgu || data.name || ''
                    ) || docSnap.id;
                const key = mun.toLowerCase();
                if (lguMap.has(key)) return;

                const lat = Number(data.latitude ?? data.lat);
                const lng = Number(data.longitude ?? data.lng);
                const registeredAnimals =
                    Number(data.registeredAnimals ?? data.animalCount ?? data.totalAnimals ?? data.count) || 0;

                lguMap.set(key, {
                    id: docSnap.id,
                    name: data.lguName || `CRIS LGU - ${mun}`,
                    municipality: mun,
                    address: data.address || data.barangay || `${mun}, Iloilo`,
                    lat: Number.isFinite(lat) && lat !== 0 ? lat : FALLBACK_LOCATION.lat,
                    lng: Number.isFinite(lng) && lng !== 0 ? lng : FALLBACK_LOCATION.lng,
                    registeredAnimals
                });
            });
            if (lguMap.size > 0) break;
        } catch {
            // Try next candidate collection if absent
        }
    }

    return [...lguMap.values()].sort((a, b) => a.municipality.localeCompare(b.municipality));
}

export function subscribeToSabReports(onData, onError) {
    const sabCollection = collection(db, 'SAB_reports');
    return onSnapshot(
        sabCollection,
        (snapshot) => {
            const rows = [];
            snapshot.forEach((docSnap) => {
                const data = docSnap.data();
                const mun =
                    cleanMunicipalityName(data.municipality || data.lgu || data.barangay || '') ||
                    'Unknown';
                const lat = Number(data.latitude ?? data.lat);
                const lng = Number(data.longitude ?? data.lng);
                const sabCount = Number(data.sabCount ?? data.count ?? 1) || 1;
                const { year, month, dateStr } = parseDateParts(
                    data.dateOfObservation || data.observedAt || data.createdAt,
                    data.year || new Date().getFullYear()
                );

                rows.push({
                    id: docSnap.id,
                    _layerType: 'sab',
                    Year: year || new Date().getFullYear(),
                    Month: month,
                    DateStr: dateStr,
                    Municipality: mun,
                    Address: data.barangay || data.location || mun,
                    Latitude: Number.isFinite(lat) && lat !== 0 ? lat : FALLBACK_LOCATION.lat,
                    Longitude: Number.isFinite(lng) && lng !== 0 ? lng : FALLBACK_LOCATION.lng,
                    sabCount
                });
            });
            onData(rows);
        },
        (err) => {
            if (onError) onError(err);
        }
    );
}