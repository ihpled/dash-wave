// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for lib/waveMath.js — run with: gjs -m tests/testWaveMath.js

import System from 'system';

import {
    CURVE_TYPES,
    WAVE_PRESETS,
    computeBounceOffset,
    computeWaveLayout,
    evaluateCurve,
    smoothStep,
} from '../lib/waveMath.js';

let passed = 0;
let failed = 0;

function assert(condition, message) {
    if (condition) {
        passed++;
    } else {
        failed++;
        console.error(`FAIL: ${message}`);
    }
}

function assertClose(actual, expected, eps, message) {
    const diff = Math.abs(actual - expected);
    if (diff <= eps) {
        passed++;
    } else {
        failed++;
        console.error(`FAIL: ${message} (expected ${expected} ± ${eps}, got ${actual})`);
    }
}

// 1. Curve boundary & monotonicity tests
for (const curve of Object.values(CURVE_TYPES)) {
    assertClose(evaluateCurve(0, curve), 1.0, 1e-6, `${curve}: f(0) === 1`);
    assertClose(evaluateCurve(1, curve), 0.0, 1e-6, `${curve}: f(1) === 0`);
    assertClose(evaluateCurve(1.5, curve), 0.0, 1e-6, `${curve}: f(1.5) === 0`);
    assertClose(evaluateCurve(-0.3, curve), evaluateCurve(0.3, curve), 1e-6, `${curve}: symmetric`);

    let prev = 1.0;
    for (let u = 0.1; u <= 1.0; u += 0.1) {
        const val = evaluateCurve(u, curve);
        assert(val <= prev + 1e-9 && val >= 0, `${curve}: monotonically decreasing at u=${u.toFixed(1)}`);
        prev = val;
    }
}

// 2. Zero intensity returns exact identity
{
    const items = [0, 1, 2, 3, 4].map(i => ({center: 30 + i * 64, size: 60, scalable: true}));
    const res = computeWaveLayout(items, {
        pointerPos: items[2].center,
        intensity: 0,
        maxScale: 1.8,
        waveRadius: 2.5,
        referenceIconSize: 64,
    });
    assertClose(res.totalExpansion, 0, 1e-9, 'zero intensity -> zero expansion');
    for (let i = 0; i < items.length; i++) {
        assertClose(res.transforms[i].scale, 1, 1e-9, `zero intensity item ${i} scale === 1`);
        assertClose(res.transforms[i].axisTranslation, 0, 1e-9, `zero intensity item ${i} tx === 0`);
        assertClose(res.transforms[i].lift, 0, 1e-9, `zero intensity item ${i} lift === 0`);
    }
}

// 3. Exact neighbor gap preservation (zero overlap!)
{
    const gap = 6;
    const size = 56;
    const stride = size + gap;
    const items = Array.from({length: 9}, (_, i) => ({
        center: 100 + i * stride,
        size,
        scalable: true,
    }));

    const res = computeWaveLayout(items, {
        pointerPos: items[4].center + 11, // asymmetric pointer!
        intensity: 1,
        maxScale: 1.75,
        waveRadius: 2.5,
        referenceIconSize: stride,
        curveType: CURVE_TYPES.COSINE,
        spacingFactor: 1.0,
        liftAmount: 6,
    });

    for (let i = 0; i < items.length - 1; i++) {
        const rightEdgeI = items[i].center + res.transforms[i].axisTranslation +
            (items[i].size * res.transforms[i].scale) / 2;
        const leftEdgeNext = items[i + 1].center + res.transforms[i + 1].axisTranslation -
            (items[i + 1].size * res.transforms[i + 1].scale) / 2;
        assertClose(leftEdgeNext - rightEdgeI, gap, 1e-6,
            `gap preserved between item ${i} and ${i + 1}`);
    }

    // Center symmetry check when pointer is dead center
    const sym = computeWaveLayout(items, {
        pointerPos: items[4].center,
        intensity: 1,
        maxScale: 1.7,
        waveRadius: 2.5,
        referenceIconSize: stride,
    });
    assertClose(sym.transforms[4].scale, 1.7, 1e-6, 'center item reaches exact maxScale');
    assertClose(sym.transforms[4].axisTranslation, 0, 1e-6, 'center item stays centered');
    assertClose(sym.transforms[3].scale, sym.transforms[5].scale, 1e-6, 'neighbors symmetric scale');
    assertClose(sym.transforms[3].axisTranslation, -sym.transforms[5].axisTranslation, 1e-6,
        'neighbors symmetric push');
    assertClose(sym.backgroundShift, 0, 1e-6, 'unconstrained background shift is 0');
}

// 4. Non-scalable separator stays scale=1 while still translating cleanly between neighbors
{
    const items = [
        {center: 30, size: 56, scalable: true},
        {center: 90, size: 56, scalable: true},
        {center: 122, size: 4, scalable: false}, // separator
        {center: 154, size: 56, scalable: true},
    ];
    const res = computeWaveLayout(items, {
        pointerPos: 90,
        intensity: 1,
        maxScale: 1.6,
        waveRadius: 2.5,
        referenceIconSize: 60,
    });
    assertClose(res.transforms[2].scale, 1.0, 1e-9, 'separator never scales');
    assertClose(res.transforms[2].lift, 0.0, 1e-9, 'separator never lifts');

    // Check separator stays strictly between item 1 and item 3
    const right1 = items[1].center + res.transforms[1].axisTranslation + (items[1].size * res.transforms[1].scale) / 2;
    const sepLeft = items[2].center + res.transforms[2].axisTranslation - items[2].size / 2;
    const sepRight = items[2].center + res.transforms[2].axisTranslation + items[2].size / 2;
    const left3 = items[3].center + res.transforms[3].axisTranslation - (items[3].size * res.transforms[3].scale) / 2;
    assertClose(sepLeft - right1, 2, 1e-6, 'gap before separator preserved');
    assertClose(left3 - sepRight, 2, 1e-6, 'gap after separator preserved');
}

// 5. Monitor edge clamping prevents off-screen overflow
{
    const items = Array.from({length: 7}, (_, i) => ({
        center: 30 + i * 60,
        size: 56,
        scalable: true,
    }));
    const res = computeWaveLayout(items, {
        pointerPos: items[1].center,
        intensity: 1,
        maxScale: 1.8,
        waveRadius: 2.5,
        referenceIconSize: 60,
        maxExpansionLeft: 10,
        maxExpansionRight: 200,
    });
    assert(res.leftExpansion <= 10 + 1e-6, 'left expansion clamped to monitor left margin');
    assert(res.backgroundShift > 0, 'background shifts right when left side is constrained');

    const tight = computeWaveLayout(items, {
        pointerPos: items[3].center,
        intensity: 1,
        maxScale: 1.8,
        waveRadius: 2.5,
        referenceIconSize: 60,
        maxExpansionLeft: 15,
        maxExpansionRight: 15,
    });
    assertClose(tight.totalExpansion, 30, 1e-6, 'total expansion clamped to sum of margins');
}

// 6. Frame-rate-independent smoothing check (two 8.33ms frames ≈ one 16.67ms frame)
{
    const oneStep60Hz = smoothStep(0, 1, 0.22, 16.6667);
    const halfStep120Hz = smoothStep(0, 1, 0.22, 8.33335);
    const twoSteps120Hz = smoothStep(halfStep120Hz, 1, 0.22, 8.33335);
    assertClose(oneStep60Hz, twoSteps120Hz, 1e-4, '60Hz and 120Hz smoothing converge identically');
}

// 7. Click bounce check
{
    assertClose(computeBounceOffset(0, 620, 18), 0, 1e-9, 'bounce starts at 0');
    assertClose(computeBounceOffset(620, 620, 18), 0, 1e-9, 'bounce ends at 0');
    assert(computeBounceOffset(280, 620, 18) > 16, 'bounce peaks smoothly near apex');
    assertClose(computeBounceOffset(0), 0, 1e-9, 'default bounce starts at 0');
    assertClose(computeBounceOffset(620), 0, 1e-9, 'default bounce ends at 620ms');
}

// 8. Presets sanity
assert(Object.keys(WAVE_PRESETS).length === 3, 'three curated presets defined');

console.log(`WaveMath tests: ${passed} passed, ${failed} failed`);
if (failed > 0)
    System.exit(1);
