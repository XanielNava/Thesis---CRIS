import { auth, db } from '../../firebase/firebase-config.js';
import {
    collection,
    doc,
    getDocs,
    onSnapshot,
    updateDoc
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { signOut } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';

export const FALLBACK_LOCATION = { lat: 10.90, lng: 122.60 };

const GEOCODE_CACHE_KEY = 'cris_iloilo_geocode_cache_v2';
const MONTH_NAMES = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
];

const POPULATION_FIELD_KEYS = new Set([
    'totalpopulation',
    'population',
    'humanpopulation',
    'total',
    'count',
    'iloilopopulation',
    'value'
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
        const obj = Object.fromEntries(geocodeCache.entries());
        localStorage.setItem(GEOCODE_CACHE_KEY, JSON.stringify(obj));
    } catch (_) {
        // Ignore storage write errors
    }
}

function toLocalDateStr(dt) {
    if (!(dt instanceof Date) || isNaN(dt.getTime())) return null;
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function extractTemporalInfo(data) {
    const rawDate =
        data.consultDateTime ||
        data.exposureDate ||
        data.incidentDate ||
        data.dateOfObservation ||
        data.dateObserved ||
        data.pepScheduleDates?.day0 ||
        data.reportedAt ||
        data.date ||
        data.createdAt ||
        data.submittedAt;

    let dt = null;
    if (rawDate) {
        if (typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())) {
            const [yy, mm, dd] = rawDate.trim().split('-').map(Number);
            dt = new Date(yy, mm - 1, dd);
        } else {
            dt = typeof rawDate.toDate === 'function' ? rawDate.toDate() : new Date(rawDate);
        }
        if (isNaN(dt.getTime())) dt = null;
    }

    const year = dt
        ? dt.getFullYear()
        : data.year && !isNaN(Number(data.year))
        ? Number(data.year)
        : new Date().getFullYear();

    let month = dt ? dt.getMonth() : null;
    if (month === null && data.month !== undefined && data.month !== null) {
        if (!isNaN(Number(data.month))) {
            const m = Number(data.month);
            if (m >= 1 && m <= 12) month = m - 1;
            else if (m >= 0 && m <= 11) month = m;
        } else if (typeof data.month === 'string') {
            const idx = MONTH_NAMES.findIndex((n) =>
                n.startsWith(data.month.trim().toLowerCase())
            );
            if (idx !== -1) month = idx;
        }
    }

    const dateStr = dt ? toLocalDateStr(dt) : null;
    return { year, month, dateStr };
}

function extractIncidentAddress(data) {
    const exp = data.exposure || {};
    const addr = data.address || data.patient?.address || {};

    const municipality = String(
        exp.municipality ||
            exp.cityMunicipality ||
            data.incidentMunicipality ||
            data.municipality ||
            addr.cityMunicipality ||
            addr.city ||
            data.city ||
            ''
    ).trim();

    const barangay = String(
        exp.barangay ||
            data.incidentBarangay ||
            data.barangay ||
            addr.barangay ||
            ''
    ).trim();

    const streetOrPlace = String(
        exp.incidentLocation ||
            exp.placeOfIncident ||
            exp.address ||
            data.incidentAddress ||
            data.locationAddress ||
            data.streetAddress ||
            addr.street ||
            ''
    ).trim();

    const parts = [streetOrPlace, barangay, municipality].filter(Boolean);
    const fullAddress = parts.join(', ');

    return { fullAddress, barangay, municipality };
}

function extractSabAddress(data) {
    const locObj = typeof data.location === 'object' && data.location !== null ? data.location : {};
    const municipality = String(
        data.municipality ||
            data.cityMunicipality ||
            locObj.municipality ||
            locObj.city ||
            ''
    ).trim();

    const barangay = String(
        data.barangay || locObj.barangay || ''
    ).trim();

    const streetOrLandmark = String(
        data.address ||
            data.exactLocation ||
            data.landmark ||
            locObj.address ||
            ''
    ).trim();

    const parts = [streetOrLandmark, barangay, municipality].filter(Boolean);
    return {
        fullAddress: parts.join(', '),
        barangay,
        municipality
    };
}

function enqueueAddressGeocode({ collectionName, docId, queryAddress, municipality, onGeocoded }) {
    if (!queryAddress) return;
    const cacheKey = queryAddress.toLowerCase();
    if (geocodeCache.has(cacheKey)) return;
    if (pendingGeocodeQueue.some((item) => item.cacheKey === cacheKey && item.docId === docId)) {
        return;
    }

    pendingGeocodeQueue.push({
        cacheKey,
        collectionName,
        docId,
        queryAddress,
        municipality,
        onGeocoded
    });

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
                const res = await fetch(url, {
                    headers: { Accept: 'application/json' }
                });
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
            } catch (err) {
                console.warn('Address geocoding skipped:', err);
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
                // Ignore if security rules restrict write-back; localStorage cache still works
            }
            if (typeof job.onGeocoded === 'function') {
                job.onGeocoded();
            }
        }
    }

    geocodeWorkerActive = false;
}

export async function loadSpatialAndRegisteredAbtcs() {
    const coordsMap = {};
    const facilitiesById = new Map();
    const registeredFacilities = [];

    try {
        const response = await fetch('../../assets/data/facility-mapping.json');
        if (response.ok) {
            const data = await response.json();
            if (data && Array.isArray(data.facilities)) {
                data.facilities.forEach((facility) => {
                    const lat = Number(facility.latitude);
                    const lng = Number(facility.longitude);
                    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) return;

                    if (facility.facility_name) {
                        coordsMap[facility.facility_name.trim().toLowerCase()] = { lat, lng };
                    }
                    if (facility.municipality) {
                        coordsMap[facility.municipality.trim().toLowerCase()] = { lat, lng };
                    }
                });
            }
        }
    } catch (error) {
        console.warn('Error loading facility-mapping.json:', error);
    }

    try {
        const facSnap = await getDocs(collection(db, 'facilities'));
        facSnap.forEach((docSnap) => {
            const d = docSnap.data();
            const roleType = String(d.type || d.facilityType || d.module || '').toUpperCase();
            if (roleType === 'PHO' || roleType === 'PVO') return;

            const statusLower = String(d.status || 'active').toLowerCase();
            if (statusLower === 'inactive' || statusLower === 'deactivated') return;

            const mun = String(
                d.address?.cityMunicipality ||
                    d.address?.city ||
                    d.municipality ||
                    d.city ||
                    d.location?.municipality ||
                    ''
            ).trim();
            const barangay = String(d.address?.barangay || d.barangay || '').trim();
            const street = String(d.address?.street || d.streetAddress || d.addressLine || '').trim();
            const fullAddress = [street, barangay, mun].filter(Boolean).join(', ');

            const facName = String(
                d.facilityName || d.name || (mun ? `${mun} ABTC` : docSnap.id)
            ).trim();

            const rawLat = Number(
                d.coordinates?.lat ??
                    d.coordinates?.latitude ??
                    d.location?.latitude ??
                    d.location?.lat ??
                    d.latitude ??
                    d.lat ??
                    0
            );
            const rawLng = Number(
                d.coordinates?.lng ??
                    d.coordinates?.longitude ??
                    d.location?.longitude ??
                    d.location?.lng ??
                    d.longitude ??
                    d.lng ??
                    0
            );

            let resolvedCoords =
                Number.isFinite(rawLat) && Number.isFinite(rawLng) && rawLat !== 0 && rawLng !== 0
                    ? { lat: rawLat, lng: rawLng }
                    : null;

            if (!resolvedCoords && fullAddress && geocodeCache.has(fullAddress.toLowerCase())) {
                resolvedCoords = geocodeCache.get(fullAddress.toLowerCase());
            }
            if (!resolvedCoords) {
                const byName = resolveLocationCoordinates(facName, coordsMap, null);
                if (byName !== FALLBACK_LOCATION) resolvedCoords = byName;
            }
            if (!resolvedCoords && mun) {
                const byMun = resolveLocationCoordinates(mun, coordsMap, null);
                if (byMun !== FALLBACK_LOCATION) resolvedCoords = byMun;
            }
            if (!resolvedCoords) {
                resolvedCoords = FALLBACK_LOCATION;
            }

            if (resolvedCoords !== FALLBACK_LOCATION) {
                if (facName) coordsMap[facName.toLowerCase()] = resolvedCoords;
                if (mun && !coordsMap[mun.toLowerCase()]) {
                    coordsMap[mun.toLowerCase()] = resolvedCoords;
                }
            }

            const facRecord = {
                id: docSnap.id,
                name: facName,
                municipality: mun || 'Iloilo',
                address: fullAddress || mun || 'Iloilo Province',
                lat: resolvedCoords.lat,
                lng: resolvedCoords.lng
            };

            facilitiesById.set(docSnap.id, facRecord);
            registeredFacilities.push(facRecord);
        });
    } catch (err) {
        console.warn('Firestore facilities load warning:', err);
    }

    registeredFacilities.sort((a, b) => a.name.localeCompare(b.name));
    return { coordsMap, facilitiesById, registeredFacilities };
}

export function resolveLocationCoordinates(placeName, coordsMap, fallbackCoords = null) {
    if (
        fallbackCoords &&
        Number.isFinite(fallbackCoords.lat) &&
        Number.isFinite(fallbackCoords.lng) &&
        fallbackCoords.lat !== 0 &&
        fallbackCoords.lng !== 0
    ) {
        return fallbackCoords;
    }
    if (!placeName) return FALLBACK_LOCATION;

    const rawLower = String(placeName).trim().toLowerCase();
    if (geocodeCache.has(rawLower)) {
        return geocodeCache.get(rawLower);
    }

    const clean = rawLower
        .replace(/^municipality of\s+/i, '')
        .replace(/\s+city$/i, '')
        .trim();

    if (coordsMap[clean]) return coordsMap[clean];

    for (const [key, coords] of Object.entries(coordsMap)) {
        if (clean.includes(key) || key.includes(clean)) {
            return coords;
        }
    }

    return FALLBACK_LOCATION;
}

export async function fetchHeatmapPopulationData() {
    try {
        let querySnapshot = await getDocs(collection(db, 'population-data'));
        if (!querySnapshot || querySnapshot.empty) {
            querySnapshot = await getDocs(
                collection(db, 'pho-database', 'main', 'population-data')
            );
        }

        if (!querySnapshot || querySnapshot.empty) {
            return { totalHumanPopulation: 0, municipalityPopulations: {} };
        }

        let totalPopulationAccumulator = 0;
        const updatedMunicipalities = {};

        querySnapshot.forEach((docSnap) => {
            const data = docSnap.data();
            const docIdUpper = docSnap.id.trim().toUpperCase();

            const rawMunicipality = String(
                data.municipality ||
                    data.city ||
                    data.facilityName ||
                    data.name ||
                    (Array.isArray(data.rawData) ? data.rawData[0] : '') ||
                    docSnap.id
            ).trim();

            const labelLower = rawMunicipality.toLowerCase();
            if (labelLower.includes('municipality') || labelLower.includes('total population')) {
                return;
            }

            let rawVal =
                data.totalPopulation ??
                data.population ??
                data.humanPopulation ??
                data.total ??
                data.count ??
                data.iloiloPopulation ??
                data.value ??
                null;

            if (rawVal === null && Array.isArray(data.rawData)) {
                for (let i = 1; i < data.rawData.length; i++) {
                    const candidate = Number(String(data.rawData[i]).replace(/,/g, '').trim());
                    if (!isNaN(candidate) && candidate > 0) {
                        rawVal = candidate;
                        break;
                    }
                }
            }

            if (rawVal === null) {
                for (const [key, val] of Object.entries(data)) {
                    if (!POPULATION_FIELD_KEYS.has(key.trim().toLowerCase())) continue;
                    const parsed =
                        typeof val === 'string'
                            ? Number(val.replace(/,/g, '').trim())
                            : typeof val === 'number'
                            ? val
                            : NaN;
                    if (!isNaN(parsed) && parsed > 0) {
                        rawVal = parsed;
                        break;
                    }
                }
            }

            const cleanVal =
                typeof rawVal === 'string'
                    ? Number(rawVal.replace(/,/g, '').trim())
                    : Number(rawVal || 0);

            if (isNaN(cleanVal) || cleanVal <= 0) return;

            if (
                docIdUpper === 'ILOILO' ||
                docIdUpper === 'ILOILO_TOTAL' ||
                labelLower === 'iloilo' ||
                labelLower === 'iloilo province' ||
                labelLower === 'iloilo *'
            ) {
                totalPopulationAccumulator = cleanVal;
            } else if (rawMunicipality) {
                updatedMunicipalities[labelLower] = cleanVal;
            }
        });

        if (totalPopulationAccumulator === 0) {
            Object.values(updatedMunicipalities).forEach((val) => {
                totalPopulationAccumulator += val;
            });
        }

        return {
            totalHumanPopulation: totalPopulationAccumulator,
            municipalityPopulations: updatedMunicipalities
        };
    } catch (error) {
        console.error('Error fetching population data:', error);
        return { totalHumanPopulation: 0, municipalityPopulations: {} };
    }
}

export async function fetchHistoricalHeatmapRows(coordsMap) {
    const historicalRows = [];

    try {
        let querySnapshot = await getDocs(collection(db, 'legacy-summary'));
        if (!querySnapshot || querySnapshot.empty) {
            querySnapshot = await getDocs(
                collection(db, 'pho-database', 'main', 'legacy-summary')
            );
        }

        if (!querySnapshot || querySnapshot.empty) return historicalRows;

        querySnapshot.forEach((docSnap) => {
            const data = docSnap.data();
            const { month } = extractTemporalInfo(data);

            if (data.rawData && Array.isArray(data.rawData)) {
                const row = data.rawData;
                const cleanedMunName = String(
                    row[0] || data.facilityName || docSnap.id || ''
                ).trim();
                if (!cleanedMunName || cleanedMunName.toLowerCase().includes('abtc / health')) {
                    return;
                }
                const coords = resolveLocationCoordinates(cleanedMunName, coordsMap);
                const is24Col = row.length >= 17;
                historicalRows.push({
                    isHistorical: true,
                    Timeframe: 'Historical',
                    Year: 'Historical',
                    Month: month,
                    DateStr: null,
                    FacilityId: null,
                    FacilityName: cleanedMunName,
                    IncidentAddress: cleanedMunName,
                    Municipality: cleanedMunName,
                    Latitude: coords.lat,
                    Longitude: coords.lng,
                    'Animal Bite Cases': is24Col
                        ? Number(row[16]) || Number(row[1]) + Number(row[2]) || 0
                        : Number(row[1]) || 0
                });
            } else {
                const cleanedMunName = String(
                    data.municipality || data.facilityName || docSnap.id || ''
                ).trim();
                if (!cleanedMunName) return;
                const coords = resolveLocationCoordinates(cleanedMunName, coordsMap);
                historicalRows.push({
                    isHistorical: true,
                    Timeframe: 'Historical',
                    Year: 'Historical',
                    Month: month,
                    DateStr: null,
                    FacilityId: null,
                    FacilityName: cleanedMunName,
                    IncidentAddress: cleanedMunName,
                    Municipality: cleanedMunName,
                    Latitude: coords.lat,
                    Longitude: coords.lng,
                    'Animal Bite Cases':
                        Number(data.total || data.totalCases || data.biteCases) || 0
                });
            }
        });
    } catch (error) {
        console.error('Error fetching historical heatmap rows:', error);
    }

    return historicalRows;
}

function matchPatientToRegisteredAbtc(data, facilitiesById, registeredFacilities) {
    if (data.facilityId && facilitiesById.has(data.facilityId)) {
        return facilitiesById.get(data.facilityId);
    }

    const rawFacName = String(data.facilityName || data.abtcName || '').trim().toLowerCase();
    if (rawFacName) {
        const byName = registeredFacilities.find(
            (f) =>
                f.name.toLowerCase() === rawFacName ||
                f.name.toLowerCase().includes(rawFacName) ||
                rawFacName.includes(f.name.toLowerCase())
        );
        if (byName) return byName;
    }

    const rawMun = String(
        data.municipality ||
            data.address?.cityMunicipality ||
            data.patient?.municipality ||
            data.city ||
            ''
    )
        .trim()
        .toLowerCase();

    if (rawMun) {
        const byMun = registeredFacilities.find(
            (f) =>
                f.municipality.toLowerCase() === rawMun ||
                f.municipality.toLowerCase().includes(rawMun) ||
                rawMun.includes(f.municipality.toLowerCase())
        );
        if (byMun) return byMun;
    }

    return null;
}

export function subscribeToLiveHeatmapCases(
    { coordsMap, facilitiesById, registeredFacilities },
    onUpdate,
    onError
) {
    let lastSnapshot = null;

    const processSnapshot = (snapshot) => {
        const grouped = new Map();

        snapshot.forEach((docSnap) => {
            const data = docSnap.data();
            const statusLower = String(data.status || '').toLowerCase();

            if (
                data.claimedByAbtc === false ||
                data.abtcClaimed === false ||
                statusLower.includes('pending abtc')
            ) {
                return;
            }

            const { year, month, dateStr } = extractTemporalInfo(data);
            const matchedAbtc = matchPatientToRegisteredAbtc(
                data,
                facilitiesById,
                registeredFacilities
            );

            const facilityId = matchedAbtc ? matchedAbtc.id : data.facilityId || 'unassigned';
            const facilityName = matchedAbtc
                ? matchedAbtc.name
                : String(data.facilityName || 'Unassigned ABTC').trim();

            const { fullAddress, barangay, municipality } = extractIncidentAddress(data);
            const municipalityName =
                municipality ||
                (matchedAbtc ? matchedAbtc.municipality : 'Iloilo City');

            const explicitLat = Number(
                data.incidentLat ??
                    data.exposure?.latitude ??
                    data.exposure?.lat ??
                    data.latitude ??
                    data.location?.lat ??
                    0
            );
            const explicitLng = Number(
                data.incidentLng ??
                    data.exposure?.longitude ??
                    data.exposure?.lng ??
                    data.longitude ??
                    data.location?.lng ??
                    0
            );

            let coords = null;
            if (isValidCoord(explicitLat, explicitLng)) {
                coords = { lat: explicitLat, lng: explicitLng };
            } else if (fullAddress && geocodeCache.has(fullAddress.toLowerCase())) {
                coords = geocodeCache.get(fullAddress.toLowerCase());
            } else {
                const byIncident = resolveLocationCoordinates(
                    fullAddress || municipalityName,
                    coordsMap,
                    null
                );
                if (byIncident !== FALLBACK_LOCATION) {
                    coords = byIncident;
                } else if (matchedAbtc) {
                    coords = { lat: matchedAbtc.lat, lng: matchedAbtc.lng };
                } else {
                    coords = FALLBACK_LOCATION;
                }

                if (fullAddress && (barangay || fullAddress.includes(','))) {
                    enqueueAddressGeocode({
                        collectionName: 'patients',
                        docId: docSnap.id,
                        queryAddress: fullAddress,
                        municipality: municipalityName,
                        onGeocoded: () => {
                            if (lastSnapshot) processSnapshot(lastSnapshot);
                        }
                    });
                }
            }

            const locLabel = fullAddress || municipalityName;
            const key = `${year}__${month ?? 'na'}__${dateStr ?? 'na'}__${facilityId}__${coords.lat.toFixed(
                4
            )},${coords.lng.toFixed(4)}`;

            if (!grouped.has(key)) {
                grouped.set(key, {
                    isHistorical: false,
                    Timeframe: String(year),
                    Year: year,
                    Month: month,
                    DateStr: dateStr,
                    FacilityId: facilityId,
                    FacilityName: facilityName,
                    IncidentAddress: locLabel,
                    Municipality: municipalityName,
                    Latitude: coords.lat,
                    Longitude: coords.lng,
                    'Animal Bite Cases': 0
                });
            }

            grouped.get(key)['Animal Bite Cases'] += 1;
        });

        onUpdate(Array.from(grouped.values()));
    };

    return onSnapshot(
        collection(db, 'patients'),
        (snapshot) => {
            lastSnapshot = snapshot;
            processSnapshot(snapshot);
        },
        (error) => {
            console.error('Live heatmap stream error:', error);
            if (onError) onError(error);
        }
    );
}

export function subscribeToSabReports(
    { coordsMap, registeredFacilities },
    onUpdate,
    onError
) {
    let lastSnapshot = null;

    const processSnapshot = (snapshot) => {
        const grouped = new Map();

        snapshot.forEach((docSnap) => {
            const data = docSnap.data();
            const { year, month, dateStr } = extractTemporalInfo(data);
            const { fullAddress, barangay, municipality } = extractSabAddress(data);
            const municipalityName = municipality || data.province || 'Iloilo Province';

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
                coords = resolveLocationCoordinates(
                    fullAddress || municipalityName,
                    coordsMap,
                    null
                );

                if (fullAddress && (barangay || fullAddress.includes(','))) {
                    enqueueAddressGeocode({
                        collectionName: 'SAB_reports',
                        docId: docSnap.id,
                        queryAddress: fullAddress,
                        municipality: municipalityName,
                        onGeocoded: () => {
                            if (lastSnapshot) processSnapshot(lastSnapshot);
                        }
                    });
                }
            }

            const matchedAbtc = registeredFacilities.find(
                (f) =>
                    f.municipality.toLowerCase() === municipalityName.toLowerCase() ||
                    municipalityName.toLowerCase().includes(f.municipality.toLowerCase())
            );

            const behaviorDesc = String(
                data.behaviorObserved ||
                    (Array.isArray(data.observedBehaviors) ? data.observedBehaviors[0] : '') ||
                    data.behavior ||
                    data.animalType ||
                    'Suspicious Animal Behavior'
            ).trim();

            const animalLabel = data.animalType ? `${data.animalType}: ` : '';
            const displayLabel =
                fullAddress || `${animalLabel}${behaviorDesc}`;

            const key = `sab__${year}__${month ?? 'na'}__${dateStr ?? 'na'}__${coords.lat.toFixed(
                4
            )},${coords.lng.toFixed(4)}`;

            if (!grouped.has(key)) {
                grouped.set(key, {
                    isHistorical: false,
                    Timeframe: String(year),
                    Year: year,
                    Month: month,
                    DateStr: dateStr,
                    FacilityId: matchedAbtc ? matchedAbtc.id : null,
                    FacilityName: matchedAbtc ? matchedAbtc.name : municipalityName,
                    IncidentAddress: displayLabel,
                    Municipality: municipalityName,
                    BehaviorSummary: behaviorDesc,
                    Latitude: coords.lat,
                    Longitude: coords.lng,
                    sabCount: 0
                });
            }

            grouped.get(key).sabCount += 1;
        });

        onUpdate(Array.from(grouped.values()));
    };

    return onSnapshot(
        collection(db, 'SAB_reports'),
        (snapshot) => {
            lastSnapshot = snapshot;
            processSnapshot(snapshot);
        },
        (error) => {
            console.warn('SAB_reports stream warning:', error);
            if (onError) onError(error);
        }
    );
}

function isValidCoord(lat, lng) {
    return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
}

export async function signOutPhoHeatmap() {
    if (auth) {
        await signOut(auth);
    }
}