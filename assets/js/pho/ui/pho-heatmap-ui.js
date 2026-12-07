import {
    loadSpatialAndRegisteredAbtcs,
    fetchHeatmapPopulationData,
    fetchHistoricalHeatmapRows,
    subscribeToLiveHeatmapCases,
    subscribeToSabReports,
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
const PREVALENCE_BASE = 1500000;

const HEAT_RADIUS_PX = 28;
const HIT_RADIUS_PX = 14;
const MIN_WEIGHT = 0.25;

const MONTH_LONG = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const MONTH_SHORT = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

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

const PALETTES = {
    bite: [
        [0.0, '#FFF3B0'],
        [0.3, '#FFC857'],
        [0.6, '#FB8C2A'],
        [0.85, '#E8431A'],
        [1.0, '#B01010']
    ],
    facilities: [
        [0.0, '#CCFBF1'],
        [0.45, '#34D399'],
        [0.8, '#059669'],
        [1.0, '#065F46']
    ],
    sab: [
        [0.0, '#F3E8FF'],
        [0.35, '#C084FC'],
        [0.7, '#7E22CE'],
        [1.0, '#3B0764']
    ]
};

const LEGEND_COLORS = {
    all: '#7E22CE',
    bite: '#EA6113',
    facilities: '#059669',
    sab: '#7E22CE'
};

/* ==========================================================================
   2. STATE
   ========================================================================== */

let map = null;
let basemapLayer = null;
let labelLayer = null;
let historicalRows = [];
let liveBiteRows = [];
let sabReportRows = [];
let registeredFacilities = [];
let totalHumanPopulation = 0;
let municipalityPopulations = {};

let activeHeatLayers = [];
let markerLayer = null;
let facilityPinsLayer = null;

let yearFilter = null;
let layerFilter = null;
let populationCard = null;
let selectedFacilityIds = new Set();

const now = new Date();
const calendarState = {
    A: {
        type: 'none',
        monthKey: null,
        dateStr: null,
        viewYear: now.getFullYear(),
        viewMonth: now.getMonth()
    },
    B: {
        type: 'none',
        monthKey: null,
        dateStr: null,
        viewYear: now.getFullYear(),
        viewMonth: now.getMonth()
    }
};

let redrawTimeout = null;
let casesLoaded = false;
let loadFailed = false;
let unsubscribeBites = null;
let unsubscribeSab = null;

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

const normStr = (value) => String(value ?? '').trim().toLowerCase();

const isValidCoord = (lat, lng) =>
    Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;

const prevalencePer1500k = (count, population) =>
    population > 0 ? (count / population) * PREVALENCE_BASE : 0;

const formatNumber = (value) =>
    value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function formatDelta(currentVal, baseVal) {
    const diff = currentVal - baseVal;
    const sign = diff > 0 ? '+' : '';
    if (baseVal === 0) {
        return diff === 0 ? '0 (0.0%)' : `${sign}${diff.toLocaleString()} (New)`;
    }
    const pct = ((diff / baseVal) * 100).toFixed(1);
    return `${sign}${diff.toLocaleString()} (${sign}${pct}%)`;
}

function setText(id, value) {
    const el = $(id);
    if (el) el.textContent = value;
}

function setHidden(id, hidden) {
    const el = $(id);
    if (el) el.hidden = hidden;
}

function currentLayer() {
    return layerFilter ? layerFilter.value : 'all';
}

function currentTimeframe() {
    return yearFilter ? yearFilter.value : 'All';
}

function isHistoricalMode() {
    return currentTimeframe() === 'Historical';
}

function rowLayerType(row) {
    if (row._layerType) return row._layerType;
    if (row.isFacilityRow) return 'facilities';
    if (row.sabCount !== undefined) return 'sab';
    return 'bite';
}

function metricValue(row) {
    const type = rowLayerType(row);
    if (type === 'sab') return num(row.sabCount);
    if (type === 'bite') return num(row['Animal Bite Cases']);
    if (type === 'facilities') return 1;
    return 0;
}

function formatMonthKeyLabel(monthKey) {
    if (!monthKey) return '';
    const [y, m] = monthKey.split('-').map(Number);
    return `${MONTH_SHORT[m - 1] || m} ${y}`;
}

function formatCalendarSelectionShort(slot) {
    const st = calendarState[slot];
    if (!st || st.type === 'none') {
        return slot === 'A' ? 'All Dates / Months' : 'None (Single)';
    }
    if (st.type === 'date' && st.dateStr) {
        return st.dateStr;
    }
    if (st.type === 'month' && st.monthKey) {
        return `${formatMonthKeyLabel(st.monthKey)} (Month)`;
    }
    return slot === 'A' ? 'All Dates / Months' : 'None (Single)';
}

function rowMatchesSelection(row, sel) {
    if (!sel || sel.type === 'none') return true;
    if (rowLayerType(row) === 'facilities') return true;

    if (sel.type === 'date' && sel.dateStr) {
        return row.DateStr === sel.dateStr;
    }
    if (sel.type === 'month' && sel.monthKey) {
        if (row.DateStr) {
            return row.DateStr.startsWith(sel.monthKey);
        }
        const [, mStr] = sel.monthKey.split('-');
        return row.Month !== null && row.Month !== undefined && Number(row.Month) === Number(mStr) - 1;
    }
    return true;
}

/* ==========================================================================
   4. DENSITY HEAT LAYER (canvas, fixed pixel radius)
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
        const alpha = Math.round(255 * Math.min(1, 0.35 + 0.65 * t));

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
    gradient.addColorStop(0.5, 'rgba(0,0,0,0.45)');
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
    facilityPinsLayer = L.layerGroup().addTo(map);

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
        .filter((row) => metricValue(row) > 0)
        .map((row) => [Number(row.Latitude), Number(row.Longitude)])
        .filter(([lat, lng]) => isValidCoord(lat, lng));

    if (points.length) {
        map.fitBounds(points, { padding: [40, 40] });
    } else {
        map.setView(MAP_CENTER, MAP_ZOOM);
    }
}

/* ==========================================================================
   6. TIMEFRAME, CALENDAR PICKERS & REGISTERED ABTC CHECKBOXES
   ========================================================================== */

function populateTimeframeOptions() {
    if (!yearFilter) return;
    const prevVal = yearFilter.value || 'All';

    const activeYears = [
        ...new Set(
            [...liveBiteRows, ...sabReportRows]
                .map((r) => Number(r.Year))
                .filter((y) => Number.isFinite(y) && y > 0)
        )
    ].sort((a, b) => b - a);

    yearFilter.innerHTML = '<option value="All">All Years</option>';

    activeYears.forEach((yr) => {
        const opt = document.createElement('option');
        opt.value = String(yr);
        opt.textContent = String(yr);
        yearFilter.appendChild(opt);
    });

    if (historicalRows.length > 0) {
        const histOpt = document.createElement('option');
        histOpt.value = 'Historical';
        histOpt.textContent = 'Historical (Legacy Data)';
        yearFilter.appendChild(histOpt);
    }

    const validValues = new Set(['All', ...activeYears.map(String)]);
    if (historicalRows.length > 0) validValues.add('Historical');

    yearFilter.value = validValues.has(prevVal) ? prevVal : 'All';

    if (yearFilter.value !== 'All' && yearFilter.value !== 'Historical') {
        const targetYear = Number(yearFilter.value);
        calendarState.A.viewYear = targetYear;
        calendarState.B.viewYear = targetYear;
    }
}

function getDatesWithDataSet() {
    const set = new Set();
    const layer = currentLayer();
    const sources =
        layer === 'sab'
            ? [sabReportRows]
            : layer === 'bite'
            ? [liveBiteRows]
            : [liveBiteRows, sabReportRows];

    sources.forEach((arr) => {
        arr.forEach((r) => {
            if (r.DateStr && metricValue(r) > 0) set.add(r.DateStr);
        });
    });
    return set;
}

function renderCalendarPopover(slot) {
    const popover = $(`calendarPopover${slot}`);
    const labelEl = $(`calendarLabel${slot}`);
    if (labelEl) {
        labelEl.textContent = formatCalendarSelectionShort(slot);
    }
    if (!popover) return;

    const st = calendarState[slot];
    const y = st.viewYear;
    const m = st.viewMonth;
    const currentMonthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
    const isWholeMonthSelected = st.type === 'month' && st.monthKey === currentMonthKey;

    const firstWeekday = new Date(y, m, 1).getDay();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const daysInPrevMonth = new Date(y, m, 0).getDate();
    const datesWithData = getDatesWithDataSet();

    const cells = [];

    for (let i = firstWeekday - 1; i >= 0; i--) {
        const dayNum = daysInPrevMonth - i;
        cells.push(`<button type="button" class="cal-day-btn is-muted" disabled>${dayNum}</button>`);
    }

    for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const isSelected = st.type === 'date' && st.dateStr === dateStr;
        const hasData = datesWithData.has(dateStr);
        const cls = [
            'cal-day-btn',
            isSelected ? 'is-selected' : '',
            hasData ? 'has-data' : ''
        ]
            .filter(Boolean)
            .join(' ');

        cells.push(
            `<button type="button" class="${cls}" data-date="${esc(dateStr)}">${d}</button>`
        );
    }

    const totalCells = cells.length;
    const remainder = totalCells % 7 === 0 ? 0 : 7 - (totalCells % 7);
    for (let t = 1; t <= remainder; t++) {
        cells.push(`<button type="button" class="cal-day-btn is-muted" disabled>${t}</button>`);
    }

    popover.innerHTML = `
        <div class="cal-header">
            <button type="button" class="cal-nav-btn" data-cal-nav="prev" aria-label="Previous month">
                <i class="fa-solid fa-chevron-left"></i>
            </button>
            <span class="cal-month-title">${esc(MONTH_LONG[m])} ${y}</span>
            <button type="button" class="cal-nav-btn" data-cal-nav="next" aria-label="Next month">
                <i class="fa-solid fa-chevron-right"></i>
            </button>
        </div>
        <button type="button" class="cal-select-month-btn ${isWholeMonthSelected ? 'is-active' : ''}" data-cal-whole-month="${esc(currentMonthKey)}">
            ${isWholeMonthSelected ? '✓ ' : ''}Select Whole Month (${esc(MONTH_SHORT[m])} ${y})
        </button>
        <div class="cal-weekdays">
            <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
        </div>
        <div class="cal-grid">
            ${cells.join('')}
        </div>
        <div class="cal-footer">
            <button type="button" data-cal-today="true">Today</button>
            <button type="button" data-cal-clear="true">Clear</button>
        </div>
    `;

    popover.querySelector('[data-cal-nav="prev"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (st.viewMonth === 0) {
            st.viewMonth = 11;
            st.viewYear -= 1;
        } else {
            st.viewMonth -= 1;
        }
        renderCalendarPopover(slot);
    });

    popover.querySelector('[data-cal-nav="next"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (st.viewMonth === 11) {
            st.viewMonth = 0;
            st.viewYear += 1;
        } else {
            st.viewMonth += 1;
        }
        renderCalendarPopover(slot);
    });

    popover.querySelector('[data-cal-whole-month]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        st.type = 'month';
        st.monthKey = e.currentTarget.dataset.calWholeMonth;
        st.dateStr = null;
        popover.hidden = true;
        $(`calendarBtn${slot}`)?.setAttribute('aria-expanded', 'false');
        renderCalendarPopover(slot);
        refreshMap();
    });

    popover.querySelectorAll('.cal-day-btn[data-date]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            st.type = 'date';
            st.dateStr = btn.dataset.date;
            st.monthKey = null;
            popover.hidden = true;
            $(`calendarBtn${slot}`)?.setAttribute('aria-expanded', 'false');
            renderCalendarPopover(slot);
            refreshMap();
        });
    });

    popover.querySelector('[data-cal-today]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const td = new Date();
        st.viewYear = td.getFullYear();
        st.viewMonth = td.getMonth();
        st.type = 'date';
        st.dateStr = `${td.getFullYear()}-${String(td.getMonth() + 1).padStart(2, '0')}-${String(td.getDate()).padStart(2, '0')}`;
        st.monthKey = null;
        popover.hidden = true;
        $(`calendarBtn${slot}`)?.setAttribute('aria-expanded', 'false');
        renderCalendarPopover(slot);
        refreshMap();
    });

    popover.querySelector('[data-cal-clear]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        st.type = 'none';
        st.monthKey = null;
        st.dateStr = null;
        popover.hidden = true;
        $(`calendarBtn${slot}`)?.setAttribute('aria-expanded', 'false');
        renderCalendarPopover(slot);
        refreshMap();
    });
}

function getLivePatientCountByFacilityId() {
    const tf = currentTimeframe();
    const scopedLive =
        tf !== 'All' && tf !== 'Historical'
            ? liveBiteRows.filter((r) => String(r.Year) === tf)
            : liveBiteRows;

    const counts = new Map();
    scopedLive.forEach((row) => {
        if (!row.FacilityId) return;
        counts.set(row.FacilityId, (counts.get(row.FacilityId) || 0) + num(row['Animal Bite Cases']));
    });
    return counts;
}

function getVisibleRegisteredFacilities() {
    if (selectedFacilityIds.size === 0) return registeredFacilities;
    return registeredFacilities.filter((f) => selectedFacilityIds.has(f.id));
}

function renderRegisteredAbtcCheckboxes() {
    const listEl = $('facilityCheckboxList');
    if (!listEl) return;

    const searchText = ($('facilitySearchInput')?.value || '').trim().toLowerCase();
    const countsById = getLivePatientCountByFacilityId();

    const matches = registeredFacilities.filter(
        (fac) =>
            fac.name.toLowerCase().includes(searchText) ||
            fac.municipality.toLowerCase().includes(searchText)
    );

    if (matches.length === 0) {
        listEl.innerHTML =
            '<div class="multi-select-empty">No registered ABTC facilities found</div>';
        return;
    }

    listEl.innerHTML = matches
        .map((fac) => {
            const checked = selectedFacilityIds.has(fac.id) ? 'checked' : '';
            const patientCount = countsById.get(fac.id) || 0;
            return `
                <label class="multi-select-option">
                    <span class="multi-select-option-left">
                        <input type="checkbox" class="abtc-checkbox" value="${esc(fac.id)}" ${checked}>
                        <span class="abtc-option-info">
                            <span class="abtc-option-name" title="${esc(fac.name)}">${esc(fac.name)}</span>
                            <span class="abtc-option-mun">${esc(fac.municipality)}</span>
                        </span>
                    </span>
                    <span class="abtc-option-count">${patientCount.toLocaleString()} pts</span>
                </label>
            `;
        })
        .join('');

    listEl.querySelectorAll('.abtc-checkbox').forEach((cb) => {
        cb.addEventListener('change', (e) => {
            const facId = e.target.value;
            if (e.target.checked) {
                selectedFacilityIds.add(facId);
            } else {
                selectedFacilityIds.delete(facId);
            }
            updateFacilitySelectionUI();
            refreshMap();
        });
    });
}

function updateFacilitySelectionUI() {
    const labelEl = $('facilitySelectionLabel');
    const chipsBar = $('selectedFacilitiesBar');

    if (labelEl) {
        if (selectedFacilityIds.size === 0) {
            labelEl.textContent = 'All Registered ABTCs';
        } else if (selectedFacilityIds.size === 1) {
            const onlyId = [...selectedFacilityIds][0];
            const found = registeredFacilities.find((f) => f.id === onlyId);
            labelEl.textContent = found ? found.name : '1 ABTC Selected';
        } else {
            labelEl.textContent = `${selectedFacilityIds.size} ABTCs Selected`;
        }
    }

    if (chipsBar) {
        if (selectedFacilityIds.size === 0) {
            chipsBar.hidden = true;
            chipsBar.innerHTML = '';
        } else {
            chipsBar.hidden = false;
            const chips = [...selectedFacilityIds].map((id) => {
                const fac = registeredFacilities.find((f) => f.id === id);
                const label = fac ? `${fac.name} (${fac.municipality})` : id;
                return `
                    <span class="mun-chip">
                        ${esc(label)}
                        <button type="button" class="mun-chip-remove" data-fac-id="${esc(id)}" aria-label="Remove ${esc(label)}">&times;</button>
                    </span>
                `;
            });
            chipsBar.innerHTML = `
                <span class="chips-prefix">Comparing ABTCs:</span>
                ${chips.join('')}
                <button type="button" class="mun-chip-clear-all" id="chipsResetAllBtn">Show All</button>
            `;

            chipsBar.querySelectorAll('.mun-chip-remove').forEach((btn) => {
                btn.addEventListener('click', () => {
                    selectedFacilityIds.delete(btn.dataset.facId);
                    renderRegisteredAbtcCheckboxes();
                    updateFacilitySelectionUI();
                    refreshMap();
                });
            });

            $('chipsResetAllBtn')?.addEventListener('click', () => {
                selectedFacilityIds.clear();
                renderRegisteredAbtcCheckboxes();
                updateFacilitySelectionUI();
                refreshMap();
            });
        }
    }
}

function getRowsForSpecificLayer(layerKey) {
    const tf = currentTimeframe();

    if (layerKey === 'facilities') {
        return getVisibleRegisteredFacilities().map((fac) => ({
            _layerType: 'facilities',
            isFacilityRow: true,
            FacilityId: fac.id,
            FacilityName: fac.name,
            IncidentAddress: fac.address,
            Municipality: fac.municipality,
            Latitude: fac.lat,
            Longitude: fac.lng
        }));
    }

    if (layerKey === 'sab') {
        let rows = sabReportRows
            .filter((r) => num(r.sabCount) > 0)
            .map((r) => ({ ...r, _layerType: 'sab' }));
        if (tf !== 'All' && tf !== 'Historical') {
            rows = rows.filter((r) => String(r.Year) === tf);
        }
        if (selectedFacilityIds.size > 0) {
            const selectedMuns = new Set(
                getVisibleRegisteredFacilities().map((f) => normStr(f.municipality))
            );
            rows = rows.filter(
                (r) =>
                    (r.FacilityId && selectedFacilityIds.has(r.FacilityId)) ||
                    selectedMuns.has(normStr(r.Municipality))
            );
        }
        return rows;
    }

    if (tf === 'Historical') {
        const hist = historicalRows
            .filter((r) => num(r['Animal Bite Cases']) > 0)
            .map((r) => ({ ...r, _layerType: 'bite' }));
        if (selectedFacilityIds.size > 0) {
            const selectedMuns = new Set(
                getVisibleRegisteredFacilities().map((f) => normStr(f.municipality))
            );
            return hist.filter((r) => selectedMuns.has(normStr(r.Municipality)));
        }
        return hist;
    }

    let rows = liveBiteRows
        .filter((r) => num(r['Animal Bite Cases']) > 0)
        .map((r) => ({ ...r, _layerType: 'bite' }));
    if (tf !== 'All') {
        rows = rows.filter((r) => String(r.Year) === tf);
    }
    if (selectedFacilityIds.size > 0) {
        rows = rows.filter((r) => selectedFacilityIds.has(r.FacilityId));
    }
    return rows;
}

function getBaseTimeframeAndFacilityRows() {
    const layer = currentLayer();
    if (layer === 'all') {
        return [
            ...getRowsForSpecificLayer('bite'),
            ...getRowsForSpecificLayer('facilities'),
            ...getRowsForSpecificLayer('sab')
        ];
    }
    return getRowsForSpecificLayer(layer);
}

function getFilteredData() {
    const baseRows = getBaseTimeframeAndFacilityRows();
    const hasA = calendarState.A.type !== 'none';
    const hasB = calendarState.B.type !== 'none';

    if (!hasA && !hasB) return baseRows;

    return baseRows.filter(
        (row) =>
            (hasA && rowMatchesSelection(row, calendarState.A)) ||
            (hasB && rowMatchesSelection(row, calendarState.B))
    );
}

/* ==========================================================================
   7. HUMAN POPULATION, PREVALENCE RATE & CALENDAR COMPARISON DELTA
   ========================================================================== */

function getActivePopulation(municipalitiesInData) {
    if (selectedFacilityIds.size > 0) {
        const uniqueSelectedMuns = new Set(
            getVisibleRegisteredFacilities().map((f) => normStr(f.municipality))
        );
        let sumPop = 0;
        uniqueSelectedMuns.forEach((munKey) => {
            sumPop += municipalityPopulations[munKey] || 0;
        });
        if (sumPop > 0) return sumPop;
    }

    if (totalHumanPopulation > 0) return totalHumanPopulation;

    let fallbackSum = 0;
    municipalitiesInData.forEach((key) => {
        fallbackSum += municipalityPopulations[key] || 0;
    });
    return fallbackSum;
}

function updateHumanPopulationCard() {
    const card = populationCard || $('humanPopulation');
    const labelEl = $('populationCardLabel');
    if (!card) return;

    if (selectedFacilityIds.size > 0) {
        const uniqueSelectedMuns = new Set(
            getVisibleRegisteredFacilities().map((f) => normStr(f.municipality))
        );
        let sumPop = 0;
        uniqueSelectedMuns.forEach((munKey) => {
            sumPop += municipalityPopulations[munKey] || 0;
        });
        if (labelEl) {
            labelEl.textContent =
                selectedFacilityIds.size === 1
                    ? 'Catchment Population'
                    : `Selected ABTCs (${selectedFacilityIds.size}) Pop.`;
        }
        card.textContent = (sumPop > 0 ? sumPop : totalHumanPopulation).toLocaleString();
    } else {
        if (labelEl) labelEl.textContent = 'Human Population';
        card.textContent = totalHumanPopulation.toLocaleString();
    }
}

function updateStatistics(data) {
    const municipalitiesInData = new Set(
        (data || []).map((row) => normStr(row.Municipality)).filter(Boolean)
    );
    updateHumanPopulationCard();

    const layer = currentLayer();
    let totalIncidentCount = 0;
    (data || []).forEach((row) => {
        const type = rowLayerType(row);
        if (type === 'bite' || type === 'sab') {
            totalIncidentCount += metricValue(row);
        }
    });

    const population = getActivePopulation(municipalitiesInData);
    const prevRate = prevalencePer1500k(totalIncidentCount, population);
    setText('prevalenceRate', formatNumber(prevRate));

    if (layer === 'facilities') {
        setText('momDeltaLabel', 'Registered ABTCs in Iloilo');
        setText('momDeltaValue', `${getVisibleRegisteredFacilities().length} Facilities`);
        return;
    }

    const scopedRows = getBaseTimeframeAndFacilityRows().filter(
        (r) => rowLayerType(r) !== 'facilities'
    );
    const hasA = calendarState.A.type !== 'none';
    const hasB = calendarState.B.type !== 'none';
    const unitLabel = layer === 'sab' ? 'reports' : 'cases';

    const sumForSel = (sel) =>
        scopedRows
            .filter((r) => rowMatchesSelection(r, sel))
            .reduce((acc, r) => acc + metricValue(r), 0);

    if (hasA && hasB) {
        const labelA = formatCalendarSelectionShort('A');
        const labelB = formatCalendarSelectionShort('B');
        const valA = sumForSel(calendarState.A);
        const valB = sumForSel(calendarState.B);
        setText('momDeltaLabel', `${labelB} vs ${labelA}`);
        setText('momDeltaValue', formatDelta(valB, valA));
    } else if (hasA) {
        const labelA = formatCalendarSelectionShort('A');
        const valA = sumForSel(calendarState.A);
        setText('momDeltaLabel', `Selected (${labelA})`);
        setText('momDeltaValue', `${valA.toLocaleString()} ${unitLabel}`);
    } else if (hasB) {
        const labelB = formatCalendarSelectionShort('B');
        const valB = sumForSel(calendarState.B);
        setText('momDeltaLabel', `Selected (${labelB})`);
        setText('momDeltaValue', `${valB.toLocaleString()} ${unitLabel}`);
    } else {
        setText('momDeltaLabel', 'Period Comparison');
        setText('momDeltaValue', 'Pick A & B');
    }
}

/* ==========================================================================
   8. SIDE PANEL: REGISTERED ABTC FACILITIES & CALENDAR COMPARISON
   ========================================================================== */

function updateRegisteredAbtcPanel(filteredData) {
    const panel = $('topFacilitiesList');
    const caption = $('rankingCaption');
    if (!panel) return;

    const layer = currentLayer();
    const targetAbtcs = getVisibleRegisteredFacilities();

    if (targetAbtcs.length === 0) {
        panel.innerHTML =
            '<p class="panel-empty">No registered ABTC facilities found in database.</p>';
        return;
    }

    if (layer === 'facilities') {
        if (caption) {
            caption.textContent = `${targetAbtcs.length} registered ABTC facility location(s) in Iloilo`;
        }
        panel.innerHTML = targetAbtcs
            .map(
                (fac, index) => `
                <div class="top-item">
                    <span class="rank">${index + 1}</span>
                    <div class="top-item-info">
                        <span class="name" title="${esc(fac.name)}">${esc(fac.name)}</span>
                        <span class="sub-mun">${esc(fac.address)}</span>
                    </div>
                    <div class="count-wrap">
                        <strong class="count">${esc(fac.municipality)}</strong>
                        <span class="count-label">ABTC</span>
                    </div>
                </div>`
            )
            .join('');
        return;
    }

    const metricUnit = layer === 'sab' ? 'SAB reports' : 'patients';
    if (caption) {
        caption.textContent =
            selectedFacilityIds.size > 0
                ? `Comparing ${targetAbtcs.length} selected registered ABTC(s)`
                : `Registered ABTC facilities ranked by recorded ${metricUnit}`;
    }

    const sourceRows =
        layer === 'sab'
            ? filteredData.filter((r) => rowLayerType(r) === 'sab')
            : isHistoricalMode()
            ? liveBiteRows
            : filteredData.filter((r) => rowLayerType(r) === 'bite');

    const rowsWithCounts = targetAbtcs
        .map((fac) => {
            const total = sourceRows
                .filter((r) => r.FacilityId === fac.id)
                .reduce((sum, r) => sum + metricValue(r), 0);
            return { ...fac, total };
        })
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

    panel.innerHTML = rowsWithCounts
        .map(
            (fac, index) => `
            <div class="top-item">
                <span class="rank">${index + 1}</span>
                <div class="top-item-info">
                    <span class="name" title="${esc(fac.name)}">${esc(fac.name)}</span>
                    <span class="sub-mun">${esc(fac.municipality)}</span>
                </div>
                <div class="count-wrap">
                    <strong class="count">${fac.total.toLocaleString()}</strong>
                    <span class="count-label">${esc(metricUnit)}</span>
                </div>
            </div>`
        )
        .join('');
}

function updateCalendarComparisonPanel() {
    const container = $('momComparisonList');
    const caption = $('momCaption');
    if (!container) return;

    const layer = currentLayer();
    if (layer === 'facilities') {
        if (caption) caption.textContent = 'Showing registered ABTC locations across Iloilo';
        container.innerHTML =
            '<p class="panel-empty">Select All Layers, Animal Bite Cases, or Suspicious Animal Behavior to compare dates or months.</p>';
        return;
    }

    const scopedRows = getBaseTimeframeAndFacilityRows().filter(
        (r) => rowLayerType(r) !== 'facilities'
    );
    const hasA = calendarState.A.type !== 'none';
    const hasB = calendarState.B.type !== 'none';

    const sumForSel = (sel) =>
        scopedRows
            .filter((r) => rowMatchesSelection(r, sel))
            .reduce((acc, r) => acc + metricValue(r), 0);

    if (hasA && hasB) {
        const labelA = formatCalendarSelectionShort('A');
        const labelB = formatCalendarSelectionShort('B');
        const valA = sumForSel(calendarState.A);
        const valB = sumForSel(calendarState.B);

        if (caption) caption.textContent = `${labelA} vs ${labelB}`;

        let perAbtcHtml = '';
        if (selectedFacilityIds.size > 0 && !isHistoricalMode()) {
            const items = [...selectedFacilityIds].map((id) => {
                const fac = registeredFacilities.find((f) => f.id === id);
                const name = fac ? fac.name : id;
                const cA = scopedRows
                    .filter((r) => r.FacilityId === id && rowMatchesSelection(r, calendarState.A))
                    .reduce((s, r) => s + metricValue(r), 0);
                const cB = scopedRows
                    .filter((r) => r.FacilityId === id && rowMatchesSelection(r, calendarState.B))
                    .reduce((s, r) => s + metricValue(r), 0);
                return `
                    <div class="mom-mun-row">
                        <span class="mom-mun-name" title="${esc(name)}">${esc(name)}</span>
                        <span class="mom-mun-vals">${cA.toLocaleString()} → ${cB.toLocaleString()}</span>
                    </div>
                `;
            });
            perAbtcHtml = `<div class="mom-mun-breakdown">${items.join('')}</div>`;
        }

        container.innerHTML = `
            <div class="mom-compare-pair">
                <div class="mom-month-box">
                    <small>${esc(labelA)}</small>
                    <strong>${valA.toLocaleString()}</strong>
                </div>
                <div class="mom-month-box is-highlight">
                    <small>${esc(labelB)}</small>
                    <strong>${valB.toLocaleString()}</strong>
                </div>
            </div>
            <div class="mom-delta-banner">${esc(formatDelta(valB, valA))}</div>
            ${perAbtcHtml}
        `;
        return;
    }

    if (hasA || hasB) {
        const activeSlot = hasA ? 'A' : 'B';
        const label = formatCalendarSelectionShort(activeSlot);
        const total = sumForSel(calendarState[activeSlot]);
        if (caption) caption.textContent = `Showing ${label} — pick Calendar B to compare`;

        container.innerHTML = `
            <div class="mom-row">
                <span class="mom-month-name">${esc(label)}</span>
                <strong class="mom-month-val">${total.toLocaleString()}</strong>
                <span class="mom-delta-pill is-flat">Baseline</span>
            </div>
        `;
        return;
    }

    if (caption) {
        caption.textContent = 'Open Calendar A or B to pick a month or specific date';
    }
    container.innerHTML =
        '<p class="panel-empty">No specific date or month selected yet.</p>';
}

/* ==========================================================================
   9. GEOSPATIAL GROUPING, REGISTERED ABTC PINS & PER-LAYER HEATMAP DRAWING
   ========================================================================== */

function groupByLocation(data) {
    const groups = new Map();

    data.forEach((row) => {
        const lat = Number(row.Latitude);
        const lng = Number(row.Longitude);
        if (!isValidCoord(lat, lng)) return;

        const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
        if (!groups.has(key)) {
            groups.set(key, {
                lat,
                lng,
                rows: [],
                value: 0,
                biteTotal: 0,
                sabTotal: 0,
                facilityCount: 0
            });
        }

        const group = groups.get(key);
        const type = rowLayerType(row);
        group.rows.push(row);
        group.value += metricValue(row);
        if (type === 'bite') group.biteTotal += num(row['Animal Bite Cases']);
        if (type === 'sab') group.sabTotal += num(row.sabCount);
        if (type === 'facilities') group.facilityCount += 1;
    });

    return Array.from(groups.values());
}

function buildLocationPopup(location, activeLayer) {
    const first = location.rows[0];
    const title = first.IncidentAddress || first.FacilityName || first.Municipality;

    if (activeLayer === 'all') {
        return `
            <div class="popup-title">${esc(title)}</div>
            <div class="popup-sub">Recorded activity at location (${esc(first.Municipality)})</div>
            <table class="popup-table">
                <tbody>
                    <tr><td>Animal Bite Cases</td><td>${location.biteTotal.toLocaleString()}</td></tr>
                    <tr><td>Registered Facilities</td><td>${location.facilityCount.toLocaleString()}</td></tr>
                    <tr><td>Suspicious Animal Behavior</td><td>${location.sabTotal.toLocaleString()}</td></tr>
                </tbody>
            </table>`;
    }

    if (activeLayer === 'facilities') {
        return `
            <div class="popup-title">${esc(first.FacilityName)}</div>
            <div class="popup-sub">${esc(first.IncidentAddress)}</div>
            <table class="popup-table">
                <tbody>
                    <tr><td>Municipality</td><td>${esc(first.Municipality)}</td></tr>
                    <tr><td>Coordinates</td><td>${first.Latitude.toFixed(4)}, ${first.Longitude.toFixed(4)}</td></tr>
                </tbody>
            </table>`;
    }

    const subtitle = first.isHistorical
        ? 'Imported Provincial Legacy Data'
        : activeLayer === 'sab'
        ? `Municipality: ${esc(first.Municipality)}`
        : `Treated at: ${esc(first.FacilityName)}`;

    const metricColHeader = activeLayer === 'sab' ? 'SAB Reports' : 'Bite Cases';

    const bodyRows = [...location.rows]
        .filter((r) => rowLayerType(r) === activeLayer)
        .sort((a, b) => String(b.DateStr || b.Year).localeCompare(String(a.DateStr || a.Year)))
        .slice(0, 12)
        .map((row) => {
            const period = row.isHistorical
                ? 'Historical'
                : row.DateStr || `${MONTH_SHORT[row.Month] || ''} ${row.Year}`.trim();
            const countVal =
                activeLayer === 'sab' ? num(row.sabCount) : num(row['Animal Bite Cases']);
            return `
                <tr>
                    <td>${esc(period)}</td>
                    <td>${countVal.toLocaleString()}</td>
                </tr>`;
        })
        .join('');

    return `
        <div class="popup-title">${esc(title)}</div>
        <div class="popup-sub">${subtitle}</div>
        <table class="popup-table">
            <thead>
                <tr><th>Period</th><th>${metricColHeader}</th></tr>
            </thead>
            <tbody>${bodyRows}</tbody>
        </table>`;
}

function renderRegisteredFacilityPins() {
    if (!facilityPinsLayer) return;
    facilityPinsLayer.clearLayers();

    const layer = currentLayer();
    if (layer !== 'all' && layer !== 'facilities') return;

    const countsById = getLivePatientCountByFacilityId();
    const visibleFacs = getVisibleRegisteredFacilities();
    const coordUsage = new Map();

    visibleFacs.forEach((fac) => {
        if (!isValidCoord(fac.lat, fac.lng)) return;

        const coordKey = `${fac.lat.toFixed(4)},${fac.lng.toFixed(4)}`;
        const dupIdx = coordUsage.get(coordKey) || 0;
        coordUsage.set(coordKey, dupIdx + 1);

        const angle = dupIdx * 1.1;
        const nudge = dupIdx === 0 ? 0 : 0.0022;
        const pinLat = fac.lat + Math.cos(angle) * nudge;
        const pinLng = fac.lng + Math.sin(angle) * nudge;

        const isHighlighted = selectedFacilityIds.has(fac.id);
        const icon = L.divIcon({
            className: 'abtc-pin-wrapper',
            html: `<div class="abtc-pin-marker ${isHighlighted ? 'is-selected-abtc' : ''}" title="${esc(
                fac.name
            )}"><i class="fa-solid fa-hospital"></i></div>`,
            iconSize: isHighlighted ? [32, 32] : [28, 28],
            iconAnchor: isHighlighted ? [16, 16] : [14, 14]
        });

        const patientCount = countsById.get(fac.id) || 0;
        const marker = L.marker([pinLat, pinLng], { icon });
        marker.bindPopup(
            `
            <div class="popup-title">${esc(fac.name)}</div>
            <div class="popup-sub">${esc(fac.address)}</div>
            <table class="popup-table">
                <tbody>
                    <tr><td>Municipality</td><td>${esc(fac.municipality)}</td></tr>
                    <tr><td>Registered Patients</td><td>${patientCount.toLocaleString()}</td></tr>
                </tbody>
            </table>
            `,
            { className: 'heat-popup' }
        );
        facilityPinsLayer.addLayer(marker);
    });
}

function clearMap() {
    if (map && activeHeatLayers.length > 0) {
        activeHeatLayers.forEach((hl) => map.removeLayer(hl));
    }
    activeHeatLayers = [];
    if (markerLayer) markerLayer.clearLayers();
}

function addTypedHeatLayer(rows, typeKey) {
    const locations = groupByLocation(rows).filter((loc) => loc.value > 0);
    if (locations.length === 0) return [];

    const maxValue = Math.max(1, ...locations.map((loc) => loc.value));
    const points = locations.map((loc) => ({
        lat: loc.lat,
        lng: loc.lng,
        w: Math.min(1, Math.max(MIN_WEIGHT, Math.sqrt(loc.value / maxValue)))
    }));

    const hl = new HeatCanvasLayer(points, {
        radius: HEAT_RADIUS_PX,
        palette: PALETTES[typeKey]
    }).addTo(map);

    activeHeatLayers.push(hl);
    return locations.map((loc) => [loc.lat, loc.lng]);
}

function drawHeatmap(data) {
    clearMap();
    if (!map) return;

    renderRegisteredFacilityPins();

    if (!data || data.length === 0) return;

    const layer = currentLayer();
    const bounds = [];

    if (layer === 'all' || layer === 'bite') {
        const biteRows = data.filter((r) => rowLayerType(r) === 'bite');
        bounds.push(...addTypedHeatLayer(biteRows, 'bite'));
    }

    if (layer === 'all' || layer === 'sab') {
        const sabRows = data.filter((r) => rowLayerType(r) === 'sab');
        bounds.push(...addTypedHeatLayer(sabRows, 'sab'));
    }

    if (layer === 'facilities') {
        const facRows = data.filter((r) => rowLayerType(r) === 'facilities');
        bounds.push(...addTypedHeatLayer(facRows, 'facilities'));
    }

    const interactiveRows = data.filter((r) => {
        const type = rowLayerType(r);
        if (layer === 'facilities') return false;
        if (layer === 'all') return type === 'bite' || type === 'sab';
        return type === layer;
    });

    groupByLocation(interactiveRows)
        .filter((loc) => loc.value > 0)
        .forEach((loc) => {
            const hit = L.circleMarker([loc.lat, loc.lng], {
                radius: HIT_RADIUS_PX,
                stroke: false,
                fillColor: LEGEND_COLORS[layer] || LEGEND_COLORS.all,
                fillOpacity: 0,
                interactive: true
            });
            hit.bindPopup(buildLocationPopup(loc, layer), { className: 'heat-popup' });
            markerLayer.addLayer(hit);
        });

    if (bounds.length > 0) {
        map.fitBounds(bounds, { padding: [40, 40] });
    }
}

/* ==========================================================================
   10. LEGEND COUNTS, MAP STATES & REFRESH
   ========================================================================== */

function updateLegend() {
    const active = currentLayer();
    const tf = currentTimeframe();

    const totalBites = (
        tf === 'Historical'
            ? historicalRows
            : tf === 'All'
            ? liveBiteRows
            : liveBiteRows.filter((r) => String(r.Year) === tf)
    ).reduce((s, r) => s + num(r['Animal Bite Cases']), 0);

    const totalFacilities = getVisibleRegisteredFacilities().length;

    const totalSab = (
        tf === 'All' || tf === 'Historical'
            ? sabReportRows
            : sabReportRows.filter((r) => String(r.Year) === tf)
    ).reduce((s, r) => s + num(r.sabCount), 0);

    setText('legendBiteCount', totalBites.toLocaleString());
    setText('legendFacilityCount', `${totalFacilities} ABTCs`);
    setText('legendSabCount', totalSab.toLocaleString());

    document.querySelectorAll('[data-legend]').forEach((item) => {
        const key = item.dataset.legend;
        const isHighlighted = active === 'all' || active === key;
        item.classList.toggle('is-active', isHighlighted);
    });
}

function updateMapState(data) {
    const layer = currentLayer();
    setHidden('historicalNoticeBar', !isHistoricalMode() || (layer !== 'all' && layer !== 'bite'));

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

    const activeItems = (data || []).filter((r) => metricValue(r) > 0);

    if (activeItems.length === 0) {
        setText(
            'mapEmptyText',
            layer === 'facilities'
                ? 'No registered ABTC facilities found in database.'
                : layer === 'sab'
                ? 'No suspicious animal behavior reports match the selected filters.'
                : isHistoricalMode()
                ? 'No historical legacy records match the selected filters.'
                : 'No records match the selected filters.'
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
        renderCalendarPopover('A');
        renderCalendarPopover('B');
        renderRegisteredAbtcCheckboxes();
        updateStatistics(filteredData);
        updateRegisteredAbtcPanel(filteredData);
        updateCalendarComparisonPanel();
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

function closeAllPopovers(exceptId = null) {
    ['calendarPopoverA', 'calendarPopoverB', 'facilityDropdownMenu'].forEach((id) => {
        if (id === exceptId) return;
        const el = $(id);
        if (el) el.hidden = true;
    });
    $('calendarBtnA')?.setAttribute('aria-expanded', 'false');
    $('calendarBtnB')?.setAttribute('aria-expanded', 'false');
    $('facilityDropdownBtn')?.setAttribute('aria-expanded', 'false');
}

function setupCalendarPickers() {
    ['A', 'B'].forEach((slot) => {
        const btn = $(`calendarBtn${slot}`);
        const popover = $(`calendarPopover${slot}`);
        if (!btn || !popover) return;

        renderCalendarPopover(slot);

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const willOpen = popover.hidden;
            closeAllPopovers(willOpen ? popover.id : null);
            popover.hidden = !willOpen;
            btn.setAttribute('aria-expanded', String(willOpen));
            if (willOpen) renderCalendarPopover(slot);
        });

        popover.addEventListener('click', (e) => e.stopPropagation());
    });
}

function setupMultiSelectDropdown() {
    const trigger = $('facilityDropdownBtn');
    const menu = $('facilityDropdownMenu');
    const searchInput = $('facilitySearchInput');
    const selectAllBtn = $('selectAllFacilitiesBtn');
    const clearBtn = $('clearFacilitiesBtn');

    if (!trigger || !menu) return;

    trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = menu.hidden;
        closeAllPopovers(willOpen ? menu.id : null);
        menu.hidden = !willOpen;
        trigger.setAttribute('aria-expanded', String(willOpen));
        if (willOpen && searchInput) {
            searchInput.focus();
        }
    });

    menu.addEventListener('click', (e) => e.stopPropagation());

    document.addEventListener('click', () => {
        closeAllPopovers(null);
    });

    searchInput?.addEventListener('input', renderRegisteredAbtcCheckboxes);

    selectAllBtn?.addEventListener('click', () => {
        selectedFacilityIds.clear();
        updateFacilitySelectionUI();
        renderRegisteredAbtcCheckboxes();
        refreshMap();
    });

    clearBtn?.addEventListener('click', () => {
        selectedFacilityIds.clear();
        updateFacilitySelectionUI();
        renderRegisteredAbtcCheckboxes();
        refreshMap();
    });
}

function setupInteractiveLegend() {
    document.querySelectorAll('[data-legend]').forEach((item) => {
        item.addEventListener('click', () => {
            const target = item.dataset.legend;
            if (!layerFilter) return;

            layerFilter.value = currentLayer() === target ? 'all' : target;
            refreshMap();
        });
    });
}

function initializeControls() {
    yearFilter = $('yearFilter');
    layerFilter = $('layerFilter');
    populationCard = $('humanPopulation');

    yearFilter?.addEventListener('change', () => {
        populateTimeframeOptions();
        refreshMap();
    });
    layerFilter?.addEventListener('change', refreshMap);

    setupCalendarPickers();
    setupMultiSelectDropdown();
    setupInteractiveLegend();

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
        const spatialMaps = await loadSpatialAndRegisteredAbtcs();
        registeredFacilities = spatialMaps.registeredFacilities;
        initializeMap();
        initializeControls();
        renderRegisteredAbtcCheckboxes();

        const popResult = await fetchHeatmapPopulationData();
        totalHumanPopulation = popResult.totalHumanPopulation;
        municipalityPopulations = popResult.municipalityPopulations;
        updateHumanPopulationCard();

        historicalRows = await fetchHistoricalHeatmapRows(spatialMaps.coordsMap);
        populateTimeframeOptions();

        if (unsubscribeBites) unsubscribeBites();
        unsubscribeBites = subscribeToLiveHeatmapCases(
            spatialMaps,
            (liveCases) => {
                liveBiteRows = liveCases;
                casesLoaded = true;
                populateTimeframeOptions();
                refreshMap();
            },
            () => {
                liveBiteRows = [];
                casesLoaded = true;
                populateTimeframeOptions();
                refreshMap();
            }
        );

        if (unsubscribeSab) unsubscribeSab();
        unsubscribeSab = subscribeToSabReports(
            spatialMaps,
            (sabCases) => {
                sabReportRows = sabCases;
                populateTimeframeOptions();
                refreshMap();
            },
            () => {
                sabReportRows = [];
                refreshMap();
            }
        );
    } catch (err) {
        console.error('Critical initialization failure:', err);
        loadFailed = true;
        casesLoaded = true;
        refreshMap();
    }
});