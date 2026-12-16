import {
    listenToProvincePopulation,
    subscribeToBiteIncidentRows,
    fetchActiveCrisLgus,
    subscribeToSabReports
} from '../db/pvo-heatmap-db.js';

const originalGetContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (type, attributes) {
    if (type === '2d') {
        attributes = Object.assign({}, attributes, { willReadFrequently: true });
    }
    return originalGetContext.call(this, type, attributes);
};

const MAP_CENTER = [10.7202, 122.5621];
const MAP_ZOOM = 9;
const FALLBACK_POPULATION = 2082616;
const TOP_LGU_COUNT = 6;

const HEAT_RADIUS_PX = 28;
const HIT_RADIUS_PX = 14;
const MIN_WEIGHT = 0.25;

const BITE_ALIASES = new Set(['animal bite', 'animal bite incident', 'bite']);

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
    lgu: [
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
    lgu: '#059669',
    sab: '#7E22CE'
};

let map = null;
let basemapLayer = null;
let labelLayer = null;
let markerLayer = null;
let lguPinsLayer = null;
let activeHeatLayers = [];

let biteIncidentRows = [];
let sabReportRows = [];
let activeCrisLgus = [];
let totalHumanPopulation = 0;
let municipalityPopulations = {};

let yearFilter = null;
let layerFilter = null;
let selectedLguIds = new Set();

const now = new Date();
const calendarState = {
    A: { type: 'none', monthKey: null, dateStr: null, viewYear: now.getFullYear(), viewMonth: now.getMonth() },
    B: { type: 'none', monthKey: null, dateStr: null, viewYear: now.getFullYear(), viewMonth: now.getMonth() }
};

let dataLoaded = false;
let unsubscribeBites = null;
let unsubscribeSab = null;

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
const isValidCoord = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;

function setText(id, value) {
    const el = $(id);
    if (el) el.textContent = value;
}

function setHidden(id, hidden) {
    const el = $(id);
    if (el) el.hidden = hidden;
}

function normalizeLayer(raw) {
    const clean = normStr(raw);
    if (BITE_ALIASES.has(clean)) return 'bite';
    if (clean === 'sab' || clean === 'suspicious animal behavior') return 'sab';
    if (clean === 'lgu' || clean === 'active cris lgu') return 'lgu';
    return clean || 'all';
}

function currentLayer() {
    return layerFilter ? normalizeLayer(layerFilter.value) : 'all';
}

function currentYear() {
    return yearFilter ? yearFilter.value : 'All';
}

function rowLayerType(row) {
    if (row._layerType) return normalizeLayer(row._layerType);
    if (row.sabCount !== undefined) return 'sab';
    return 'bite';
}

function biteCountFromRow(row) {
    return num(
        row['Animal Bite Incidents'] ??
        row['Animal Bite'] ??
        row.biteIncidents ??
        row.totalCases ??
        0
    );
}

function incidentValue(row) {
    const type = rowLayerType(row);
    if (type === 'bite') return biteCountFromRow(row);
    if (type === 'sab') return num(row.sabCount);
    return 0;
}

function getVisibleLgus() {
    if (selectedLguIds.size === 0) return activeCrisLgus;
    return activeCrisLgus.filter((lgu) => selectedLguIds.has(lgu.id));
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
    if (st.type === 'date' && st.dateStr) return st.dateStr;
    if (st.type === 'month' && st.monthKey) return `${formatMonthKeyLabel(st.monthKey)} (Month)`;
    return slot === 'A' ? 'All Dates / Months' : 'None (Single)';
}

function formatDelta(currentVal, baseVal) {
    const diff = currentVal - baseVal;
    const sign = diff > 0 ? '+' : '';
    if (baseVal === 0) {
        return diff === 0 ? '0 (0.0%)' : `${sign}${diff.toLocaleString()} (New)`;
    }
    const pct = ((diff / baseVal) * 100).toFixed(1);
    return `${sign}${diff.toLocaleString()} (${sign}${pct}%)`;
}

function rowMatchesSelection(row, sel) {
    if (!sel || sel.type === 'none') return true;
    if (sel.type === 'date' && sel.dateStr) return row.DateStr === sel.dateStr;
    if (sel.type === 'month' && sel.monthKey) {
        if (row.DateStr) return row.DateStr.startsWith(sel.monthKey);
        const [, mStr] = sel.monthKey.split('-');
        return row.Month !== null && row.Month !== undefined && Number(row.Month) === Number(mStr) - 1;
    }
    return true;
}

/* ==========================================================================
   HEAT CANVAS LAYER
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
    }
});

/* ==========================================================================
   MAP & CONTROLS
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
    lguPinsLayer = L.layerGroup().addTo(map);

    map.setView(MAP_CENTER, MAP_ZOOM);
    setBasemap('satellite');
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

function populateYearOptions() {
    if (!yearFilter) return;
    const prevVal = yearFilter.value || 'All';
    const years = [
        ...new Set(
            [...biteIncidentRows, ...sabReportRows]
                .map((r) => Number(r.Year))
                .filter((y) => Number.isFinite(y) && y > 0)
        )
    ].sort((a, b) => b - a);

    yearFilter.innerHTML = '<option value="All">All Years</option>';
    years.forEach((yr) => {
        const opt = document.createElement('option');
        opt.value = String(yr);
        opt.textContent = String(yr);
        yearFilter.appendChild(opt);
    });

    const valid = new Set(['All', ...years.map(String)]);
    yearFilter.value = valid.has(prevVal) ? prevVal : 'All';

    if (yearFilter.value !== 'All') {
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
            ? [biteIncidentRows]
            : [biteIncidentRows, sabReportRows];

    sources.forEach((arr) => {
        arr.forEach((r) => {
            if (r.DateStr && incidentValue(r) > 0) set.add(r.DateStr);
        });
    });
    return set;
}

function renderCalendarPopover(slot) {
    const popover = $(`calendarPopover${slot}`);
    const labelEl = $(`calendarLabel${slot}`);
    if (labelEl) labelEl.textContent = formatCalendarSelectionShort(slot);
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
        cells.push(`<button type="button" class="cal-day-btn is-muted" disabled>${daysInPrevMonth - i}</button>`);
    }

    for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const isSelected = st.type === 'date' && st.dateStr === dateStr;
        const hasData = datesWithData.has(dateStr);
        const cls = ['cal-day-btn', isSelected ? 'is-selected' : '', hasData ? 'has-data' : '']
            .filter(Boolean)
            .join(' ');
        cells.push(`<button type="button" class="${cls}" data-date="${esc(dateStr)}">${d}</button>`);
    }

    const remainder = cells.length % 7 === 0 ? 0 : 7 - (cells.length % 7);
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
        <div class="cal-grid">${cells.join('')}</div>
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
        refreshMap();
    });

    popover.querySelector('[data-cal-clear]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        st.type = 'none';
        st.monthKey = null;
        st.dateStr = null;
        popover.hidden = true;
        $(`calendarBtn${slot}`)?.setAttribute('aria-expanded', 'false');
        refreshMap();
    });
}

function updateLguSelectionUI() {
    const labelEl = $('lguSelectionLabel');
    const chipsBar = $('selectedLgusBar');

    if (labelEl) {
        if (selectedLguIds.size === 0) {
            labelEl.textContent = 'All Active CRIS LGUs';
        } else if (selectedLguIds.size === 1) {
            const id = [...selectedLguIds][0];
            const found = activeCrisLgus.find((x) => x.id === id);
            labelEl.textContent = found ? found.municipality : '1 LGU Selected';
        } else {
            labelEl.textContent = `${selectedLguIds.size} LGUs Selected`;
        }
    }

    if (!chipsBar) return;
    if (selectedLguIds.size === 0) {
        chipsBar.hidden = true;
        chipsBar.innerHTML = '';
        return;
    }

    chipsBar.hidden = false;
    const chips = [...selectedLguIds].map((id) => {
        const lgu = activeCrisLgus.find((x) => x.id === id);
        const label = lgu ? lgu.municipality : id;
        return `
            <span class="mun-chip">
                ${esc(label)}
                <button type="button" class="mun-chip-remove" data-lgu-id="${esc(id)}" aria-label="Remove ${esc(label)}">&times;</button>
            </span>
        `;
    });

    chipsBar.innerHTML = `
        <span class="chips-prefix">Comparing LGUs:</span>
        ${chips.join('')}
        <button type="button" class="mun-chip-clear-all" id="lguChipsResetBtn">Show All</button>
    `;

    chipsBar.querySelectorAll('.mun-chip-remove').forEach((btn) => {
        btn.addEventListener('click', () => {
            selectedLguIds.delete(btn.dataset.lguId);
            renderLguCheckboxes();
            updateLguSelectionUI();
            refreshMap();
        });
    });

    $('lguChipsResetBtn')?.addEventListener('click', () => {
        selectedLguIds.clear();
        renderLguCheckboxes();
        updateLguSelectionUI();
        refreshMap();
    });
}

function renderLguCheckboxes() {
    const listEl = $('lguCheckboxList');
    if (!listEl) return;

    const query = ($('lguSearchInput')?.value || '').trim().toLowerCase();
    const matches = activeCrisLgus.filter(
        (lgu) =>
            lgu.municipality.toLowerCase().includes(query) ||
            lgu.name.toLowerCase().includes(query)
    );

    if (matches.length === 0) {
        listEl.innerHTML = '<div class="multi-select-empty">No active CRIS LGUs found</div>';
        return;
    }

    listEl.innerHTML = matches
        .map((lgu) => {
            const checked = selectedLguIds.has(lgu.id) ? 'checked' : '';
            return `
                <label class="multi-select-option">
                    <span class="multi-select-option-left">
                        <input type="checkbox" class="lgu-checkbox" value="${esc(lgu.id)}" ${checked}>
                        <span class="lgu-option-info">
                            <span class="lgu-option-name">${esc(lgu.municipality)}</span>
                            <span class="lgu-option-sub">${esc(lgu.name)}</span>
                        </span>
                    </span>
                    <span class="lgu-option-count">${num(lgu.registeredAnimals).toLocaleString()}</span>
                </label>
            `;
        })
        .join('');

    listEl.querySelectorAll('.lgu-checkbox').forEach((cb) => {
        cb.addEventListener('change', (e) => {
            if (e.target.checked) selectedLguIds.add(e.target.value);
            else selectedLguIds.delete(e.target.value);
            updateLguSelectionUI();
            refreshMap();
        });
    });
}

function getScopedIncidentRows(typeKey) {
    const normalizedType = normalizeLayer(typeKey);
    const yr = currentYear();
    const selectedMuns = new Set(getVisibleLgus().map((l) => normStr(l.municipality)));

    let rows =
        normalizedType === 'sab'
            ? sabReportRows.filter((r) => num(r.sabCount) > 0).map((r) => ({ ...r, _layerType: 'sab' }))
            : biteIncidentRows
                  .filter((r) => biteCountFromRow(r) > 0)
                  .map((r) => ({
                      ...r,
                      _layerType: 'bite',
                      incidentCategory: 'Animal Bite Incident'
                  }));

    if (yr !== 'All') {
        rows = rows.filter((r) => String(r.Year) === yr);
    }

    if (selectedLguIds.size > 0) {
        rows = rows.filter((r) => selectedMuns.has(normStr(r.Municipality)));
    }

    return rows;
}

function getBaseRowsForLayer() {
    const layer = currentLayer();
    if (layer === 'bite') return getScopedIncidentRows('bite');
    if (layer === 'sab') return getScopedIncidentRows('sab');
    if (layer === 'lgu') return [];
    return [...getScopedIncidentRows('bite'), ...getScopedIncidentRows('sab')];
}

function getFilteredData() {
    const base = getBaseRowsForLayer();
    const hasA = calendarState.A.type !== 'none';
    const hasB = calendarState.B.type !== 'none';
    if (!hasA && !hasB) return base;

    return base.filter(
        (r) =>
            (hasA && rowMatchesSelection(r, calendarState.A)) ||
            (hasB && rowMatchesSelection(r, calendarState.B))
    );
}

function getActivePopulation(municipalitiesInData) {
    if (selectedLguIds.size > 0) {
        let sum = 0;
        getVisibleLgus().forEach((lgu) => {
            sum += municipalityPopulations[normStr(lgu.municipality)] || 0;
        });
        if (sum > 0) return sum;
    }

    if (totalHumanPopulation > 0) return totalHumanPopulation;

    let fallback = 0;
    municipalitiesInData.forEach((key) => {
        fallback += municipalityPopulations[key] || 0;
    });
    return fallback > 0 ? fallback : FALLBACK_POPULATION;
}

function updateStatistics(data) {
    const municipalities = new Set(
        (data || []).map((r) => normStr(r.Municipality)).filter(Boolean)
    );
    const population = getActivePopulation(municipalities);
    setText('humanPopulation', population.toLocaleString());

    const layer = currentLayer();
    const biteIncidents = (data || [])
        .filter((r) => rowLayerType(r) === 'bite')
        .reduce((s, r) => s + biteCountFromRow(r), 0);

    const incidenceRate = population > 0 ? (biteIncidents / population) * 100 : 0;
    setText('incidentsRate', `${incidenceRate.toFixed(2)}%`);

    if (layer === 'lgu') {
        setText('periodDeltaLabel', 'Active CRIS LGUs Shown');
        setText('periodDeltaValue', `${getVisibleLgus().length} LGUs`);
        return;
    }

    const scoped = getBaseRowsForLayer();
    const hasA = calendarState.A.type !== 'none';
    const hasB = calendarState.B.type !== 'none';
    const sumSel = (sel) =>
        scoped.filter((r) => rowMatchesSelection(r, sel)).reduce((s, r) => s + incidentValue(r), 0);

    if (hasA && hasB) {
        setText('periodDeltaLabel', `${formatCalendarSelectionShort('B')} vs ${formatCalendarSelectionShort('A')}`);
        setText('periodDeltaValue', formatDelta(sumSel(calendarState.B), sumSel(calendarState.A)));
    } else if (hasA) {
        setText('periodDeltaLabel', `Selected (${formatCalendarSelectionShort('A')})`);
        setText('periodDeltaValue', `${sumSel(calendarState.A).toLocaleString()} records`);
    } else if (hasB) {
        setText('periodDeltaLabel', `Selected (${formatCalendarSelectionShort('B')})`);
        setText('periodDeltaValue', `${sumSel(calendarState.B).toLocaleString()} records`);
    } else {
        setText('periodDeltaLabel', 'Period Comparison');
        setText('periodDeltaValue', 'Pick A & B');
    }
}

function updateSidePanel(filteredData) {
    const container = $('topMunicipalities');
    const caption = $('rankingCaption');
    if (!container) return;

    const layer = currentLayer();
    const visibleLgus = getVisibleLgus();

    if (layer === 'lgu') {
        if (caption) caption.textContent = `${visibleLgus.length} active CRIS LGU(s) in Iloilo`;
        container.innerHTML = visibleLgus.length
            ? visibleLgus
                  .slice(0, TOP_LGU_COUNT)
                  .map(
                      (lgu, idx) => `
                <div class="top-item">
                    <span class="rank">${idx + 1}</span>
                    <div class="top-item-info">
                        <span class="name" title="${esc(lgu.municipality)}">${esc(lgu.municipality)}</span>
                        <span class="sub-label">${esc(lgu.name)}</span>
                    </div>
                    <strong class="count">${num(lgu.registeredAnimals).toLocaleString()}</strong>
                </div>`
                  )
                  .join('')
            : '<p class="panel-empty">No active CRIS LGU records found.</p>';
        return;
    }

    const totals = new Map();
    filteredData.forEach((row) => {
        const val = incidentValue(row);
        if (val <= 0) return;
        const mun = String(row.Municipality ?? '').trim();
        if (!mun) return;
        totals.set(mun, (totals.get(mun) || 0) + val);
    });

    if (caption) {
        caption.textContent =
            layer === 'sab'
                ? 'Ranked by suspicious animal behavior reports'
                : 'Ranked by animal bite incidents for the current selection';
    }

    const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_LGU_COUNT);
    container.innerHTML = ranked.length
        ? ranked
              .map(
                  ([name, count], index) => `
            <div class="top-item">
                <span class="rank">${index + 1}</span>
                <div class="top-item-info">
                    <span class="name" title="${esc(name)}">${esc(name)}</span>
                </div>
                <strong class="count">${count.toLocaleString()}</strong>
            </div>`
              )
              .join('')
        : '<p class="panel-empty">No incident records match this selection.</p>';
}

/* ==========================================================================
   PINS, HEAT LAYERS & POPUPS
   ========================================================================== */

function groupByLocation(rows) {
    const groups = new Map();
    rows.forEach((row) => {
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
                sabTotal: 0
            });
        }
        const g = groups.get(key);
        const type = rowLayerType(row);
        g.rows.push(row);
        g.value += incidentValue(row);
        if (type === 'bite') g.biteTotal += biteCountFromRow(row);
        if (type === 'sab') g.sabTotal += num(row.sabCount);
    });
    return [...groups.values()];
}

function buildLocationPopup(loc, layer) {
    const first = loc.rows[0];
    const title = first.Address || first.Municipality || 'Location';

    if (layer === 'all') {
        return `
            <div class="popup-title">${esc(title)}</div>
            <dl class="popup-grid">
                <dt>Municipality</dt><dd>${esc(first.Municipality || '—')}</dd>
                <dt>Animal bite incidents</dt><dd>${loc.biteTotal.toLocaleString()}</dd>
                <dt>SAB reports</dt><dd>${loc.sabTotal.toLocaleString()}</dd>
            </dl>`;
    }

    if (layer === 'sab') {
        return `
            <div class="popup-title">${esc(title)}</div>
            <dl class="popup-grid">
                <dt>Municipality</dt><dd>${esc(first.Municipality || '—')}</dd>
                <dt>SAB reports</dt><dd>${loc.sabTotal.toLocaleString()}</dd>
            </dl>`;
    }

    return `
        <div class="popup-title">${esc(title)}</div>
        <dl class="popup-grid">
            <dt>Municipality</dt><dd>${esc(first.Municipality || '—')}</dd>
            <dt>Animal bite incidents</dt><dd>${loc.biteTotal.toLocaleString()}</dd>
        </dl>`;
}

function renderActiveLguPins() {
    if (!lguPinsLayer) return;
    lguPinsLayer.clearLayers();

    const layer = currentLayer();
    if (layer !== 'all' && layer !== 'lgu') return;

    const lgus = getVisibleLgus();
    const coordCount = new Map();

    lgus.forEach((lgu) => {
        if (!isValidCoord(lgu.lat, lgu.lng)) return;
        const key = `${lgu.lat.toFixed(4)},${lgu.lng.toFixed(4)}`;
        const idx = coordCount.get(key) || 0;
        coordCount.set(key, idx + 1);

        const nudge = idx === 0 ? 0 : 0.0022;
        const angle = idx * 1.1;
        const lat = lgu.lat + Math.cos(angle) * nudge;
        const lng = lgu.lng + Math.sin(angle) * nudge;

        const icon = L.divIcon({
            className: 'lgu-pin-wrapper',
            html: `<div class="lgu-pin-marker ${selectedLguIds.has(lgu.id) ? 'is-selected' : ''}" title="${esc(lgu.municipality)}"><i class="fa-solid fa-landmark-flag"></i></div>`,
            iconSize: [28, 28],
            iconAnchor: [14, 14]
        });

        const marker = L.marker([lat, lng], { icon });
        marker.bindPopup(
            `
            <div class="popup-title">${esc(lgu.municipality)}</div>
            <dl class="popup-grid">
                <dt>CRIS LGU</dt><dd>${esc(lgu.name)}</dd>
                <dt>Registered animals</dt><dd>${num(lgu.registeredAnimals).toLocaleString()}</dd>
            </dl>
            `,
            { className: 'heat-popup' }
        );
        lguPinsLayer.addLayer(marker);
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

    renderActiveLguPins();

    const layer = currentLayer();
    const bounds = [];

    if (layer === 'all' || layer === 'bite') {
        bounds.push(...addTypedHeatLayer((data || []).filter((r) => rowLayerType(r) === 'bite'), 'bite'));
    }

    if (layer === 'all' || layer === 'sab') {
        bounds.push(...addTypedHeatLayer((data || []).filter((r) => rowLayerType(r) === 'sab'), 'sab'));
    }

    const interactiveRows = (data || []).filter((r) => {
        const t = rowLayerType(r);
        if (layer === 'all') return t === 'bite' || t === 'sab';
        return t === layer;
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

function fitToData() {
    if (!map) return;
    const pts = [];
    getFilteredData()
        .filter((r) => incidentValue(r) > 0)
        .forEach((r) => {
            if (isValidCoord(Number(r.Latitude), Number(r.Longitude))) {
                pts.push([Number(r.Latitude), Number(r.Longitude)]);
            }
        });
    if (currentLayer() === 'all' || currentLayer() === 'lgu') {
        getVisibleLgus().forEach((lgu) => {
            if (isValidCoord(lgu.lat, lgu.lng)) pts.push([lgu.lat, lgu.lng]);
        });
    }
    if (pts.length > 0) map.fitBounds(pts, { padding: [40, 40] });
    else map.setView(MAP_CENTER, MAP_ZOOM);
}

function updateLegend() {
    const active = currentLayer();
    const yr = currentYear();

    const totalBites = biteIncidentRows
        .filter((r) => yr === 'All' || String(r.Year) === yr)
        .reduce((s, r) => s + biteCountFromRow(r), 0);

    const totalSab = sabReportRows
        .filter((r) => yr === 'All' || String(r.Year) === yr)
        .reduce((s, r) => s + num(r.sabCount), 0);

    setText('legendBiteCount', totalBites.toLocaleString());
    setText('legendLguCount', `${getVisibleLgus().length} LGUs`);
    setText('legendSabCount', totalSab.toLocaleString());

    document.querySelectorAll('[data-legend]').forEach((item) => {
        const itemLayer = normalizeLayer(item.dataset.legend);
        item.classList.toggle('is-active', active === 'all' || active === itemLayer);
    });
}

function updateMapState(data) {
    const layer = currentLayer();
    if (!dataLoaded) {
        setHidden('mapLoading', false);
        setHidden('mapEmpty', true);
        return;
    }
    setHidden('mapLoading', true);

    const hasIncidents = (data || []).some((r) => incidentValue(r) > 0);
    const hasLgus = (layer === 'all' || layer === 'lgu') && getVisibleLgus().length > 0;

    if (!hasIncidents && !hasLgus) {
        setText('mapEmptyText', 'No records match the selected filters.');
        setHidden('mapEmpty', false);
    } else {
        setHidden('mapEmpty', true);
    }
}

function refreshMap() {
    if (!map) return;
    const filtered = getFilteredData();
    renderCalendarPopover('A');
    renderCalendarPopover('B');
    renderLguCheckboxes();
    updateStatistics(filtered);
    updateSidePanel(filtered);
    updateLegend();
    drawHeatmap(filtered);
    updateMapState(filtered);
}

function closeAllPopovers(exceptId = null) {
    ['calendarPopoverA', 'calendarPopoverB', 'lguDropdownMenu'].forEach((id) => {
        if (id === exceptId) return;
        const el = $(id);
        if (el) el.hidden = true;
    });
    $('calendarBtnA')?.setAttribute('aria-expanded', 'false');
    $('calendarBtnB')?.setAttribute('aria-expanded', 'false');
    $('lguDropdownBtn')?.setAttribute('aria-expanded', 'false');
}

function initializeControls() {
    yearFilter = $('yearFilter');
    layerFilter = $('layerFilter');

    yearFilter?.addEventListener('change', () => {
        populateYearOptions();
        refreshMap();
    });
    layerFilter?.addEventListener('change', refreshMap);

    ['A', 'B'].forEach((slot) => {
        const btn = $(`calendarBtn${slot}`);
        const popover = $(`calendarPopover${slot}`);
        if (!btn || !popover) return;
        renderCalendarPopover(slot);
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = popover.hidden;
            closeAllPopovers(open ? popover.id : null);
            popover.hidden = !open;
            btn.setAttribute('aria-expanded', String(open));
        });
        popover.addEventListener('click', (e) => e.stopPropagation());
    });

    const lguBtn = $('lguDropdownBtn');
    const lguMenu = $('lguDropdownMenu');
    const lguSearch = $('lguSearchInput');
    if (lguBtn && lguMenu) {
        lguBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const open = lguMenu.hidden;
            closeAllPopovers(open ? lguMenu.id : null);
            lguMenu.hidden = !open;
            lguBtn.setAttribute('aria-expanded', String(open));
            if (open && lguSearch) lguSearch.focus();
        });
        lguMenu.addEventListener('click', (e) => e.stopPropagation());
        lguSearch?.addEventListener('input', renderLguCheckboxes);
        $('selectAllLgusBtn')?.addEventListener('click', () => {
            selectedLguIds.clear();
            updateLguSelectionUI();
            renderLguCheckboxes();
            refreshMap();
        });
        $('clearLgusBtn')?.addEventListener('click', () => {
            selectedLguIds.clear();
            updateLguSelectionUI();
            renderLguCheckboxes();
            refreshMap();
        });
    }

    document.addEventListener('click', () => closeAllPopovers(null));

    document.querySelectorAll('[data-legend]').forEach((item) => {
        item.addEventListener('click', () => {
            if (!layerFilter) return;
            const target = normalizeLayer(item.dataset.legend);
            layerFilter.value = currentLayer() === target ? 'all' : target;
            refreshMap();
        });
    });

    document.querySelectorAll('[data-basemap]').forEach((btn) =>
        btn.addEventListener('click', () => setBasemap(btn.dataset.basemap))
    );
    $('resetViewBtn')?.addEventListener('click', fitToData);
}

document.addEventListener('DOMContentLoaded', async () => {
    initializeMap();
    initializeControls();
    updateMapState(null);

    listenToProvincePopulation(({ totalPop, muniPop }) => {
        totalHumanPopulation = totalPop || 0;
        municipalityPopulations = muniPop || {};
        refreshMap();
    });

    try {
        activeCrisLgus = (await fetchActiveCrisLgus()) || [];
        updateLguSelectionUI();
        refreshMap();
    } catch (error) {
        console.error('PVO LGU load error:', error);
    }

    if (unsubscribeBites) unsubscribeBites();
    unsubscribeBites = subscribeToBiteIncidentRows(
        (bites) => {
            biteIncidentRows = bites || [];
            dataLoaded = true;
            populateYearOptions();
            refreshMap();
        },
        (err) => {
            console.error('PVO bite stream error:', err);
            biteIncidentRows = [];
            dataLoaded = true;
            setText('mapEmptyText', 'Unable to load PVO heatmap data. Please refresh.');
            setHidden('mapEmpty', false);
        }
    );

    if (unsubscribeSab) unsubscribeSab();
    unsubscribeSab = subscribeToSabReports(
        (sabRows) => {
            sabReportRows = sabRows || [];
            dataLoaded = true;
            populateYearOptions();
            refreshMap();
        },
        () => {
            sabReportRows = [];
            refreshMap();
        }
    );
});