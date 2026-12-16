/* ==========================================================================
   CRIS PHO MODULE — HEATMAP UI CONTROLLER (pho-heatmap-ui.js)
   Handles the Leaflet map and basemap switcher, the density heatmap (fixed
   screen-pixel radius at every zoom level), location popups, KPI cards, the
   Top Municipalities panel, filters, and the logout dialog.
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

// KPI formulas (rate = count / total population x base)
//   Prevalence Rate : (rabies cases / total population) x 1,500,000
//   Incidents Rate  : (new animal bite cases / total population) x 100,000
//   Mortality Rate  : (deaths from animal bites or rabies / total population) x 100,000
const PREVALENCE_BASE = 1500000;
const INCIDENCE_BASE = 100000;
const MORTALITY_BASE = 100000;

// Heat blob radius and invisible click area, in screen pixels (zoom-independent)
const HEAT_RADIUS_PX = 30;
const HIT_RADIUS_PX = 14;
const MIN_WEIGHT = 0.2;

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

// Colour stops from low (edge) to high (core), per layer
const PALETTES = {
    bite: [
        [0.0, '#FFF3B0'],
        [0.25, '#FFC857'],
        [0.5, '#FB8C2A'],
        [0.75, '#E8431A'],
        [1.0, '#B01010']
    ],
    human: [
        [0.0, '#FDE2E4'],
        [0.3, '#F28B9B'],
        [0.6, '#D62828'],
        [1.0, '#5C0A12']
    ],
    animal: [
        [0.0, '#DCEBFF'],
        [0.3, '#7FB3F0'],
        [0.6, '#1565C0'],
        [1.0, '#0A2463']
    ]
};

const LEGEND_COLORS = {
    bite: '#EA6113',
    human: '#C62828',
    animal: '#1565C0'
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
let heatLayer = null;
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

const rate = (count, population, base) =>
    population > 0 ? (count / population) * base : 0;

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
   4. DENSITY HEAT LAYER (canvas, fixed pixel radius)
   The field is accumulated as alpha in an offscreen canvas, then coloured
   through a palette lookup table. Radius is in screen pixels, so the blobs
   keep the same size at every zoom level.
   ========================================================================== */

function hexToRgb(hex) {
    const n = parseInt(hex.replace('#', ''), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function buildPaletteLut(stops) {
    const parsed = stops.map(([pos, hex]) => [pos, hexToRgb(hex)]);
    const lut = new Array(256);

    for (let i = 0; i < 256; i++) {
        const t = i / 255;

        let j = 0;
        while (j < parsed.length - 2 && t > parsed[j + 1][0]) j++;

        const [p0, c0] = parsed[j];
        const [p1, c1] = parsed[j + 1];
        const k = p1 === p0 ? 0 : Math.min(1, Math.max(0, (t - p0) / (p1 - p0)));
        const rgb = c0.map((v, idx) => Math.round(v + (c1[idx] - v) * k));
        const alpha = Math.round(255 * Math.min(1, 0.4 + 0.6 * t));

        lut[i] = [rgb[0], rgb[1], rgb[2], alpha];
    }
    return lut;
}

function buildBlobStamp(radius) {
    const canvas = document.createElement('canvas');
    canvas.width = radius * 2;
    canvas.height = radius * 2;
    const ctx = canvas.getContext('2d');

    const gradient = ctx.createRadialGradient(radius, radius, 0, radius, radius, radius);
    gradient.addColorStop(0, 'rgba(0,0,0,1)');
    gradient.addColorStop(0.5, 'rgba(0,0,0,0.5)');
    gradient.addColorStop(1, 'rgba(0,0,0,0)');

    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas;
}

const HeatCanvasLayer = L.Layer.extend({
    initialize(points, options) {
        L.setOptions(this, options);
        this._points = points;
    },

    onAdd(map) {
        this._map = map;
        this._canvas = L.DomUtil.create('canvas', 'hm-heat-canvas');
        this._canvas.style.position = 'absolute';
        this._canvas.style.pointerEvents = 'none';
        map.getPanes().overlayPane.appendChild(this._canvas);

        this._stamp = buildBlobStamp(this.options.radius);
        this._lut = buildPaletteLut(this.options.palette);
        this._acc = document.createElement('canvas');

        map.on('moveend zoomend viewreset resize', this._reset, this);
        this._reset();
    },

    onRemove(map) {
        map.off('moveend zoomend viewreset resize', this._reset, this);
        if (this._canvas) this._canvas.remove();
        this._canvas = null;
    },

    _reset() {
        if (!this._map || !this._canvas) return;

        const size = this._map.getSize();
        this._canvas.width = size.x;
        this._canvas.height = size.y;

        const topLeft = this._map.containerPointToLayerPoint([0, 0]);
        L.DomUtil.setPosition(this._canvas, topLeft);

        this._redraw();
    },

    _redraw() {
        const canvas = this._canvas;
        if (!canvas) return;

        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (!this._points.length) return;

        const acc = this._acc;
        acc.width = canvas.width;
        acc.height = canvas.height;
        const aCtx = acc.getContext('2d');
        aCtx.clearRect(0, 0, acc.width, acc.height);

        const R = this.options.radius;

        this._points.forEach((p) => {
            const pt = this._map.latLngToContainerPoint([p.lat, p.lng]);
            if (pt.x < -R || pt.y < -R || pt.x > canvas.width + R || pt.y > canvas.height + R) return;

            aCtx.globalAlpha = p.w;
            aCtx.drawImage(this._stamp, pt.x - R, pt.y - R);
        });

        aCtx.globalAlpha = 1;

        const image = aCtx.getImageData(0, 0, acc.width, acc.height);
        const data = image.data;
        const lut = this._lut;

        for (let i = 3; i < data.length; i += 4) {
            const a = data[i];
            if (a === 0) continue;
            const colour = lut[a];
            data[i - 3] = colour[0];
            data[i - 2] = colour[1];
            data[i - 1] = colour[2];
            data[i] = colour[3];
        }

        ctx.putImageData(image, 0, 0);
    },

    setPoints(points) {
        this._points = points;
        this._redraw();
    }
});

/* ==========================================================================
   5. MAP & BASEMAP CONTROLS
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
   6. DATA MERGING & FILTERS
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
   7. KPI CARDS
   Prevalence Rate : (rabies cases / total population) x 1,500,000
                     rabies cases = human rabies deaths + animal rabies deaths
   Incidents Rate  : (new animal bite cases / total population) x 100,000
   Mortality Rate  : (deaths from animal bites or rabies / total population) x 100,000
                     deaths = human rabies deaths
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

    let biteCases = 0;
    let rabiesCases = 0;
    let rabiesDeaths = 0;
    const municipalitiesInData = new Set();

    (data || []).forEach((row) => {
        biteCases += num(row['Animal Bite Cases']);
        rabiesDeaths += num(row['Human Rabies Deaths']);
        rabiesCases += num(row['Human Rabies Deaths']) + num(row['Animal Rabies Deaths']);
        if (row.Municipality) {
            municipalitiesInData.add(row.Municipality.trim().toLowerCase());
        }
    });

    const population = getActivePopulation(municipalitiesInData);

    setText('prevalenceRate', formatRate(rate(rabiesCases, population, PREVALENCE_BASE)));
    setText('incidentsRate', formatRate(rate(biteCases, population, INCIDENCE_BASE)));
    setText('mortalityRate', formatRate(rate(rabiesDeaths, population, MORTALITY_BASE)));
}

/* ==========================================================================
   8. TOP MUNICIPALITIES PANEL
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
   9. HEATMAP DRAWING
   Records at the same coordinates are grouped into one location. The density
   field and the click areas use fixed screen-pixel sizes, so the map looks the
   same at every zoom level.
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
    if (heatLayer && map) {
        map.removeLayer(heatLayer);
        heatLayer = null;
    }
    if (markerLayer) markerLayer.clearLayers();
}

function drawHeatmap(data) {
    clearMap();
    if (!map || !data || data.length === 0) return;

    const layer = currentLayer();
    const palette = PALETTES[layer] || PALETTES.bite;
    const locations = groupByLocation(data, layer);
    if (locations.length === 0) return;

    const maxValue = Math.max(1, ...locations.map((loc) => loc.value));

    // Square-root scale so small counts still show; weights stay between MIN_WEIGHT and 1
    const points = locations
        .filter((loc) => loc.value > 0)
        .map((loc) => ({
            lat: loc.lat,
            lng: loc.lng,
            w: Math.min(1, Math.max(MIN_WEIGHT, Math.sqrt(loc.value / maxValue)))
        }));

    heatLayer = new HeatCanvasLayer(points, {
        radius: HEAT_RADIUS_PX,
        palette
    }).addTo(map);

    const bounds = [];
    locations.forEach((loc) => {
        bounds.push([loc.lat, loc.lng]);

        // Invisible click area so the popup still opens over the heat field
        const hit = L.circleMarker([loc.lat, loc.lng], {
            radius: HIT_RADIUS_PX,
            stroke: false,
            fillColor: LEGEND_COLORS[layer] || LEGEND_COLORS.bite,
            fillOpacity: 0,
            interactive: true
        });
        hit.bindPopup(buildLocationPopup(loc), { className: 'heat-popup' });
        markerLayer.addLayer(hit);
    });

    if (bounds.length > 0) {
        map.fitBounds(bounds, { padding: [40, 40] });
    }
}

/* ==========================================================================
   10. LEGEND, MAP STATES & REFRESH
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
   11. LOGOUT DIALOG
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
   12. CONTROLS & BOOTSTRAP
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