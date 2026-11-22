/* ==========================================================================
   CRIS PHO MODULE — HEATMAP UI CONTROLLER (pho-heatmap-ui.js)
   Handles the Leaflet map and basemap switcher, location markers and glows
   (fixed pixel size at every zoom), KPI cards, the Top Municipalities panel,
   filters, and the logout dialog.
   Data loading lives in pho-heatmap-db.js and is not changed here.
   ========================================================================== */

import {
    loadSpatialCoordinatesMap,
    fetchHeatmapPopulationData,
    fetchLegacyHeatmapRows,
    subscribeToLiveHeatmapCases,
    signOutPhoHeatmap
} from '../db/pho-heatmap-db.js';

const originalGetContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (type, attributes) {
    if (type === '2d') {
        attributes = Object.assign({}, attributes, { willReadFrequently: true });
    }
    return originalGetContext.call(this, type, attributes);
};

/* ==========================================================================
   1. CONFIGURATION
   ========================================================================== */

const MAP_CENTER = [10.90, 122.60];
const MAP_ZOOM = 9;
const FALLBACK_POPULATION = 2082616;
const TOP_MUNICIPALITY_COUNT = 5;

// Rate formula: (count / total population) x RATE_BASE
// RATE_BASE is 1,500,000 as written in the PHO formula.
const RATE_BASE = 1500000;

// Marker sizes in screen pixels. They do not change with zoom.
const GLOW_MIN_PX = 36;
const GLOW_MAX_PX = 96;
const BUBBLE_MIN_PX = 26;
const BUBBLE_MAX_PX = 40;
const MIN_INTENSITY = 0.15;

const BASEMAPS = {
    satellite: {
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        attribution: 'Tiles &copy; Esri &mdash; Esri, Maxar, Earthstar Geographics',
        labelsUrl:
            'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'
    },
    streets: {
        url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        attribution: '&copy; OpenStreetMap contributors',
        subdomains: 'abc'
    }
};

const LAYER_STYLES = {
    bite: { markerColor: '#EA6113' },
    human: { markerColor: '#C62828' },
    animal: { markerColor: '#1565C0' }
};

/* ==========================================================================
   2. STATE
   ========================================================================== */

let map = null;
let basemapLayer = null;
let labelLayer = null;
let legacyRows = [];
let liveRows = [];
let combinedData = [];
let totalHumanPopulation = 0;
let municipalityPopulations = {};
let markerLayer = null;
let yearFilter = null;
let municipalityFilter = null;
let layerFilter = null;
let populationCard = null;
let redrawTimeout = null;
let casesLoaded = false;
let loadFailed = false;
let unsubscribeLive = null;

/* ==========================================================================
   3. HELPERS
   ========================================================================== */

const $ = (id) => document.getElementById(id);

const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[c]));

const num = (value) => Number(value) || 0;

const isValidCoord = (lat, lng) =>
    Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;

const ratePerBase = (count, population) =>
    population > 0 ? (count / population) * RATE_BASE : 0;

const formatRate = (value) =>
    value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function setText(id, value) {
    const el = $(id);
    if (el) el.textContent = value;
}

function setHidden(id, hidden) {
    const el = $(id);
    if (el) el.hidden = hidden;
}

function currentLayer() {
    return layerFilter ? layerFilter.value : 'bite';
}

function metricValue(row, layer) {
    if (layer === 'human') return num(row['Human Rabies Deaths']);
    if (layer === 'animal') return num(row['Animal Rabies Deaths']);
    return num(row['Animal Bite Cases']);
}

/* ==========================================================================
   4. MAP & BASEMAP CONTROLS
   ========================================================================== */

function initializeMap() {
    map = L.map('map', { zoomControl: false, preferCanvas: true });
    L.control.zoom({ position: 'topleft' }).addTo(map);
    L.control.scale({ position: 'bottomright', imperial: false }).addTo(map);

    map.createPane('labels');
    const labelPane = map.getPane('labels');
    labelPane.style.zIndex = 650;
    labelPane.style.pointerEvents = 'none';

    markerLayer = L.layerGroup().addTo(map);
    map.setView(MAP_CENTER, MAP_ZOOM);
    setBasemap('satellite');
    setTimeout(() => {
        if (map) map.invalidateSize();
    }, 300);
}

function setBasemap(key) {
    const config = BASEMAPS[key];
    if (!config || !map) return;

    if (basemapLayer) map.removeLayer(basemapLayer);
    if (labelLayer) {
        map.removeLayer(labelLayer);
        labelLayer = null;
    }

    basemapLayer = L.tileLayer(config.url, {
        maxZoom: 19,
        attribution: config.attribution,
        subdomains: config.subdomains || 'abc'
    }).addTo(map);

    if (config.labelsUrl) {
        labelLayer = L.tileLayer(config.labelsUrl, { maxZoom: 19, pane: 'labels' }).addTo(map);
    }

    document.querySelectorAll('[data-basemap]').forEach((btn) => {
        const active = btn.dataset.basemap === key;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
}

function fitToData() {
    if (!map) return;
    const points = getFilteredData()
        .map((row) => [Number(row.Latitude), Number(row.Longitude)])
        .filter(([lat, lng]) => isValidCoord(lat, lng));

    if (points.length) {
        map.fitBounds(points, { padding: [40, 40] });
    } else {
        map.setView(MAP_CENTER, MAP_ZOOM);
    }
}

/* ==========================================================================
   5. DATA MERGING & FILTERS
   ========================================================================== */

function mergeHeatmapDatasets() {
    const mergedMap = new Map();

    [...legacyRows, ...liveRows].forEach((row) => {
        const key = `${row.Year}__${String(row.Municipality || '').trim().toLowerCase()}`;
        if (!mergedMap.has(key)) {
            mergedMap.set(key, { ...row });
        } else {
            const existing = mergedMap.get(key);
            existing['Animal Bite Cases'] += num(row['Animal Bite Cases']);
            existing['Human Rabies Deaths'] += num(row['Human Rabies Deaths']);
            existing['Animal Rabies Deaths'] += num(row['Animal Rabies Deaths']);
        }
    });

    combinedData = Array.from(mergedMap.values());
    populateFilters();
    refreshMap();
}

function populateFilters() {
    const prevYear = yearFilter ? yearFilter.value : 'All';
    const prevMun = municipalityFilter ? municipalityFilter.value : 'All';

    if (yearFilter) {
        const years = [...new Set(combinedData.map((item) => item.Year))].sort((a, b) => b - a);
        yearFilter.innerHTML = '<option value="All">All Years</option>';
        years.forEach((year) => {
            const option = document.createElement('option');
            option.value = String(year);
            option.textContent = String(year);
            yearFilter.appendChild(option);
        });
        if (prevYear !== 'All' && years.map(String).includes(prevYear)) {
            yearFilter.value = prevYear;
        }
    }

    if (municipalityFilter) {
        const municipalities = [...new Set(combinedData.map((item) => item.Municipality))].sort();
        municipalityFilter.innerHTML = '<option value="All">All Municipalities</option>';
        municipalities.forEach((mun) => {
            const option = document.createElement('option');
            option.value = mun;
            option.textContent = mun;
            municipalityFilter.appendChild(option);
        });
        if (prevMun !== 'All' && municipalities.includes(prevMun)) {
            municipalityFilter.value = prevMun;
        }
    }
}

function getFilteredData() {
    let filtered = [...combinedData];
    if (yearFilter && yearFilter.value !== 'All') {
        filtered = filtered.filter((item) => String(item.Year) === yearFilter.value);
    }
    if (municipalityFilter && municipalityFilter.value !== 'All') {
        const selected = municipalityFilter.value.trim().toLowerCase();
        filtered = filtered.filter(
            (item) => String(item.Municipality).trim().toLowerCase() === selected
        );
    }
    return filtered;
}

/* ==========================================================================
   6. KPI CARDS
   Each rate = (count / total population) x RATE_BASE
   - Prevalence Rate: animal bite cases
   - Incidents Rate:  animal bite cases
   - Mortality Rate:  human rabies deaths
   ========================================================================== */

function updateHumanPopulationCard() {
    const card = populationCard || $('humanPopulation');
    if (!card) return;

    if (municipalityFilter && municipalityFilter.value !== 'All') {
        const munPop = municipalityPopulations[municipalityFilter.value.trim().toLowerCase()] || 0;
        card.textContent = (munPop > 0 ? munPop : totalHumanPopulation).toLocaleString();
    } else {
        card.textContent = totalHumanPopulation.toLocaleString();
    }
}

function getActivePopulation(municipalitiesInData) {
    let population = 0;

    if (municipalityFilter && municipalityFilter.value !== 'All') {
        population =
            municipalityPopulations[municipalityFilter.value.trim().toLowerCase()] || 0;
    } else if (totalHumanPopulation > 0) {
        population = totalHumanPopulation;
    } else {
        municipalitiesInData.forEach((mun) => {
            population += municipalityPopulations[mun] || 0;
        });
    }

    return population > 0 ? population : FALLBACK_POPULATION;
}

function updateStatistics(data) {
    updateHumanPopulationCard();

    let biteTotal = 0;
    let deathTotal = 0;
    const municipalitiesInData = new Set();

    (data || []).forEach((row) => {
        biteTotal += num(row['Animal Bite Cases']);
        deathTotal += num(row['Human Rabies Deaths']);
        if (row.Municipality) {
            municipalitiesInData.add(row.Municipality.trim().toLowerCase());
        }
    });

    const population = getActivePopulation(municipalitiesInData);

    setText('prevalenceRate', formatRate(ratePerBase(biteTotal, population)));
    setText('incidentsRate', formatRate(ratePerBase(biteTotal, population)));
    setText('mortalityRate', formatRate(ratePerBase(deathTotal, population)));
}

/* ==========================================================================
   7. TOP MUNICIPALITIES PANEL
   ========================================================================== */

function updateTopMunicipalities(data) {
    const panel = $('topMunicipalities');
    if (!panel) return;

    const totals = {};
    (data || []).forEach((row) => {
        if (!row.Municipality) return;
        totals[row.Municipality] = (totals[row.Municipality] || 0) + num(row['Animal Bite Cases']);
    });

    const ranking = Object.entries(totals)
        .map(([municipality, total]) => ({ municipality, total }))
        .filter((item) => item.total > 0)
        .sort((a, b) => b.total - a.total)
        .slice(0, TOP_MUNICIPALITY_COUNT);

    panel.innerHTML = ranking.length
        ? ranking
              .map(
                  (item, index) => `
        <div class="top-item">
            <span class="rank">${index + 1}</span>
            <span class="name" title="${esc(item.municipality)}">${esc(item.municipality)}</span>
            <strong class="count">${item.total.toLocaleString()}</strong>
        </div>`
              )
              .join('')
        : '<p class="panel-empty">No bite cases recorded for this selection.</p>';
}

/* ==========================================================================
   8. MAP MARKERS
   Records at the same coordinates are grouped into one location.
   Glow and bubble sizes are fixed screen pixels, so they look the same at
   every zoom level. Points are placed at their exact coordinates.
   ========================================================================== */

function groupByLocation(data, layer) {
    const groups = new Map();

    data.forEach((row) => {
        const lat = Number(row.Latitude);
        const lng = Number(row.Longitude);
        if (!isValidCoord(lat, lng)) return;

        const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
        if (!groups.has(key)) {
            groups.set(key, { lat, lng, rows: [], value: 0 });
        }

        const group = groups.get(key);
        group.rows.push(row);
        group.value += metricValue(row, layer);
    });

    return Array.from(groups.values());
}

function buildLocationPopup(location) {
    const first = location.rows[0];
    const title =
        location.rows.length === 1
            ? esc(first.Municipality)
            : `${esc(first.Municipality)} (${location.rows.length} records)`;

    const bodyRows = [...location.rows]
        .sort((a, b) => num(b.Year) - num(a.Year))
        .map(
            (row) => `
            <tr>
                <td>${esc(row.Year)}</td>
                <td>${num(row['Animal Bite Cases']).toLocaleString()}</td>
                <td>${num(row['Human Rabies Deaths']).toLocaleString()}</td>
                <td>${num(row['Animal Rabies Deaths']).toLocaleString()}</td>
            </tr>`
        )
        .join('');

    return `
        <div class="popup-title">${title}</div>
        <table class="popup-table">
            <thead>
                <tr><th>Year</th><th>Bites</th><th>Human deaths</th><th>Animal deaths</th></tr>
            </thead>
            <tbody>${bodyRows}</tbody>
        </table>`;
}

function clearMap() {
    if (markerLayer) markerLayer.clearLayers();
}

function drawHeatmap(data) {
    clearMap();
    if (!map || !data || data.length === 0) return;

    const layer = currentLayer();
    const style = LAYER_STYLES[layer] || LAYER_STYLES.bite;
    const locations = groupByLocation(data, layer);
    if (locations.length === 0) return;

    const maxValue = Math.max(1, ...locations.map((loc) => loc.value));
    const bounds = [];

    locations.forEach((loc) => {
        bounds.push([loc.lat, loc.lng]);

        if (loc.value <= 0) {
            markerLayer.addLayer(
                L.marker([loc.lat, loc.lng], {
                    icon: L.divIcon({
                        className: 'hm-icon',
                        html: '<span class="hm-dot"></span>',
                        iconSize: [12, 12],
                        iconAnchor: [6, 6]
                    }),
                    keyboard: false
                })
            );
            return;
        }

        const intensity = Math.max(loc.value / maxValue, MIN_INTENSITY);
        const glowPx = Math.round(GLOW_MIN_PX + (GLOW_MAX_PX - GLOW_MIN_PX) * intensity);
        const bubblePx = Math.round(BUBBLE_MIN_PX + (BUBBLE_MAX_PX - BUBBLE_MIN_PX) * intensity);
        const alpha = (0.35 + 0.5 * intensity).toFixed(2);

        markerLayer.addLayer(
            L.marker([loc.lat, loc.lng], {
                icon: L.divIcon({
                    className: 'hm-icon',
                    html: `<span class="hm-glow" style="--glow-size:${glowPx}px;--glow-color:${style.markerColor};--glow-alpha:${alpha}"></span>`,
                    iconSize: [glowPx, glowPx],
                    iconAnchor: [glowPx / 2, glowPx / 2]
                }),
                interactive: false,
                keyboard: false
            })
        );

        const bubble = L.marker([loc.lat, loc.lng], {
            icon: L.divIcon({
                className: 'hm-icon',
                html: `<span class="hm-bubble" style="--bubble-size:${bubblePx}px;--bubble-color:${style.markerColor}">${esc(loc.value.toLocaleString())}</span>`,
                iconSize: [bubblePx, bubblePx],
                iconAnchor: [bubblePx / 2, bubblePx / 2]
            }),
            keyboard: false,
            riseOnHover: true
        });

        bubble.bindPopup(buildLocationPopup(loc), { className: 'heat-popup' });
        markerLayer.addLayer(bubble);
    });

    if (bounds.length > 0) {
        map.fitBounds(bounds, { padding: [40, 40] });
    }
}

/* ==========================================================================
   9. LEGEND, MAP STATES & REFRESH
   ========================================================================== */

function updateLegend() {
    const active = currentLayer();
    document.querySelectorAll('[data-legend]').forEach((item) => {
        item.classList.toggle('is-active', item.dataset.legend === active);
    });
}

function updateMapState(data) {
    if (!casesLoaded) {
        setHidden('mapLoading', false);
        setHidden('mapEmpty', true);
        return;
    }

    setHidden('mapLoading', true);

    if (loadFailed) {
        setText('mapEmptyText', 'Unable to load case data. Please refresh the page.');
        setHidden('mapEmpty', false);
        return;
    }

    if (!data || data.length === 0) {
        setText(
            'mapEmptyText',
            combinedData.length
                ? 'No cases match the selected filters.'
                : 'No case records are available yet.'
        );
        setHidden('mapEmpty', false);
        return;
    }

    setHidden('mapEmpty', true);
}

function refreshMap() {
    clearTimeout(redrawTimeout);
    redrawTimeout = setTimeout(() => {
        if (!map) return;
        const filteredData = getFilteredData();
        updateStatistics(filteredData);
        updateTopMunicipalities(filteredData);
        updateLegend();
        drawHeatmap(filteredData);
        updateMapState(filteredData);
    }, 100);
}

/* ==========================================================================
   10. LOGOUT DIALOG
   ========================================================================== */

function setupLogoutModal() {
    const logoutBtn = $('logout-btn');
    const modal = $('logoutModal');
    const cancelBtn = $('logoutCancelBtn');
    const confirmBtn = $('logoutConfirmBtn');
    if (!modal) return;

    const openModal = () => {
        modal.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
    };
    const closeModal = () => {
        modal.classList.remove('open');
        modal.setAttribute('aria-hidden', 'true');
    };

    logoutBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        openModal();
    });
    cancelBtn?.addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeModal();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.classList.contains('open')) closeModal();
    });

    confirmBtn?.addEventListener('click', async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Logging out...';
        try {
            await signOutPhoHeatmap();
        } catch (err) {
            console.error('Sign out error:', err);
        } finally {
            ['userUid', 'userEmail', 'userRole', 'userDesignation', 'userStatus'].forEach((key) =>
                localStorage.removeItem(key)
            );
            window.location.href = 'pho-login.html';
        }
    });
}

/* ==========================================================================
   11. CONTROLS & BOOTSTRAP
   ========================================================================== */

function initializeControls() {
    yearFilter = $('yearFilter');
    municipalityFilter = $('municipalityFilter');
    layerFilter = $('layerFilter');
    populationCard = $('humanPopulation');

    yearFilter?.addEventListener('change', refreshMap);
    municipalityFilter?.addEventListener('change', refreshMap);
    layerFilter?.addEventListener('change', refreshMap);

    document.querySelectorAll('[data-basemap]').forEach((btn) =>
        btn.addEventListener('click', () => setBasemap(btn.dataset.basemap))
    );
    $('resetViewBtn')?.addEventListener('click', fitToData);
}

window.addEventListener('resize', () => {
    if (map) map.invalidateSize();
});

document.addEventListener('DOMContentLoaded', async () => {
    setupLogoutModal();
    updateMapState(null);

    try {
        const spatialMaps = await loadSpatialCoordinatesMap();
        initializeMap();
        initializeControls();

        const popResult = await fetchHeatmapPopulationData();
        totalHumanPopulation = popResult.totalHumanPopulation;
        municipalityPopulations = popResult.municipalityPopulations;
        updateHumanPopulationCard();

        legacyRows = await fetchLegacyHeatmapRows(spatialMaps.coordsMap);

        if (unsubscribeLive) unsubscribeLive();
        unsubscribeLive = subscribeToLiveHeatmapCases(
            spatialMaps,
            (liveCases) => {
                liveRows = liveCases;
                casesLoaded = true;
                mergeHeatmapDatasets();
            },
            () => {
                liveRows = [];
                casesLoaded = true;
                mergeHeatmapDatasets();
            }
        );
    } catch (err) {
        console.error('Critical initialization failure:', err);
        loadFailed = true;
        casesLoaded = true;
        refreshMap();
    }
});