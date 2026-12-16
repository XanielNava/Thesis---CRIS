/* ==========================================================================
   CRIS ABTC MODULE — FACILITY SETUP UI CONTROLLER (abtc-setup-ui.js)
   Two-way sync between address inputs, pin/map camera, GPS, & auto-acronym
   ========================================================================== */

import { submitAbtcFacilityApplication } from '../db/abtc-setup-db.js';

const $ = (id) => document.getElementById(id);

const ILOILO_DEFAULT = { lat: 10.7202, lng: 122.5621, zoom: 10 };

let mapInstance = null;
let pinMarker = null;
let geocodeTimer = null;
let isSyncingFromMapOrGps = false;

function setGeoStatus(message, type = 'muted') {
    const statusEl = $('setupGeoStatus');
    if (!statusEl) return;
    statusEl.className = 'geo-status';
    if (type === 'success') statusEl.classList.add('geo-status--success');
    if (type === 'error') statusEl.classList.add('geo-status--error');
    statusEl.textContent = message;
}

function buildMunicipalityCode(cityName = '') {
    const cleaned = cityName
        .toLowerCase()
        .replace(/\b(city of|municipality of|city)\b/g, ' ')
        .replace(/[^a-z\s]/g, ' ')
        .trim();

    if (!cleaned) return '';
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length === 1) {
        return words[0].slice(0, 3).toUpperCase();
    }
    return words.map((w) => w[0]).join('').slice(0, 3).toUpperCase();
}

function buildFacilityInitials(facilityName = '') {
    const stopWords = new Set(['of', 'the', 'and', 'at', 'in', 'for', 'an', 'a']);
    const words = facilityName
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter((w) => w && !stopWords.has(w.toLowerCase()));

    if (!words.length) return '';
    if (words.length === 1) {
        return words[0].slice(0, 3).toUpperCase();
    }
    return words.map((w) => w[0]).join('').slice(0, 4).toUpperCase();
}

function generateFacilityAcronym() {
    const codeInput = $('abtcCode');
    if (!codeInput) return;

    const initials = buildFacilityInitials($('abtcName')?.value || '');
    const muniCode = buildMunicipalityCode($('abtcCity')?.value || '');

    codeInput.value = initials && muniCode
        ? `${initials}-${muniCode}`
        : (initials || muniCode);
}

function extractAddressParts(addr = {}) {
    const street = [
        addr.house_number,
        addr.road || addr.street || addr.pedestrian || addr.footway || addr.neighbourhood
    ]
        .filter(Boolean)
        .join(' ')
        .trim();

    const barangay = (
        addr.suburb ||
        addr.village ||
        addr.quarter ||
        addr.barangay ||
        addr.hamlet ||
        ''
    ).trim();

    const city = (
        addr.city ||
        addr.town ||
        addr.municipality ||
        addr.county ||
        ''
    ).trim();

    const province = (
        addr.state ||
        addr.province ||
        addr.region ||
        $('abtcProvince')?.value.trim() ||
        'Iloilo'
    ).trim();

    return { street, barangay, city, province };
}

function applyReverseGeocodeToInputs({ street, barangay, city, province }) {
    isSyncingFromMapOrGps = true;
    try {
        if (street && $('abtcStreet')) $('abtcStreet').value = street;
        if (barangay && $('abtcBarangay')) $('abtcBarangay').value = barangay;
        if (city && $('abtcCity')) $('abtcCity').value = city;
        if (province && $('abtcProvince')) $('abtcProvince').value = province;
        generateFacilityAcronym();
    } finally {
        setTimeout(() => {
            isSyncingFromMapOrGps = false;
        }, 0);
    }
}

async function reverseGeocodeCoords(lat, lng, baseStatusText = '') {
    try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=json&addressdetails=1&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}`;
        const response = await fetch(url, { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error('Reverse geocode failed');

        const data = await response.json();
        const parts = extractAddressParts(data?.address);
        applyReverseGeocodeToInputs(parts);

        const summary = [parts.street, parts.barangay, parts.city, parts.province]
            .filter(Boolean)
            .join(', ');

        if (summary) {
            setGeoStatus(
                `${baseStatusText ? baseStatusText + ' ' : ''}Address updated: ${summary}.`,
                'success'
            );
        } else if (baseStatusText) {
            setGeoStatus(baseStatusText, 'success');
        }
    } catch (_) {
        if (baseStatusText) {
            setGeoStatus(
                `${baseStatusText} (Could not auto-fill address text; verify fields manually.)`,
                'success'
            );
        }
    }
}

function setPinAndCamera(lat, lng, {
    zoomLevel = null,
    reverseLookup = false,
    statusText = null,
    statusType = 'success'
} = {}) {
    const parsedLat = Number(lat);
    const parsedLng = Number(lng);
    if (Number.isNaN(parsedLat) || Number.isNaN(parsedLng)) return;

    if ($('abtcLatitude')) $('abtcLatitude').value = parsedLat.toFixed(6);
    if ($('abtcLongitude')) $('abtcLongitude').value = parsedLng.toFixed(6);

    if (mapInstance) {
        const targetZoom = zoomLevel ?? Math.max(mapInstance.getZoom(), 16);
        mapInstance.setView([parsedLat, parsedLng], targetZoom);

        if (!pinMarker) {
            pinMarker = L.marker([parsedLat, parsedLng], { draggable: true }).addTo(mapInstance);
            pinMarker.on('dragend', () => {
                const pos = pinMarker.getLatLng();
                setPinAndCamera(pos.lat, pos.lng, {
                    reverseLookup: true,
                    statusText: `Pin moved to ${pos.lat.toFixed(6)}, ${pos.lng.toFixed(6)}.`,
                    statusType: 'success'
                });
            });
        } else {
            pinMarker.setLatLng([parsedLat, parsedLng]);
        }
    }

    if (reverseLookup) {
        reverseGeocodeCoords(parsedLat, parsedLng, statusText || '');
    } else if (statusText) {
        setGeoStatus(statusText, statusType);
    }
}

function initFacilityMap() {
    if (!window.L || !$('abtcFacilityMap')) return;

    mapInstance = L.map('abtcFacilityMap').setView([ILOILO_DEFAULT.lat, ILOILO_DEFAULT.lng], ILOILO_DEFAULT.zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors'
    }).addTo(mapInstance);

    mapInstance.on('click', (e) => {
        setPinAndCamera(e.latlng.lat, e.latlng.lng, {
            reverseLookup: true,
            statusText: `Pinned at ${e.latlng.lat.toFixed(6)}, ${e.latlng.lng.toFixed(6)}.`,
            statusType: 'success'
        });
    });
}

function buildAddressQuery() {
    return [
        $('abtcStreet')?.value.trim(),
        $('abtcBarangay')?.value.trim(),
        $('abtcCity')?.value.trim(),
        $('abtcProvince')?.value.trim() || 'Iloilo',
        'Philippines'
    ]
        .filter(Boolean)
        .join(', ');
}

async function geocodeAddressToMap() {
    if (isSyncingFromMapOrGps) return;

    const city = $('abtcCity')?.value.trim();
    const barangay = $('abtcBarangay')?.value.trim();
    const street = $('abtcStreet')?.value.trim();
    if (!city && !barangay && !street) return;

    const query = buildAddressQuery();
    setGeoStatus('Moving map camera to entered address...', 'muted');

    try {
        const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`;
        const response = await fetch(url, { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error('Geocoding request failed');

        const results = await response.json();
        if (Array.isArray(results) && results.length > 0) {
            const match = results[0];
            setPinAndCamera(match.lat, match.lon, {
                zoomLevel: 16,
                reverseLookup: false,
                statusText: `Map centered on "${query}". Drag or click pin to refine.`,
                statusType: 'success'
            });
        } else {
            setGeoStatus(
                'Address not matched automatically. Click or drag the pin on the map to set exact location.',
                'error'
            );
        }
    } catch (_) {
        setGeoStatus(
            'Could not look up address automatically. Click or drag the pin on the map.',
            'error'
        );
    }
}

function scheduleAddressGeocode() {
    if (isSyncingFromMapOrGps) return;
    clearTimeout(geocodeTimer);
    geocodeTimer = setTimeout(geocodeAddressToMap, 650);
}

function detectDeviceLocation() {
    if (!navigator.geolocation) {
        setGeoStatus('Geolocation is not supported by this browser.', 'error');
        return;
    }

    setGeoStatus('Fetching current device location and updating address...', 'muted');

    navigator.geolocation.getCurrentPosition(
        (position) => {
            const { latitude, longitude, accuracy } = position.coords;
            setPinAndCamera(latitude, longitude, {
                zoomLevel: 17,
                reverseLookup: true,
                statusText: `Device location locked (${latitude.toFixed(6)}, ${longitude.toFixed(6)}, ±${Math.round(accuracy || 0)}m).`,
                statusType: 'success'
            });
        },
        (error) => {
            const messages = {
                1: 'Location permission denied. Type the address or pin the location on the map.',
                2: 'Device position unavailable. Type the address or pin the location on the map.',
                3: 'Location request timed out. Type the address or pin the location on the map.'
            };
            setGeoStatus(messages[error.code] || 'Unable to fetch device location.', 'error');
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
}

async function handleSetupSubmit(e) {
    e.preventDefault();

    generateFacilityAcronym();

    const password = $('abtcPassword')?.value || '';
    const confirmPassword = $('confirmAbtcPassword')?.value || '';

    if (password !== confirmPassword) {
        alert('Validation Error: Passwords do not match.');
        return;
    }

    if (password.length < 6) {
        alert('Validation Error: Password must be at least 6 characters long.');
        return;
    }

    const finalLat = parseFloat($('abtcLatitude')?.value);
    const finalLng = parseFloat($('abtcLongitude')?.value);

    if (Number.isNaN(finalLat) || Number.isNaN(finalLng)) {
        alert('Location Required: Please enter your facility address or pin your location on the map before submitting.');
        return;
    }

    const applicationData = {
        email: $('abtcEmail')?.value.trim() || '',
        facilityName: $('abtcName')?.value.trim() || '',
        acronym: $('abtcCode')?.value.toUpperCase().trim() || '',
        facilityType: $('abtcType')?.value || '',
        street: $('abtcStreet')?.value.trim() || '',
        barangay: $('abtcBarangay')?.value.trim() || '',
        city: $('abtcCity')?.value.trim() || '',
        province: $('abtcProvince')?.value.trim() || 'Iloilo',
        lat: finalLat,
        lng: finalLng,
        contactPerson: $('abtcContactPerson')?.value.trim() || '',
        position: $('abtcPosition')?.value.trim() || '',
        phone: $('abtcPhone')?.value.trim() || '',
        dohLto: $('abtcDohLto')?.value.trim() || '',
        ownershipType: $('abtcOwnership')?.value || '',
        hasColdChain: Boolean($('abtcColdChainCheck')?.checked)
    };

    const submitBtn = e.target.querySelector('.btn-submit');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Submitting Application...';
    }

    try {
        const result = await submitAbtcFacilityApplication(applicationData, password);
        alert(
            `Registration Submitted!\nFacility: ${result.facilityName} (${result.acronym})\nPinned Coordinates: ${result.lat}, ${result.lng}\n\nYour application is now pending verification by the PHO Administrator.`
        );
        window.location.href = 'abtc-login.html';
    } catch (error) {
        console.error('Facility setup submission error:', error);
        alert('Setup Failed: ' + error.message);
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Submit Application for Review';
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    initFacilityMap();

    ['abtcName', 'abtcCity'].forEach((id) => {
        $(id)?.addEventListener('input', generateFacilityAcronym);
        $(id)?.addEventListener('change', generateFacilityAcronym);
    });

    ['abtcStreet', 'abtcBarangay', 'abtcCity', 'abtcProvince'].forEach((id) => {
        $(id)?.addEventListener('input', scheduleAddressGeocode);
        $(id)?.addEventListener('change', geocodeAddressToMap);
    });

    $('btnDetectGpsSetup')?.addEventListener('click', detectDeviceLocation);
    $('abtcSetupForm')?.addEventListener('submit', handleSetupSubmit);
});