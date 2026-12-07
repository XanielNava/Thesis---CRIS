import {
    resolveItrFacilitySession,
    fetchPreviewRecordNumber,
    fetchPrefillPatientRecord,
    saveItrPatientRecord
} from '../db/itr-db.js';

let activeFacilityUid = sessionStorage.getItem("activeFacilityId") || null;
const activePersonnelName = sessionStorage.getItem("activePersonnelName") || "Duty Staff";
let currentPrefillDocId = null;

document.addEventListener('DOMContentLoaded', async () => {
    // -------------------------------------------------------------------------
    // 1. DOM REFERENCES & SAFE DECLARATIONS
    // -------------------------------------------------------------------------
    const getVal = (id) => document.getElementById(id)?.value?.trim() ?? '';
    const setVal = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.value = value ?? '';
    };

    const PEP_DAYS = [0, 3, 7, 14, 28];
    const consultDateTimeInput = document.getElementById("consultDateTime");
    const dateInputDay0 = document.getElementById("dateInputDay0");
    const scheduleHelpText = document.getElementById("scheduleHelpText");
    const birthdayInput = document.getElementById('birthday');
    const ageInput = document.getElementById('age');
    const animalType = document.getElementById('animalType');
    const animalOtherWrap = document.getElementById('animalOtherWrap');
    const uploadBox = document.getElementById('uploadBox');
    const woundPhoto = document.getElementById('woundPhoto');
    const uploadPrompt = document.getElementById('uploadPrompt');
    const uploadPreviewWrap = document.getElementById('uploadPreviewWrap');
    const uploadPreview = document.getElementById('uploadPreview');
    const removePhoto = document.getElementById('removePhoto');
    const resetBtn = document.getElementById('resetBtn');
    const itrForm = document.getElementById('itrForm');

    let capturedBase64Photo = null;

    // -------------------------------------------------------------------------
    // 2. UI HELPER FUNCTIONS
    // -------------------------------------------------------------------------
    function setDefaultConsultTime() {
        if (consultDateTimeInput && !consultDateTimeInput.value) {
            const now = new Date();
            now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
            consultDateTimeInput.value = now.toISOString().slice(0, 16);
        }
    }

    function formatDateForInput(dateObj) {
        const y = dateObj.getFullYear();
        const m = String(dateObj.getMonth() + 1).padStart(2, '0');
        const d = String(dateObj.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }

    function addDays(baseDate, days) {
        const result = new Date(baseDate);
        result.setDate(result.getDate() + days);
        return result;
    }

    function computeAgeFromDob(dobStr) {
        if (!dobStr) return null;
        const [y, m, d] = dobStr.split('-').map(Number);
        if (!y || !m || !d) return null;
        const today = new Date();
        let years = today.getFullYear() - y;
        const hasHadBirthday =
            (today.getMonth() + 1 > m) ||
            (today.getMonth() + 1 === m && today.getDate() >= d);
        if (!hasHadBirthday) years--;
        return Math.max(years, 0);
    }

    function getPillValue(name) {
        const active = document.querySelector(`.pill-group[data-name="${name}"] .pill.active`);
        return active ? active.dataset.value : '';
    }

    function setPillValue(name, value) {
        if (!value) return;
        const group = document.querySelector(`.pill-group[data-name="${name}"]`);
        if (!group) return;
        group.querySelectorAll('.pill').forEach((p) => {
            p.classList.toggle('active', p.dataset.value.toLowerCase() === String(value).toLowerCase());
        });
    }

    function syncCheckRow(row) {
        const checked = row.querySelector('input[type="checkbox"]').checked;
        row.querySelectorAll('[data-field]').forEach((el) => {
            el.disabled = !checked;
            if (!checked) el.value = '';
        });
    }

    function setCheckRow(group, value, checked, fields = {}) {
        const row = document.querySelector(`.check-row[data-group="${group}"][data-value="${value}"]`);
        if (!row) return;
        row.querySelector('input[type="checkbox"]').checked = checked;
        syncCheckRow(row);
        Object.entries(fields).forEach(([name, val]) => {
            const field = row.querySelector(`[data-field="${name}"]`);
            if (field && checked) field.value = val;
        });
    }

    function getCheckedMap(group) {
        const result = {};
        document.querySelectorAll(`.check-row[data-group="${group}"]`).forEach((row) => {
            if (!row.querySelector('input[type="checkbox"]').checked) return;
            const fields = {};
            row.querySelectorAll('[data-field]').forEach((el) => {
                fields[el.dataset.field] = el.value ? el.value.trim() : '';
            });
            result[row.dataset.value] = fields;
        });
        return result;
    }

    function toggleAnimalOther() {
        if (animalOtherWrap && animalType) {
            animalOtherWrap.hidden = animalType.value !== 'Other';
        }
    }

    function recalculatePepSchedule(fromDay0Input = false) {
        const category = getPillValue('exposureCategory');
        const baseDateVal = (fromDay0Input && dateInputDay0 && dateInputDay0.value)
            ? dateInputDay0.value
            : (consultDateTimeInput ? consultDateTimeInput.value.split('T')[0] : '');

        if (!baseDateVal) return;

        const [year, month, day] = baseDateVal.split('-').map(Number);
        if (!year || !month || !day) return;
        const baseDate = new Date(year, month - 1, day);
        const isCategoryI = category === 'I';

        PEP_DAYS.forEach((offset) => {
            setVal(`dateInputDay${offset}`, formatDateForInput(addDays(baseDate, offset)));

            const card = document.getElementById(`cardDay${offset}`);
            if (card) {
                card.classList.toggle('disabled', isCategoryI);
                card.classList.toggle('active', !isCategoryI);
            }
        });

        if (scheduleHelpText) {
            scheduleHelpText.innerHTML = isCategoryI
                ? `<strong class="text-danger">Category I Exposure:</strong> PEP is not required according to DOH protocols.`
                : `<strong class="text-success">Category ${category || 'II/III'} PEP Active:</strong> Target dates auto-calculated.`;
        }
    }

    async function updateRecordNoPreview(facilityId) {
        const recordNoField = document.getElementById('recordNo');
        if (!recordNoField) return;
        recordNoField.value = await fetchPreviewRecordNumber(facilityId);
    }

    /**
     * Populates ITR inputs from a mobile QR pre-fill document (`patients/{prefillId}`),
     * supporting both the Flutter app's `patient.*` / `philHealthMembership.*` schema
     * and the standardized top-level web ITR schema.
     */
    function applyPrefillToForm(data) {
        const p = data.patient || data.patientInfo || {};
        const addr = data.address || {};
        const phicData = data.phic || {};
        const appPhic = data.philHealthMembership || {};
        const expObj = data.exposure || {};

        // 1. Personal Information
        setVal('lastName', data.lastName || p.lastName);
        setVal('firstName', data.firstName || p.firstName || data.name);
        setVal('middleName', data.middleName || p.middleName);
        setVal('suffix', data.suffix || p.suffix);

        const dob = data.birthday || p.dateOfBirth || '';
        setVal('birthday', dob);

        const rawAge = data.age ?? p.age;
        if (rawAge !== undefined && rawAge !== null && rawAge !== '') {
            setVal('age', rawAge);
        } else if (dob) {
            const computedAge = computeAgeFromDob(dob);
            if (computedAge !== null) setVal('age', computedAge);
        }

        setVal('sex', data.sex || p.sex);
        setVal('civilStatus', data.civilStatus || p.civilStatus);
        setVal('religion', data.religion || p.religion);
        setVal('contactNo', data.contactNo || data.mobileNumber || p.contactNumber || p.contactNo);
        setVal('spouseName', data.spouseName || p.husbandOrWife);
        setVal('parentName', data.parentName || p.fatherOrMotherName || p.guardianName);

        // 2. Patient Home Address
        setVal('houseStreet', addr.houseStreet || p.streetAddress || data.patientStreet || data.houseStreet || data.street);
        setVal('barangay', addr.barangay || p.barangay || data.patientBarangay || data.barangay);
        setVal('cityMunicipality', addr.cityMunicipality || p.municipality || data.patientMunicipality || data.cityMunicipality);
        setVal('province', addr.province || p.province || data.patientProvince || data.province || 'Iloilo');

        // 3. PhilHealth Categories
        if (phicData.categories && typeof phicData.categories === 'object') {
            Object.entries(phicData.categories).forEach(([key, fields]) => {
                setCheckRow('phic', key, true, fields || {});
            });
        }

        if (Array.isArray(appPhic.selections)) {
            const labelToKey = {
                'nhts': 'nhts',
                '4ps': 'fourPs',
                'senior citizen': 'seniorCitizen',
                'lgu sponsored': 'lguSponsored',
                'others': 'others'
            };

            appPhic.selections.forEach((label) => {
                const key = labelToKey[String(label).toLowerCase().trim()];
                if (key) {
                    const extraFields =
                        key === 'others' && appPhic.otherSpecify
                            ? { details: appPhic.otherSpecify }
                            : {};
                    setCheckRow('phic', key, true, extraFields);
                }
            });
        }

        if (phicData.membership) {
            setPillValue('phicMembership', phicData.membership);
        }

        // 4. Exposure / Incident Location & Animal Fields
        if (data.exposureDate || expObj.date) {
            setVal('exposureDate', data.exposureDate || expObj.date);
        }
        if (data.exposureTime || expObj.time) {
            setVal('exposureTime', data.exposureTime || expObj.time);
        }
        if (expObj.place || expObj.landmark || data.incidentPlace) {
            setVal('incidentPlace', expObj.place || expObj.landmark || data.incidentPlace);
        }
        setVal(
            'incidentBarangay',
            expObj.barangay || data.incidentBarangay || data.barangay || addr.barangay || p.barangay
        );
        setVal(
            'incidentMunicipality',
            expObj.municipality || data.incidentMunicipality || data.municipality || addr.cityMunicipality || p.municipality
        );
        setVal(
            'incidentProvince',
            expObj.province || data.incidentProvince || data.province || addr.province || p.province || 'Iloilo'
        );

        const animalObj = data.animal || {};
        const rawAnimal = data.animalType || expObj.animalType || animalObj.species || animalObj.type || '';
        if (rawAnimal && animalType) {
            const knownOption = Array.from(animalType.options).some(
                (opt) => opt.value.toLowerCase() === rawAnimal.toLowerCase()
            );
            if (knownOption) {
                animalType.value = rawAnimal;
            } else {
                animalType.value = 'Other';
                setVal('animalOther', rawAnimal);
            }
            toggleAnimalOther();
        }

        if (data.animalStatus || expObj.animalStatus || animalObj.ownership) {
            setVal('animalStatus', data.animalStatus || expObj.animalStatus || animalObj.ownership);
        }
        if (data.biteArea || expObj.biteArea) {
            const area = data.biteArea || expObj.biteArea;
            setVal('biteArea', Array.isArray(area) ? area.join(', ') : area);
        }
    }

    // -------------------------------------------------------------------------
    // 3. INITIALIZE STATE
    // -------------------------------------------------------------------------
    setVal('physician', activePersonnelName);
    setDefaultConsultTime();

    if (activeFacilityUid) {
        await updateRecordNoPreview(activeFacilityUid);
    }

    resolveItrFacilitySession(async (resolvedId) => {
        if (resolvedId) {
            activeFacilityUid = resolvedId;
            await updateRecordNoPreview(activeFacilityUid);
        }
    });

    const urlParams = new URLSearchParams(window.location.search);
    currentPrefillDocId = urlParams.get("prefillId");
    if (currentPrefillDocId) {
        try {
            const prefillData = await fetchPrefillPatientRecord(currentPrefillDocId);
            if (prefillData) {
                applyPrefillToForm(prefillData);
            } else {
                console.warn("Pre-fill document not found in patients:", currentPrefillDocId);
            }
        } catch (err) {
            console.warn("Intake prefill error:", err);
        }
    }

    recalculatePepSchedule();

    // -------------------------------------------------------------------------
    // 4. EVENT LISTENERS
    // -------------------------------------------------------------------------
    if (birthdayInput && ageInput) {
        birthdayInput.addEventListener('change', () => {
            const computedAge = computeAgeFromDob(birthdayInput.value);
            if (computedAge !== null) {
                ageInput.value = computedAge;
            }
        });

        ageInput.addEventListener('input', () => {
            const enteredAge = parseInt(ageInput.value, 10);
            if (!isNaN(enteredAge) && enteredAge >= 0 && enteredAge <= 120) {
                if (!birthdayInput.value) {
                    const currentYear = new Date().getFullYear();
                    birthdayInput.value = `${currentYear - enteredAge}-01-01`;
                }
            }
        });
    }

    document.querySelectorAll('.pill-group').forEach((group) => {
        group.addEventListener('click', (e) => {
            const pill = e.target.closest('.pill');
            if (!pill) return;
            group.querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === pill));
            if (group.dataset.name === 'exposureCategory') recalculatePepSchedule();
        });
    });

    document.querySelectorAll('.check-row').forEach((row) => {
        row.querySelector('input[type="checkbox"]').addEventListener('change', () => syncCheckRow(row));
        syncCheckRow(row);
    });

    if (consultDateTimeInput) consultDateTimeInput.addEventListener('change', () => recalculatePepSchedule(false));
    if (dateInputDay0) dateInputDay0.addEventListener('change', () => recalculatePepSchedule(true));
    if (animalType) animalType.addEventListener('change', toggleAnimalOther);

    if (uploadBox && woundPhoto) {
        uploadBox.addEventListener('click', (e) => {
            if (!e.target.closest('.remove-photo')) woundPhoto.click();
        });

        woundPhoto.addEventListener('change', () => {
            const file = woundPhoto.files[0];
            if (file) {
                const reader = new FileReader();
                reader.onload = (ev) => {
                    capturedBase64Photo = ev.target.result;
                    uploadPreview.src = capturedBase64Photo;
                    uploadPrompt.hidden = true;
                    uploadPreviewWrap.hidden = false;
                };
                reader.readAsDataURL(file);
            }
        });
    }

    if (removePhoto) {
        removePhoto.addEventListener('click', (e) => {
            e.stopPropagation();
            woundPhoto.value = '';
            capturedBase64Photo = null;
            uploadPreview.src = '';
            uploadPrompt.hidden = false;
            uploadPreviewWrap.hidden = true;
        });
    }

    if (resetBtn) {
        resetBtn.addEventListener('click', () => {
            if (!confirm('Clear all form inputs?')) return;
            const recordNoField = document.getElementById('recordNo');
            const physicianField = document.getElementById('physician');
            const keptRecordNo = recordNoField ? recordNoField.value : '';
            const keptPhysician = physicianField ? physicianField.value : '';

            itrForm.reset();

            if (recordNoField) recordNoField.value = keptRecordNo;
            if (physicianField) physicianField.value = keptPhysician;

            document.querySelectorAll('.pill.active').forEach((p) => p.classList.remove('active'));
            document.querySelectorAll('.check-row').forEach(syncCheckRow);
            toggleAnimalOther();
            if (removePhoto) removePhoto.click();

            setDefaultConsultTime();
            recalculatePepSchedule();
        });
    }

    // -------------------------------------------------------------------------
    // 5. FORM COLLECTION & SUBMISSION HANDLER
    // -------------------------------------------------------------------------
    async function handleTreatmentRecordSave(e) {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }

        const resolvedFacilityId = activeFacilityUid || sessionStorage.getItem("activeFacilityId");
        if (!resolvedFacilityId) {
            alert("Session Expired: Please scan your staff badge to re-authenticate.");
            return false;
        }

        const lName = getVal('lastName');
        const fName = getVal('firstName');
        const ageVal = getVal('age');
        const sexVal = getVal('sex');

        if (!lName || !fName || !ageVal || !sexVal) {
            alert("Incomplete Patient Information: Please fill in at least the Last Name, First Name, Age, and Sex.");
            return false;
        }

        const submitBtn = itrForm?.querySelector('button[type="submit"]');
        const submitBtnHtml = submitBtn ? submitBtn.innerHTML : '';
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Saving to Clinical Database...`;
        }

        try {
            const selectedAnimal = animalType.value === 'Other' ? getVal('animalOther') : animalType.value;
            const exposureCatValue = getPillValue('exposureCategory');

            const mName = getVal('middleName');
            const suffix = getVal('suffix');
            const parsedFullName = `${lName}, ${fName}${mName ? ' ' + mName : ''}${suffix ? ' ' + suffix : ''}`.trim();

            // Patient home address
            const patientStreet = getVal('houseStreet');
            const patientBrgy = getVal('barangay');
            const patientCity = getVal('cityMunicipality');
            const patientProv = getVal('province');
            const parsedPatientAddress = [patientStreet, patientBrgy, patientCity, patientProv]
                .filter((val) => val !== '')
                .join(', ');

            // Incident / bite location (falls back to patient home address when blank)
            const incPlace = getVal('incidentPlace');
            const incBrgy = getVal('incidentBarangay') || patientBrgy;
            const incMunicipality = getVal('incidentMunicipality') || patientCity;
            const incProvince = getVal('incidentProvince') || patientProv || 'Iloilo';
            const parsedIncidentAddress = [incPlace, incBrgy, incMunicipality, incProvince]
                .filter((val) => val !== '')
                .join(', ');

            const physicianOrders = getCheckedMap('physicianOrder');
            const pastHistory = getCheckedMap('pastHistory');

            const rigOrders = [['erig', 'ERIG'], ['hrig', 'HRIG']].filter(([key]) => physicianOrders[key]);
            const selectedRigType = rigOrders.map(([, label]) => label).join(' + ');
            const enteredRigDose = rigOrders
                .map(([key]) => physicianOrders[key].maxDose ? `${physicianOrders[key].maxDose} mL` : '')
                .filter(Boolean)
                .join(' + ');

            const formPayload = {
                itrDisplayNo: getVal('recordNo'),

                // Demographics
                lastName: lName,
                firstName: fName,
                middleName: mName,
                suffix: suffix,
                fullName: parsedFullName,
                name: parsedFullName,
                birthday: getVal('birthday') || null,
                age: Number(ageVal),
                sex: sexVal,
                civilStatus: getVal('civilStatus'),
                religion: getVal('religion'),
                contactNo: getVal('contactNo'),
                spouseName: getVal('spouseName'),
                parentName: getVal('parentName'),

                // Heatmap-facing case location (prioritizes incident location, falls back to patient address)
                streetAddress: incPlace || patientStreet,
                barangay: incBrgy,
                municipality: incMunicipality,
                province: incProvince,
                incidentBarangay: incBrgy,
                incidentMunicipality: incMunicipality,
                incidentProvince: incProvince,
                incidentAddress: parsedIncidentAddress,

                // Patient home address preserved explicitly
                patientAddress: {
                    houseStreet: patientStreet,
                    barangay: patientBrgy,
                    cityMunicipality: patientCity,
                    province: patientProv,
                    fullAddress: parsedPatientAddress
                },
                address: {
                    houseStreet: patientStreet,
                    barangay: incBrgy,
                    cityMunicipality: incMunicipality,
                    province: incProvince,
                    fullAddress: parsedIncidentAddress || parsedPatientAddress
                },

                // PhilHealth
                phic: {
                    categories: getCheckedMap('phic'),
                    membership: getPillValue('phicMembership') || "None"
                },

                // Exposure & Clinical Encounter
                exposure: {
                    date: getVal('exposureDate'),
                    time: getVal('exposureTime'),
                    place: incPlace,
                    landmark: incPlace,
                    barangay: incBrgy,
                    municipality: incMunicipality,
                    province: incProvince,
                    incidentAddress: parsedIncidentAddress,
                    animalType: selectedAnimal || "Unknown",
                    animalStatus: getVal('animalStatus'),
                    biteArea: getVal('biteArea'),
                    category: exposureCatValue ? `Category ${exposureCatValue}` : "Unclassified",
                    woundTypes: getCheckedMap('woundType')
                },

                // Top-level convenience fields
                exposureType: selectedAnimal ? `${selectedAnimal} Exposure` : "Animal Exposure",
                classification: exposureCatValue ? `Category ${exposureCatValue}` : "Unclassified",
                exposureDate: getVal('exposureDate'),
                consultDateTime: getVal('consultDateTime'),
                biteArea: getVal('biteArea'),
                animalType: selectedAnimal,
                animalStatus: getVal('animalStatus'),
                physician: getVal('physician') || activePersonnelName,
                recordedBy: activePersonnelName,

                // Vitals
                vitalSigns: {
                    bp: getVal('bp') || null,
                    weightKg: parseFloat(getVal('weight')) || null,
                    heightFt: parseFloat(getVal('height')) || null,
                    tempC: parseFloat(getVal('temp')) || null,
                    pulseBpm: parseInt(getVal('pulse'), 10) || null,
                    respCpm: parseInt(getVal('resp'), 10) || null,
                    o2sat: parseInt(getVal('o2sat'), 10) || null
                },

                // Past Medical History
                pastMedicalHistory: pastHistory,
                allergies: pastHistory.allergy?.details || '',
                comorbidities: pastHistory.medicalProblems?.details || '',

                // Clinical Orders
                physicianOrders: physicianOrders,
                woundCare: getVal('woundCare'),
                vaccineBrand: getVal('vaccineBrand'),
                route: getVal('route'),
                rigType: selectedRigType,
                rigDose: enteredRigDose,
                remarks: getVal('remarks'),

                // PEP Vaccination Dates & Tracking Map
                pepScheduleDates: {
                    day0: getVal('dateInputDay0'),
                    day3: getVal('dateInputDay3'),
                    day7: getVal('dateInputDay7'),
                    day14: getVal('dateInputDay14'),
                    day28: getVal('dateInputDay28')
                },
                completedDoses: ["day0"],

                // Photo Guard
                woundPhotoData: (capturedBase64Photo && capturedBase64Photo.length < 800000)
                    ? capturedBase64Photo
                    : null
            };

            const saved = await saveItrPatientRecord({
                facilityId: resolvedFacilityId,
                personnelName: activePersonnelName,
                prefillDocId: currentPrefillDocId,
                formPayload
            });

            alert(`Record Saved Successfully!\nITR No: ${saved.itrDisplayNo}\nCase ID: ${saved.caseId}\nPatient: ${saved.fullName}`);
            window.location.href = "abtc-reg.html";

        } catch (error) {
            console.error("Firestore persistence error:", error);
            alert("Database Error: " + error.message);
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = submitBtnHtml;
            }
        }

        return false;
    }

    if (itrForm) {
        itrForm.addEventListener('submit', handleTreatmentRecordSave);
    }
});