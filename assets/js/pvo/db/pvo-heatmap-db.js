import { db } from '../../firebase/firebase-config.js';
import {
    collection,
    doc,
    getDocs,
    onSnapshot,
    updateDoc
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

export const FALLBACK_LOCATION = { lat: 10.7202, lng: 122.5621 };

const GEOCODE_CACHE_KEY = 'cris_iloilo_geocode_cache_v2';
const MONTH_NAMES = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
];
const NON_BITE_TYPES = new Set([
    'sab',
    'suspicious animal behavior',
    'rabies report',
    'vaccination',
    'animal registry'
]);

const geocodeCache = new Map();
const pendingGeocodeQueue = [];
let geocodeWorkerActive = false;

try {
    const saved = JSON.parse(localStorage.getItem(GEOCODE_CACHE_KEY) || '{}');
    Object.entries(saved).forEach(([k, v]) => {
        if (v && Number.isFinite(v.lat) && Number.isFinite(v.lng)) {
            geocodeCache.set(k, v);
        }
    });
} catch (_) {
    // Ignore storage read errors
}

function saveGeocodeCache() {
    try {
        localStorage.setItem(GEOCODE_CACHE_KEY, JSON.stringify(Object.fromEntries(geocodeCache.entries())));
    } catch (_) {
        // Ignore storage write errors
    }
}

function isValidCoord(lat, lng) {
    return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

function cleanMunicipalityName(raw) {
    return String(raw ?? '')
        .replace(/^municipality of\s+/i, '')
        .replace(/\s+city$/i, '')
        .replace(/(rhu|health center|district hospital|abtc|clinic|lgu)/gi, '')
        .trim();
}

function toLocalDateStr(dt) {
    if (!(dt instanceof Date) || Number.isNaN(dt.getTime())) return null;
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function extractTemporalInfo(data = {}, exposure = {}) {
    const rawDate =
        exposure.date ??
        exposure.exposureDate ??
        exposure.incidentDate ??
        data.consultDateTime ??
        data.exposureDate ??
        data.incidentDate ??
        data.dateOfObservation ??
        data.date ??
        data.createdAt;

    let dt = null;
    if (rawDate) {
        if (typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())) {
            const [yy, mm, dd] = rawDate.trim().split('-').map(Number);
            dt = new Date(yy, mm - 1, dd);
        } else {
            dt = typeof rawDate?.toDate === 'function' ? rawDate.toDate() : new Date(rawDate);
        }
        if (Number.isNaN(dt.getTime())) dt = null;
    }

    const fallbackYear = Number(exposure.year ?? data.year) || new Date().getFullYear();
    const year = dt ? dt.getFullYear() : fallbackYear;
    const month = dt ? dt.getMonth() : null;
    const dateStr = dt ? toLocalDateStr(dt) : null;

    return { year, month, dateStr };
}

function extractPatientIncidentAddress(data = {}, exposure = {}) {
    const addr = data.address || data.patient?.address || {};

    const municipality = cleanMunicipalityName(
        exposure.municipality ??
        exposure.cityMunicipality ??
        data.incidentMunicipality ??
        data.municipality ??
        addr.cityMunicipality ??
        addr.city ??
        data.city ??
        ''
    );

    const barangay = String(
        exposure.barangay ??
        data.incidentBarangay ??
        data.barangay ??
        addr.barangay ??
        ''
    ).trim();

    const placeOrStreet = String(
        exposure.incidentAddress ??
        exposure.place ??
        exposure.landmark ??
        exposure.incidentLocation ??
        exposure.address ??
        data.incidentAddress ??
        data.locationAddress ??
        data.streetAddress ??
        data.address ??
        addr.street ??
        ''
    ).trim();

    const parts = [placeOrStreet, barangay, municipality].filter(Boolean);
    return {
        fullAddress: parts.join(', '),
        barangay,
        municipality: municipality || 'Iloilo City'
    };
}

function extractSabAddress(data = {}) {
    const locObj = typeof data.location === 'object' && data.location !== null ? data.location : {};
    const municipality = cleanMunicipalityName(
        data.municipality ||
            data.cityMunicipality ||
            locObj.municipality ||
            locObj.city ||
            ''
    );

    const barangay = String(data.barangay || locObj.barangay || '').trim();

    const streetOrLandmark = String(
        data.address ||
            data.exactLocation ||
            data.landmark ||
            locObj.address ||
            (typeof data.location === 'string' ? data.location : '') ||
            ''
    ).trim();

    const parts = [streetOrLandmark, barangay, municipality].filter(Boolean);
    return {
        fullAddress: parts.join(', '),
        barangay,
        municipality: municipality || 'Iloilo City'
    };
}

function isAnimalBiteRecord(data = {}, exposure = {}) {
    const rawType = String(
        exposure.exposureType ??
        exposure.incidentType ??
        exposure.caseType ??
        exposure.type ??
        data.exposureType ??
        data.incidentType ??
        data.caseType ??
        data.type ??
        ''
    )
        .trim()
        .toLowerCase();

    if (rawType && NON_BITE_TYPES.has(rawType)) {
        return false;
    }

    return true;
}

function extractBiteCount(data = {}, exposure = {}) {
    const rawCount =
        exposure.incidentCount ??
        exposure.biteCount ??
        exposure.totalCases ??
        data.incidentCount ??
        data.biteCount ??
        data.totalCases;

    if (rawCount !== undefined && rawCount !== null && rawCount !== '') {
        const parsed = Number(rawCount);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
    }
    return 1;
}

function enqueueAddressGeocode({ collectionName, docId, queryAddress, onGeocoded }) {
    if (!queryAddress) return;
    const cacheKey = queryAddress.toLowerCase();
    if (geocodeCache.has(cacheKey)) return;
    if (pendingGeocodeQueue.some((item) => item.cacheKey === cacheKey && item.docId === docId)) return;

    pendingGeocodeQueue.push({ cacheKey, collectionName, docId, queryAddress, onGeocoded });
    if (!geocodeWorkerActive) {
        runGeocodeWorker();
    }
}

async function runGeocodeWorker() {
    geocodeWorkerActive = true;

    while (pendingGeocodeQueue.length > 0) {
        const job = pendingGeocodeQueue.shift();
        let coords = geocodeCache.get(job.cacheKey) || null;

        if (!coords) {
            const searchQuery = job.queryAddress.toLowerCase().includes('iloilo')
                ? `${job.queryAddress}, Philippines`
                : `${job.queryAddress}, Iloilo, Philippines`;

            try {
                const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=ph&q=${encodeURIComponent(
                    searchQuery
                )}`;
                const res = await fetch(url, { headers: { Accept: 'application/json' } });
                if (res.ok) {
                    const results = await res.json();
                    if (Array.isArray(results) && results.length > 0) {
                        const lat = Number(results[0].lat);
                        const lng = Number(results[0].lon);
                        if (lat >= 10.3 && lat <= 11.7 && lng >= 121.8 && lng <= 123.3) {
                            coords = { lat, lng };
                            geocodeCache.set(job.cacheKey, coords);
                            saveGeocodeCache();
                        }
                    }
                }
            } catch (_) {
                // Skip network geocoding errors
            }

            await new Promise((r) => setTimeout(r, 1100));
        }

        if (coords && job.collectionName && job.docId) {
            try {
                await updateDoc(doc(db, job.collectionName, job.docId), {
                    incidentLat: coords.lat,
                    incidentLng: coords.lng
                });
            } catch (_) {
                // Ignore if write-back is restricted
            }
            if (typeof job.onGeocoded === 'function') {
                job.onGeocoded();
            }
        }
    }

    geocodeWorkerActive = false;
}

async function buildSpatialLookup() {
    const coordsMap = {};
    const sources = ['population-data', 'population_data', 'lgus', 'lgu_registry', 'facilities'];

    for (const colName of sources) {
        try {
            const snap = await getDocs(collection(db, colName));
            snap.forEach((docSnap) => {
                const d = docSnap.data() || {};
                const munKey = cleanMunicipalityName(
                    d.municipality || d.lguName || d.lgu || d.facilityName || d.name || ''
                ).toLowerCase();
                if (!munKey || coordsMap[munKey]) return;

                const lat = Number(
                    d.latitude ??
                    d.lat ??
                    d.coordinates?.lat ??
                    d.coordinates?.latitude ??
                    d.location?.lat ??
                    d.location?.latitude
                );
                const lng = Number(
                    d.longitude ??
                    d.lng ??
                    d.lon ??
                    d.coordinates?.lng ??
                    d.coordinates?.longitude ??
                    d.location?.lng ??
                    d.location?.longitude
                );
                if (isValidCoord(lat, lng)) {
                    coordsMap[munKey] = { lat, lng };
                }
            });
        } catch (_) {
            // Skip unavailable collections
        }
    }

    return coordsMap;
}

function resolvePlaceCoords(placeName, coordsMap, fallbackMunicipality = '') {
    const candidates = [placeName, fallbackMunicipality].filter(Boolean);

    for (const candidate of candidates) {
        const rawLower = String(candidate).trim().toLowerCase();
        if (geocodeCache.has(rawLower)) {
            return geocodeCache.get(rawLower);
        }

        const clean = cleanMunicipalityName(rawLower).toLowerCase();
        if (coordsMap[clean]) {
            return coordsMap[clean];
        }

        for (const [key, coords] of Object.entries(coordsMap)) {
            if (clean && (clean.includes(key) || key.includes(clean))) {
                return coords;
            }
        }
    }

    return FALLBACK_LOCATION;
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
                    muniPop[cleanMunicipalityName(name).toLowerCase()] = Number(data.totalPopulation) || 0;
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

export function subscribeToBiteIncidentRows(onData, onError) {
    let coordsMap = {};
    let lastSnapshot = null;

    buildSpatialLookup().then((mapObj) => {
        coordsMap = mapObj;
        if (lastSnapshot) processSnapshot(lastSnapshot);
    });

    const processSnapshot = (snapshot) => {
        const grouped = new Map();

        snapshot.forEach((docSnap) => {
            const data = docSnap.data() || {};
            const exposure =
                data.exposure && typeof data.exposure === 'object' ? data.exposure : {};

            if (!isAnimalBiteRecord(data, exposure)) return;

            const incidents = extractBiteCount(data, exposure);
            if (incidents <= 0) return;

            const { year, month, dateStr } = extractTemporalInfo(data, exposure);
            const { fullAddress, barangay, municipality } = extractPatientIncidentAddress(data, exposure);

            const explicitLat = Number(
                data.incidentLat ??
                exposure.latitude ??
                exposure.lat ??
                data.latitude ??
                data.lat ??
                data.location?.lat ??
                0
            );
            const explicitLng = Number(
                data.incidentLng ??
                exposure.longitude ??
                exposure.lng ??
                data.longitude ??
                data.lng ??
                data.location?.lng ??
                0
            );

            let coords = null;
            if (isValidCoord(explicitLat, explicitLng)) {
                coords = { lat: explicitLat, lng: explicitLng };
            } else if (fullAddress && geocodeCache.has(fullAddress.toLowerCase())) {
                coords = geocodeCache.get(fullAddress.toLowerCase());
            } else {
                coords = resolvePlaceCoords(fullAddress, coordsMap, municipality);
                if (fullAddress) {
                    enqueueAddressGeocode({
                        collectionName: 'patients',
                        docId: docSnap.id,
                        queryAddress: fullAddress,
                        onGeocoded: () => {
                            if (lastSnapshot) processSnapshot(lastSnapshot);
                        }
                    });
                }
            }

            const addressLabel = fullAddress || municipality;
            const key = `${docSnap.id}__${year}__${month ?? 'na'}__${dateStr ?? 'na'}__${coords.lat.toFixed(
                4
            )},${coords.lng.toFixed(4)}`;

            if (!grouped.has(key)) {
                grouped.set(key, {
                    id: docSnap.id,
                    _layerType: 'bite',
                    incidentCategory: 'Animal Bite Incident',
                    Year: year,
                    Month: month,
                    DateStr: dateStr,
                    Municipality: municipality,
                    Barangay: barangay,
                    Address: addressLabel,
                    Latitude: coords.lat,
                    Longitude: coords.lng,
                    'Animal Bite Incidents': 0
                });
            }

            grouped.get(key)['Animal Bite Incidents'] += incidents;
        });

        onData(Array.from(grouped.values()));
    };

    return onSnapshot(
        collection(db, 'patients'),
        (snapshot) => {
            lastSnapshot = snapshot;
            processSnapshot(snapshot);
        },
        (err) => {
            console.error('PVO patients snapshot error:', err);
            if (onError) onError(err);
        }
    );
}

export async function fetchBiteIncidentRows() {
    const [patientsSnap, coordsMap] = await Promise.all([
        getDocs(collection(db, 'patients')),
        buildSpatialLookup()
    ]);

    const rows = [];
    patientsSnap.forEach((docSnap) => {
        const data = docSnap.data() || {};
        const exposure =
            data.exposure && typeof data.exposure === 'object' ? data.exposure : {};

        if (!isAnimalBiteRecord(data, exposure)) return;
        const incidents = extractBiteCount(data, exposure);
        if (incidents <= 0) return;

        const { year, month, dateStr } = extractTemporalInfo(data, exposure);
        const { fullAddress, barangay, municipality } = extractPatientIncidentAddress(data, exposure);

        const explicitLat = Number(
            data.incidentLat ?? exposure.latitude ?? exposure.lat ?? data.latitude ?? data.lat ?? 0
        );
        const explicitLng = Number(
            data.incidentLng ?? exposure.longitude ?? exposure.lng ?? data.longitude ?? data.lng ?? 0
        );

        const coords = isValidCoord(explicitLat, explicitLng)
            ? { lat: explicitLat, lng: explicitLng }
            : resolvePlaceCoords(fullAddress, coordsMap, municipality);

        rows.push({
            id: docSnap.id,
            _layerType: 'bite',
            incidentCategory: 'Animal Bite Incident',
            Year: year,
            Month: month,
            DateStr: dateStr,
            Municipality: municipality,
            Barangay: barangay,
            Address: fullAddress || municipality,
            Latitude: coords.lat,
            Longitude: coords.lng,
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
                    lat: isValidCoord(lat, lng) ? lat : FALLBACK_LOCATION.lat,
                    lng: isValidCoord(lat, lng) ? lng : FALLBACK_LOCATION.lng,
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
    let coordsMap = {};
    let lastSnapshot = null;

    buildSpatialLookup().then((mapObj) => {
        coordsMap = mapObj;
        if (lastSnapshot) processSnapshot(lastSnapshot);
    });

    const processSnapshot = (snapshot) => {
        const rows = [];
        snapshot.forEach((docSnap) => {
            const data = docSnap.data() || {};
            const { fullAddress, barangay, municipality } = extractSabAddress(data);
            const sabCount = Number(data.sabCount ?? data.count ?? 1) || 1;
            const { year, month, dateStr } = extractTemporalInfo(data, {});

            let parsedMonth = month;
            if (parsedMonth === null && typeof data.month === 'string') {
                const idx = MONTH_NAMES.findIndex((m) =>
                    m.startsWith(data.month.trim().toLowerCase())
                );
                if (idx !== -1) parsedMonth = idx;
            }

            let explicitLat = Number(
                data.incidentLat ??
                data.latitude ??
                data.lat ??
                data.location?.lat ??
                data.location?.latitude ??
                0
            );
            let explicitLng = Number(
                data.incidentLng ??
                data.longitude ??
                data.lng ??
                data.location?.lng ??
                data.location?.longitude ??
                0
            );

            if (!isValidCoord(explicitLat, explicitLng) && typeof data.location === 'string') {
                const parts = data.location.split(',').map((s) => Number(s.trim()));
                if (parts.length === 2 && isValidCoord(parts[0], parts[1])) {
                    explicitLat = parts[0];
                    explicitLng = parts[1];
                }
            }

            let coords = null;
            if (isValidCoord(explicitLat, explicitLng)) {
                coords = { lat: explicitLat, lng: explicitLng };
            } else if (fullAddress && geocodeCache.has(fullAddress.toLowerCase())) {
                coords = geocodeCache.get(fullAddress.toLowerCase());
            } else {
                coords = resolvePlaceCoords(fullAddress, coordsMap, municipality);
                if (fullAddress) {
                    enqueueAddressGeocode({
                        collectionName: 'SAB_reports',
                        docId: docSnap.id,
                        queryAddress: fullAddress,
                        onGeocoded: () => {
                            if (lastSnapshot) processSnapshot(lastSnapshot);
                        }
                    });
                }
            }

            rows.push({
                id: docSnap.id,
                _layerType: 'sab',
                Year: year,
                Month: parsedMonth,
                DateStr: dateStr,
                Municipality: municipality,
                Address: fullAddress || barangay || municipality,
                Latitude: coords.lat,
                Longitude: coords.lng,
                sabCount
            });
        });
        onData(rows);
    };

    return onSnapshot(
        collection(db, 'SAB_reports'),
        (snapshot) => {
            lastSnapshot = snapshot;
            processSnapshot(snapshot);
        },
        (err) => {
            if (onError) onError(err);
        }
    );
}