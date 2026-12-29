// SPDX-License-Identifier: GPL-3.0-or-later
// Pure mathematical engine for Dash Wave magnification, neighbor push,
// monitor-bound clamping, frame-rate-independent smoothing, and click bounce.
// Kept GI-free so it can be shared by extension.js, prefs.js live preview, and unit tests.

export const CURVE_TYPES = Object.freeze({
    COSINE: 'cosine',
    GAUSSIAN: 'gaussian',
    QUADRATIC: 'quadratic',
});

export const WAVE_PRESETS = Object.freeze({
    subtle: Object.freeze({
        maxScale: 1.35,
        waveRadius: 2.0,
        curveType: CURVE_TYPES.COSINE,
        spacingFactor: 0.90,
        liftAmount: 2,
        animationSpeed: 0.22,
    }),
    macos: Object.freeze({
        maxScale: 1.65,
        waveRadius: 2.5,
        curveType: CURVE_TYPES.COSINE,
        spacingFactor: 1.0,
        liftAmount: 4,
        animationSpeed: 0.22,
    }),
    dramatic: Object.freeze({
        maxScale: 2.05,
        waveRadius: 3.2,
        curveType: CURVE_TYPES.GAUSSIAN,
        spacingFactor: 1.08,
        liftAmount: 8,
        animationSpeed: 0.20,
    }),
});

const GAUSSIAN_K = 4.5;
const GAUSSIAN_TAIL = Math.exp(-GAUSSIAN_K);
const GAUSSIAN_NORM = 1 - GAUSSIAN_TAIL;

/**
 * Clamp a numeric value to [min, max].
 *
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clamp(value, min, max) {
    if (value < min)
        return min;
    if (value > max)
        return max;
    return value;
}

/**
 * Evaluate a smooth magnification falloff curve in [0, 1] for normalized distance u >= 0.
 * Returns 1 at u = 0 and exactly 0 for u >= 1.
 *
 * @param {number} normalizedDistance
 * @param {string} curveType
 * @returns {number}
 */
export function evaluateCurve(normalizedDistance, curveType = CURVE_TYPES.COSINE) {
    const u = Math.abs(normalizedDistance);
    if (!Number.isFinite(u) || u >= 1)
        return 0;
    if (u <= 0)
        return 1;

    switch (curveType) {
    case CURVE_TYPES.GAUSSIAN:
        return Math.max(0, (Math.exp(-GAUSSIAN_K * u * u) - GAUSSIAN_TAIL) / GAUSSIAN_NORM);
    case CURVE_TYPES.QUADRATIC: {
        const t = 1 - u * u;
        return t * t;
    }
    case CURVE_TYPES.COSINE:
    default:
        return 0.5 * (1 + Math.cos(Math.PI * u));
    }
}

/**
 * Frame-rate-independent exponential smoothing step.
 * `responsiveness` is defined for a reference 60 Hz frame (16.6667 ms).
 *
 * @param {number} current
 * @param {number} target
 * @param {number} responsiveness - in (0, 1)
 * @param {number} dtMs - elapsed milliseconds since previous frame
 * @returns {number}
 */
export function smoothStep(current, target, responsiveness, dtMs) {
    if (dtMs <= 0)
        return current;

    const r = clamp(responsiveness, 0.01, 0.99);
    const clampedDt = clamp(dtMs, 0.5, 100);
    const alpha = 1 - Math.pow(1 - r, clampedDt / 16.6667);
    return current + (target - current) * alpha;
}

/**
 * Compute a smooth macOS-style click bounce offset (>= 0 in pixels).
 *
 * @param {number} elapsedMs
 * @param {number} [durationMs=620]
 * @param {number} [peakPx=18]
 * @returns {number}
 */
export function computeBounceOffset(elapsedMs, durationMs = 620, peakPx = 18) {
    if (elapsedMs <= 0 || elapsedMs >= durationMs || durationMs <= 0 || peakPx <= 0)
        return 0;

    const u = elapsedMs / durationMs;
    // Gentle launch with soft hang near the apex and cushioned landing.
    return Math.sin(Math.PI * Math.pow(u, 0.85)) * peakPx;
}

/**
 * Compute scale, lateral displacement, lift, and dock background expansion for a sorted list of items.
 *
 * @param {Array<{center: number, size: number, scalable?: boolean}>} items
 *   Must be sorted by ascending `center` along the dock axis.
 * @param {object} options
 * @param {number} options.pointerPos - Pointer coordinate along the dock axis.
 * @param {number} options.intensity - Global wave envelope in [0, 1].
 * @param {number} options.maxScale - Peak scale factor (>= 1).
 * @param {number} options.waveRadius - Wave radius in icon widths (> 0).
 * @param {number} options.referenceIconSize - Base icon stride in pixels (> 0).
 * @param {string} [options.curveType='cosine']
 * @param {number} [options.spacingFactor=1.0]
 * @param {number} [options.liftAmount=4]
 * @param {number} [options.maxExpansionLeft=Infinity]
 * @param {number} [options.maxExpansionRight=Infinity]
 * @returns {{
 *   transforms: Array<{scale: number, axisTranslation: number, lift: number, weight: number}>,
 *   totalExpansion: number,
 *   leftExpansion: number,
 *   rightExpansion: number,
 *   backgroundShift: number,
 * }}
 */
export function computeWaveLayout(items, options) {
    const count = items.length;
    if (count === 0) {
        return {
            transforms: [],
            totalExpansion: 0,
            leftExpansion: 0,
            rightExpansion: 0,
            backgroundShift: 0,
        };
    }

    const {
        pointerPos = 0,
        intensity = 0,
        maxScale = 1.65,
        waveRadius = 2.5,
        referenceIconSize = 56,
        curveType = CURVE_TYPES.COSINE,
        spacingFactor = 1.0,
        liftAmount = 4,
        maxExpansionLeft = Infinity,
        maxExpansionRight = Infinity,
    } = options;

    const clampedIntensity = clamp(intensity, 0, 1);
    const extraScale = Math.max(0, maxScale - 1) * clampedIntensity;

    if (clampedIntensity <= 1e-5 || extraScale <= 1e-5) {
        return {
            transforms: items.map(() => ({
                scale: 1,
                axisTranslation: 0,
                lift: 0,
                weight: 0,
            })),
            totalExpansion: 0,
            leftExpansion: 0,
            rightExpansion: 0,
            backgroundShift: 0,
        };
    }

    const radiusPx = Math.max(1, waveRadius * Math.max(1, referenceIconSize));
    const safeSpacing = Math.max(0, spacingFactor);
    const safeLift = Math.max(0, liftAmount);

    const weights = new Array(count);
    const scales = new Array(count);
    const deltas = new Array(count);

    let rawTotalExpansion = 0;

    for (let i = 0; i < count; i++) {
        const item = items[i];
        const scalable = item.scalable !== false;
        const w = scalable
            ? evaluateCurve((item.center - pointerPos) / radiusPx, curveType)
            : 0;
        const s = 1 + extraScale * w;
        const delta = item.size * (s - 1) * safeSpacing;

        weights[i] = w;
        scales[i] = s;
        deltas[i] = delta;
        rawTotalExpansion += delta;
    }

    // Clamp total expansion to available monitor room so icons never spill off-screen.
    const availLeft = Math.max(0, maxExpansionLeft);
    const availRight = Math.max(0, maxExpansionRight);
    const availTotal = availLeft + availRight;

    let expansionRatio = 1;
    if (rawTotalExpansion > 0 && Number.isFinite(availTotal) && rawTotalExpansion > availTotal)
        expansionRatio = availTotal / rawTotalExpansion;

    const totalExpansion = rawTotalExpansion * expansionRatio;

    // Distribute expansion symmetrically unless constrained on one side.
    let leftExpansion = totalExpansion * 0.5;
    let rightExpansion = totalExpansion * 0.5;

    if (leftExpansion > availLeft) {
        leftExpansion = availLeft;
        rightExpansion = totalExpansion - leftExpansion;
    } else if (rightExpansion > availRight) {
        rightExpansion = availRight;
        leftExpansion = totalExpansion - rightExpansion;
    }

    const transforms = new Array(count);
    let cumulative = 0;

    for (let i = 0; i < count; i++) {
        const scaledDelta = deltas[i] * expansionRatio;
        const axisTranslation = cumulative + scaledDelta * 0.5 - leftExpansion;
        cumulative += scaledDelta;

        transforms[i] = {
            scale: scales[i],
            axisTranslation,
            lift: safeLift * clampedIntensity * weights[i],
            weight: weights[i],
        };
    }

    const backgroundShift = (rightExpansion - leftExpansion) * 0.5;

    return {
        transforms,
        totalExpansion,
        leftExpansion,
        rightExpansion,
        backgroundShift,
    };
}
