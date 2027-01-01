#version 150
// Added uniforms: diskPhase, dustPhase, codexEnergySmooth,
// codexTrailSmooth, codexParticlesSmooth.  The Swift renderer uploads these
// continuously so visual state survives reconnects and renderer restarts.
uniform sampler2D desktop;
uniform sampler2DRect desktopSurface;
uniform int useDesktopSurface;
uniform int stackedMode;
uniform sampler2D stackedScene;
uniform vec4 bodySceneRect;
uniform vec2 viewportOrigin;
uniform float encounterStrength;
uniform float collisionStrength;
uniform vec2 iResolution;
uniform vec4 captureRect;
uniform float iTime, LENS_DEPTH, temperature, inclination, rollAngle, brightness;
uniform int style, hasCapture, useCustomColor;
uniform float spin, charge, massScale;
uniform vec3 customRGB;
uniform int codexState;
uniform float codexEnergy, codexTrail, codexParticles, codexPulse;
uniform float diskPhase, dustPhase;
uniform float codexEnergySmooth, codexTrailSmooth, codexParticlesSmooth;
uniform sampler2DArray kerrLutBg;
uniform sampler2DArray kerrLutC0;
uniform sampler2DArray kerrLutC1;
uniform int kerrLutEnabled;
uniform int kerrLutRes;
uniform ivec3 kerrLutDims;
uniform ivec3 kerrSlice0;
uniform ivec3 kerrSlice1;
uniform vec3 kerrSliceW;
uniform float kerrIscoRs;
#ifdef GEOMETRY_PASS
out vec4 geometryBackground;
out vec4 geometryCrossing0;
out vec4 geometryCrossing1;
int crossingCount = 0;
#else
uniform sampler2D geometryMap, crossingMap0, crossingMap1;
uniform int useGeometryCache;
flat in vec4 dustCenters[9];
out vec4 outputColor;
#endif
vec4 desktopSample(vec2 uv) {
 if(stackedMode == 1) {
     vec2 source = bodySceneRect.xy + uv * bodySceneRect.zw;
     return texture(stackedScene, vec2(source.x, 1.0 - source.y));
 }
 if(hasCapture == 0) return vec4(0.0);
 vec2 sampleUV = stackedMode == 2 ? bodySceneRect.xy + uv * bodySceneRect.zw : uv;
 vec2 sourceUV = captureRect.xy + sampleUV * captureRect.zw;
 if(useDesktopSurface == 1) return texture(desktopSurface, sourceUV * vec2(textureSize(desktopSurface)));
 return texture(desktop, sourceUV);
}
#define N_STEPS 64
struct DiskLook { float temp, incl, roll, inner, outer, opac, dopp, beam, gain, contr, wind, speed, expo, star; };
#define B_CRIT 2.5980762

// ------------------------------------------------------------------- noise --
float hash21(vec2 p) {
    p = fract(p * vec2(234.34, 435.345));
    p += dot(p, p + 34.23);
    return fract(p.x * p.y);
}

// value noise whose y lattice wraps every perY cells — used for the disk's
// angular dimension so the streaks tile seamlessly across the atan branch cut
// (perY must be an integer; y must advance by exactly perY per full turn)
float vnoiseWrapY(vec2 p, float perY) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float y0 = mod(i.y, perY), y1 = mod(i.y + 1.0, perY);
    return mix(mix(hash21(vec2(i.x, y0)),       hash21(vec2(i.x + 1.0, y0)), f.x),
               mix(hash21(vec2(i.x, y1)),       hash21(vec2(i.x + 1.0, y1)), f.x),
               f.y);
}

// mirrored repeat keeps lensed samples on-screen without edge smearing
vec2 mirrorUV(vec2 u) { return 1.0 - abs(1.0 - mod(u, 2.0)); }

vec2 rot(vec2 v, float a) {
    float c = cos(a), s = sin(a);
    return vec2(c * v.x - s * v.y, s * v.x + c * v.y);
}

// A visible screen-space lens term layered on top of the geodesic mapping.
// The ray tracer supplies the physical shadow and disk geometry; this term
// keeps ordinary desktop text visibly bent at the edge of a small pet window,
// where a fully physical far-field deflection would otherwise be sub-pixel.
vec2 visibleLensOffset(vec2 p, float rh, float depth, float scale) {
    float r = length(p);
    if (r <= rh * 0.90) return vec2(0.0);
    vec2 dir = p / max(r, 1e-4);
    float bend = clamp(depth / 13.0, 0.45, 2.8) * scale;
    float envelope = 1.0 - smoothstep(0.78 * rh, 7.0 * rh, r);
    float falloff = pow(clamp(rh / max(r, 0.78 * rh), 0.0, 1.0), 1.18);
    float radial = 0.52 * rh * bend * falloff * envelope;
    float tangential = spin * 0.10 * rh * falloff * envelope;
    return dir * radial + vec2(-dir.y, dir.x) * tangential;
}

// unit Lissajous wander: 2+2 incommensurate sines per axis, so the orbit
// never visibly repeats; scale the argument for speed, the result for reach
vec2 lissa(float t) {
    return vec2(0.75 * sin(t * 0.37) + 0.25 * sin(t * 0.83 + 1.0),
                0.70 * sin(t * 0.54 + 2.1) + 0.30 * sin(t * 1.07));
}

// blackbody color from temperature in Kelvin (Tanner Helland fit, normalized)
vec3 blackbody(float T) {
    float t = clamp(T, 1500.0, 40000.0) / 100.0;
    float r = t <= 66.0 ? 1.0
                        : clamp(1.292936 * pow(t - 60.0, -0.1332047), 0.0, 1.0);
    float g = t <= 66.0 ? clamp(0.3900816 * log(t) - 0.6318414, 0.0, 1.0)
                        : clamp(1.1298909 * pow(t - 60.0, -0.0755148), 0.0, 1.0);
    float b = t >= 66.0 ? 1.0
                        : (t <= 19.0 ? 0.0
                                     : clamp(0.5432068 * log(t - 10.0) - 1.1962540, 0.0, 1.0));
    return vec3(r, g, b);
}

// sparse procedural starfield indexed by ray direction — because it is
// sampled with the *bent* ray, stars smear into arcs around the hole for free
vec3 stars(vec3 d) {
    vec2 sph = vec2(atan(d.x, -d.z), asin(clamp(d.y, -1.0, 1.0)));
    vec2 g   = sph * 40.0;
    vec2 id  = floor(g);
    float h  = hash21(id);
    if (h < 0.92) return vec3(0.0);
    vec2 f   = fract(g) - 0.5;
    vec2 off = (vec2(hash21(id + 17.3), hash21(id + 31.7)) - 0.5) * 0.7;
    float spark = 1.0 - smoothstep(0.0, 0.10, length(f - off));
    float tw    = 0.7 + 0.3 * sin(iTime * (0.5 + 2.0 * hash21(id + 5.1)) + 40.0 * h);
    vec3 tint   = mix(vec3(1.0, 0.82, 0.60), vec3(0.75, 0.85, 1.0), hash21(id + 2.9));
    return tint * spark * tw * ((h - 0.92) / 0.08);
}

// Project a point from disk-plane coordinates into the screen.  Inclination
// makes the disk an ellipse, roll sets its major-axis orientation, and spin
// gives the state particles a signed orbital direction without touching the
// geodesic integrator below.
vec2 projectDiskPoint(vec2 diskPoint, float diskCos, float diskRoll) {
    return rot(vec2(diskPoint.x, diskPoint.y * diskCos), diskRoll);
}

#ifndef GEOMETRY_PASS
vec2 particleCenter(int index) {
    vec4 pair=dustCenters[index/2];
    return index%2==0 ? pair.xy : pair.zw;
}

// A restrained particle field that only appears near the projected disk. It
// is state-driven, but its phase is supplied by the renderer so a reconnect
// cannot make particles jump backwards or replay old motion.
vec3 codexDust(vec2 p, float rh, float phase) {
    // Even the widest infall spark is below an 8-bit contribution here.
    if (dot(p, p) > 36.0 * rh * rh) return vec3(0.0);
    float energy = clamp(codexEnergySmooth > 0.001 ? codexEnergySmooth : codexEnergy, 0.0, 1.0);
    float particles = clamp(codexParticlesSmooth > 0.001 ? codexParticlesSmooth : codexParticles, 0.0, 1.0);
    float visibility = smoothstep(0.05, 0.95, particles);
    float diskInclination = style == 2 ? 0.45 : inclination;
    float diskCos = clamp(abs(cos(diskInclination)), 0.16, 1.0);
    // Keep the overlay in the same plane as the traced disk. Spin changes
    // direction below; it must not make the particle plane wobble separately.
    float shadowClear = smoothstep(1.10 * rh, 1.48 * rh, length(p));
    float outc = 0.0;

    for (int i = 0; i < 14; i++) {
        float fi = float(i);
        vec2 c = particleCenter(i);
        vec2 delta = p - c;
        float size = rh * (0.025 + 0.025 * fract(sin(fi * 8.1) * 912.4));
        float minorSize = size * mix(0.34, 1.0, diskCos);
        float spark = exp(-(delta.x * delta.x / max(size * size, 1e-4) +
                            delta.y * delta.y / max(minorSize * minorSize, 1e-4)));
        outc += spark * (0.24 + 0.95 * particles) * smoothstep(0.0, 1.0, visibility);
    }

    // Command mode gets inward-falling fragments. Long-task state (3) keeps
    // that same ingress structure while error mode adds a jittering phase.
    if (codexState == 2 || codexState == 3 || codexState == 5) {
        for (int j = 0; j < 4; j++) {
            vec2 c = particleCenter(j+14);
            vec2 delta = p - c;
            float minorSize = rh * 0.11 * mix(0.42, 1.0, diskCos);
            float spark = exp(-(delta.x * delta.x / max(rh * rh * 0.012, 1e-4) +
                                delta.y * delta.y / max(minorSize * minorSize, 1e-4)));
            outc += spark * (0.35 + 0.65 * particles);
        }
    }

    vec3 dustColor = codexState == 3 ? vec3(0.66, 0.55, 1.0) :
                     (codexState == 4 ? vec3(0.62, 1.0, 0.72) :
                     (codexState == 5 ? vec3(1.0, 0.30, 0.16) : vec3(1.0, 0.64, 0.32)));
    return dustColor * outc * visibility * (0.34 + 0.72 * energy) * shadowClear;
}
#endif

void shadeCrossing(vec3 crossing, DiskLook L, float rin, float rout, float dil,
                   inout vec3 emitc, inout float trans) {
    if (crossing.x <= 0.0 || trans <= 0.02) return;
    float rc = crossing.x, turns = crossing.y, g = crossing.z;
    float band = smoothstep(rin, rin * 1.25, rc)
               * (1.0 - smoothstep(rout * 0.70, rout, rc));
    float kep = pow(rin / rc, 1.5);
    float gloc = sqrt(max(1.0 - 1.5 / rc, 0.02));
    float swirl = rc * L.wind * 0.12 - diskPhase * kep * gloc * dil;
    float streaks = vnoiseWrapY(vec2(rc * 2.8, turns * 19.0 + swirl * 3.0), 19.0) * 0.65 +
                    vnoiseWrapY(vec2(rc * 1.0, turns * 9.0 + swirl * 1.5 + 7.0), 9.0) * 0.35;
    streaks = 0.35 + L.contr * streaks * streaks;
    float xpr = max(1.0 - sqrt(rin / rc), 0.0);
    float tprof = pow(rin / rc, 0.75) * pow(xpr, 0.25) / 0.488;
    vec3 cbb = blackbody(L.temp * tprof * g);
    float boost = pow(g, L.beam);
    float density = band * streaks;
    emitc += trans * cbb * (L.gain * 2.2 * density * tprof * tprof * boost);
    trans *= 1.0 - clamp(L.opac * density, 0.0, 1.0);
}

// ------------------------------------------------ Kerr-Newman 4D LUT sampling --
const float KERR_RMAX_RS = 11.0;

vec2 kerrWarpInv(vec2 xRs) {
    vec2 y = clamp(xRs / KERR_RMAX_RS, vec2(-1.0), vec2(1.0));
    vec2 t = sign(y) * pow(abs(y), vec2(1.0 / 3.0));
    for (int i = 0; i < 6; i++) {
        vec2 f = 0.32 * t + 0.68 * t * t * t - y;
        vec2 df = vec2(0.32) + 2.04 * t * t;
        t -= f / df;
    }
    return clamp(t, vec2(-1.0), vec2(1.0));
}

void sampleKerrLayer(
    int layer, ivec2 p0, ivec2 p1, vec2 f,
    out vec4 bgOut, out float towardOut, out float sdfOut,
    out vec4 c0Out, out float hit0W,
    out vec4 c1Out, out float hit1W
) {
    float w00 = (1.0 - f.x) * (1.0 - f.y);
    float w10 = f.x * (1.0 - f.y);
    float w01 = (1.0 - f.x) * f.y;
    float w11 = f.x * f.y;

    vec4 b00 = texelFetch(kerrLutBg, ivec3(p0.x, p0.y, layer), 0);
    vec4 b10 = texelFetch(kerrLutBg, ivec3(p1.x, p0.y, layer), 0);
    vec4 b01 = texelFetch(kerrLutBg, ivec3(p0.x, p1.y, layer), 0);
    vec4 b11 = texelFetch(kerrLutBg, ivec3(p1.x, p1.y, layer), 0);

    vec4 k00 = texelFetch(kerrLutC0, ivec3(p0.x, p0.y, layer), 0);
    vec4 k10 = texelFetch(kerrLutC0, ivec3(p1.x, p0.y, layer), 0);
    vec4 k01 = texelFetch(kerrLutC0, ivec3(p0.x, p1.y, layer), 0);
    vec4 k11 = texelFetch(kerrLutC0, ivec3(p1.x, p1.y, layer), 0);

    vec4 m00 = texelFetch(kerrLutC1, ivec3(p0.x, p0.y, layer), 0);
    vec4 m10 = texelFetch(kerrLutC1, ivec3(p1.x, p0.y, layer), 0);
    vec4 m01 = texelFetch(kerrLutC1, ivec3(p0.x, p1.y, layer), 0);
    vec4 m11 = texelFetch(kerrLutC1, ivec3(p1.x, p1.y, layer), 0);

    sdfOut = w00 * k00.w + w10 * k10.w + w01 * k01.w + w11 * k11.w;

    // Average background exit ray strictly over escaped corners to avoid shadow bleed.
    float e00 = k00.w >= 0.0 ? w00 : 0.0;
    float e10 = k10.w >= 0.0 ? w10 : 0.0;
    float e01 = k01.w >= 0.0 ? w01 : 0.0;
    float e11 = k11.w >= 0.0 ? w11 : 0.0;
    float eSum = e00 + e10 + e01 + e11;
    if (eSum > 1e-5) {
        bgOut = (b00 * e00 + b10 * e10 + b01 * e01 + b11 * e11) / eSum;
        towardOut = (m00.w * e00 + m10.w * e10 + m01.w * e01 + m11.w * e11) / eSum;
    } else {
        bgOut = vec4(0.0);
        towardOut = 0.0;
    }

    // Valid-corner bilinear blend for primary disk crossing with circular mean on azimuth.
    // Corners that miss outside the shadow (rc == 0 && sdf >= 0) represent outer-disk misses
    // (rc >= 10.5 > rout), so blending rc toward 10.5 keeps the outer wing silhouette silky smooth.
    float h00 = k00.x > 0.0 ? w00 : 0.0;
    float h10 = k10.x > 0.0 ? w10 : 0.0;
    float h01 = k01.x > 0.0 ? w01 : 0.0;
    float h11 = k11.x > 0.0 ? w11 : 0.0;
    hit0W = h00 + h10 + h01 + h11;
    if (hit0W > 1e-5) {
        float rcHit = (k00.x * h00 + k10.x * h10 + k01.x * h01 + k11.x * h11) / hit0W;
        float g  = (k00.z * h00 + k10.z * h10 + k01.z * h01 + k11.z * h11) / hit0W;
        float a00 = k00.y * 6.2831853, a10 = k10.y * 6.2831853;
        float a01 = k01.y * 6.2831853, a11 = k11.y * 6.2831853;
        float cs = (cos(a00) * h00 + cos(a10) * h10 + cos(a01) * h01 + cos(a11) * h11) / hit0W;
        float sn = (sin(a00) * h00 + sin(a10) * h10 + sin(a01) * h01 + sin(a11) * h11) / hit0W;
        float outMiss = (k00.x <= 0.0 && k00.w >= 0.0 ? w00 : 0.0)
                      + (k10.x <= 0.0 && k10.w >= 0.0 ? w10 : 0.0)
                      + (k01.x <= 0.0 && k01.w >= 0.0 ? w01 : 0.0)
                      + (k11.x <= 0.0 && k11.w >= 0.0 ? w11 : 0.0);
        float rc = (rcHit * hit0W + 10.5 * outMiss) / max(hit0W + outMiss, 1e-5);
        c0Out = vec4(rc, cs, sn, g);
    } else {
        c0Out = vec4(0.0);
    }

    // Valid-corner bilinear blend for secondary photon-ring crossing.
    float s00 = m00.x > 0.0 ? w00 : 0.0;
    float s10 = m10.x > 0.0 ? w10 : 0.0;
    float s01 = m01.x > 0.0 ? w01 : 0.0;
    float s11 = m11.x > 0.0 ? w11 : 0.0;
    hit1W = s00 + s10 + s01 + s11;
    if (hit1W > 1e-5) {
        float rcHit = (m00.x * s00 + m10.x * s10 + m01.x * s01 + m11.x * s11) / hit1W;
        float g  = (m00.z * s00 + m10.z * s10 + m01.z * s01 + m11.z * s11) / hit1W;
        float a00 = m00.y * 6.2831853, a10 = m10.y * 6.2831853;
        float a01 = m01.y * 6.2831853, a11 = m11.y * 6.2831853;
        float cs = (cos(a00) * s00 + cos(a10) * s10 + cos(a01) * s01 + cos(a11) * s11) / hit1W;
        float sn = (sin(a00) * s00 + sin(a10) * s10 + sin(a01) * s01 + sin(a11) * s11) / hit1W;
        float outMiss = (m00.x <= 0.0 && k00.w >= 0.0 ? w00 : 0.0)
                      + (m10.x <= 0.0 && k10.w >= 0.0 ? w10 : 0.0)
                      + (m01.x <= 0.0 && k01.w >= 0.0 ? w01 : 0.0)
                      + (m11.x <= 0.0 && k11.w >= 0.0 ? w11 : 0.0);
        float rc = (rcHit * hit1W + 10.5 * outMiss) / max(hit1W + outMiss, 1e-5);
        c1Out = vec4(rc, cs, sn, g);
    } else {
        c1Out = vec4(0.0);
    }
}

void evalKerrLUT(
    vec2 pr, float spinVal,
    out bool capturedOut, out vec4 bgOut, out float towardOut,
    out vec3 cross0Out, out vec3 cross1Out
) {
    float mirror = spinVal < 0.0 ? -1.0 : 1.0;
    vec2 qRs = vec2(pr.x * mirror, pr.y);
    vec2 t = kerrWarpInv(qRs);
    float fres = float(kerrLutRes);
    vec2 uv = clamp((t * 0.5 + 0.5) * fres - 0.5, vec2(0.0), vec2(fres - 1.0001));
    ivec2 p0 = ivec2(floor(uv));
    ivec2 p1 = min(p0 + ivec2(1), ivec2(kerrLutRes - 1));
    vec2 f = uv - vec2(p0);

    int iaArr[2] = int[2](kerrSlice0.x, kerrSlice1.x);
    int iqArr[2] = int[2](kerrSlice0.y, kerrSlice1.y);
    int iiArr[2] = int[2](kerrSlice0.z, kerrSlice1.z);
    float waArr[2] = float[2](1.0 - kerrSliceW.x, kerrSliceW.x);
    float wqArr[2] = float[2](1.0 - kerrSliceW.y, kerrSliceW.y);
    float wiArr[2] = float[2](1.0 - kerrSliceW.z, kerrSliceW.z);

    vec4 bgAcc = vec4(0.0);
    float twAcc = 0.0;
    float escWAcc = 0.0;
    float sdfAcc = 0.0;
    vec4 c0Acc = vec4(0.0);
    float h0WAcc = 0.0;
    vec4 c1Acc = vec4(0.0);
    float h1WAcc = 0.0;

    for (int a = 0; a < 2; a++) {
        if (waArr[a] < 1e-4) continue;
        for (int q = 0; q < 2; q++) {
            if (wqArr[q] < 1e-4) continue;
            for (int ii = 0; ii < 2; ii++) {
                if (wiArr[ii] < 1e-4) continue;
                float w = waArr[a] * wqArr[q] * wiArr[ii];
                int layer = (iaArr[a] * kerrLutDims.y + iqArr[q]) * kerrLutDims.z + iiArr[ii];
                vec4 lBg, lC0, lC1;
                float lTw, lSdf, lH0, lH1;
                sampleKerrLayer(layer, p0, p1, f, lBg, lTw, lSdf, lC0, lH0, lC1, lH1);
                sdfAcc += w * lSdf;
                if (lSdf >= -0.5) {
                    bgAcc += w * lBg;
                    twAcc += w * lTw;
                    escWAcc += w;
                }
                if (lH0 > 1e-4) {
                    c0Acc += (w * lH0) * lC0;
                    h0WAcc += w * lH0;
                }
                if (lH1 > 1e-4) {
                    c1Acc += (w * lH1) * lC1;
                    h1WAcc += w * lH1;
                }
            }
        }
    }

    capturedOut = sdfAcc < 0.0;
    if (!capturedOut && escWAcc > 1e-5) {
        bgOut = bgAcc / escWAcc;
        towardOut = clamp(twAcc / escWAcc, 0.0, 1.0);
    } else {
        bgOut = vec4(0.0);
        towardOut = 0.0;
    }
    bgOut.x *= mirror;
    bgOut.z *= mirror;

    cross0Out = vec3(0.0);
    if (h0WAcc > 0.35) {
        vec4 c0 = c0Acc / h0WAcc;
        float turns = fract(atan(c0.z, c0.y) / 6.2831853);
        if (mirror < 0.0) turns = fract(1.0 - turns);
        cross0Out = vec3(c0.x, turns, mix(1.0, c0.w, 0.85));
    }

    cross1Out = vec3(0.0);
    if (h1WAcc > 0.35) {
        vec4 c1 = c1Acc / h1WAcc;
        float turns = fract(atan(c1.z, c1.y) / 6.2831853);
        if (mirror < 0.0) turns = fract(1.0 - turns);
        cross1Out = vec3(c1.x, turns, mix(1.0, c1.w, 0.85));
    }
}

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
 vec2 uv = fragCoord / iResolution;
 float aspect = iResolution.x / iResolution.y;
 float energy = clamp(codexEnergySmooth > 0.001 ? codexEnergySmooth : codexEnergy, 0.0, 1.0);
 float trail = clamp(codexTrailSmooth > 0.001 ? codexTrailSmooth : codexTrail, 0.0, 1.0);
 DiskLook L = DiskLook(temperature, inclination, rollAngle, 1.8, 8.0, 0.9, 0.6, 2.5, brightness, 1.6, 7.0, 5.0, 1.4, 0.0);
 L.gain *= 1.0 + energy * 0.52;
 L.gain *= 1.0 + encounterStrength * 0.22;
 L.opac *= 1.0 + energy * 0.16;
 L.speed *= 1.0 + energy * 0.34;
 if(style == 2) { L.incl = 0.45; L.inner = 2.2; L.outer = 6.0; }
 if(style == 3) { L.gain = 0.0; L.opac = 0.0; }
 L.dopp = clamp(L.dopp + abs(spin)*0.35, 0.0, 1.0);
 L.speed *= spin < 0.0 ? -1.0 : 1.0;
 float rin = kerrLutEnabled == 1
     ? (style == 2 ? max(kerrIscoRs * 0.92, 1.25) : max(kerrIscoRs * 0.85, 0.72))
     : max(L.inner - abs(spin)*0.18 + charge*charge*0.6, 1.6);
 float rout = max(L.outer, rin + 0.5);
 vec2 center = vec2(0.5);
 float rh = 0.085 * massScale * (kerrLutEnabled == 1 ? 1.0 : (1.0 - 0.16 * charge * charge));
 float dil = 0.6;
 float shield = 1.0;
    // aspect-corrected frame centered on the hole (y in units of screen height)
    vec2  p    = (uv - center) * vec2(aspect, 1.0);
    float plen = length(p);

    // screen <-> world mapping: the shadow's true angular size is B_CRIT r_s,
    // and we want it rh screen units wide, so 1 screen unit = W Schwarzschild
    // radii. pr is the pixel in world units, y-up, with the system roll applied.
    float W  = B_CRIT / max(rh, 1e-4);
    float frameDrag = 0.0;
    vec2 pr;
    if (kerrLutEnabled == 1) {
        pr = rot(vec2(p.x, -p.y), L.roll) * W;
    } else {
        // Fallback artistic warp when the Kerr-Newman LUT resource is unavailable.
        frameDrag = spin * 0.65 * exp(-dot(p,p)/(rh*rh*12.0));
        vec2 warpedP = rot(p, frameDrag);
        warpedP.x += spin * rh * 0.28 * exp(-dot(p,p)/(rh*rh*10.0));
        pr = rot(vec2(warpedP.x, -warpedP.y), L.roll) * W;
    }
    float b  = length(pr);              // the ray's impact parameter, in r_s

    // distance-window: real lensing falls off as 1/b and would shimmer text
    // across the whole screen as the hole drifts; fade it out a few disk
    // diameters away (deliberately unphysical, like the work-area shield)
    float window = exp(-pow(plen / (7.0 * rh), 2.0));

    float bmax = rout + 3.0;            // rays beyond this can't touch the disk
    float Z0   = max(14.0, rout + 5.0); // camera distance (shared with the tracer)

    // ================= far field: analytic weak deflection ==================
    // The geodesic region's rays start at the finite camera z = Z0 and get
    // projected back onto the sky plane, so they bend *less* than the
    // textbook alpha = 2 r_s/b from infinity — using that raw leaves a ~20%
    // displacement jump at the handoff radius, a visible circular seam.
    // This is the same finite-camera mapping, fitted against the integrator
    // (sub-1% at the boundary): disp = (2/b)(1.29u + 0.07)(L - 2.14u + 0.75)
    // in world units, with u = Z0/sqrt(Z0^2 + b^2).
    vec3 bg = vec3(0.0);
    vec3 emitc = vec3(0.0);
    float trans = 1.0;
    bool captured = false;
    if (b >= bmax) {
#ifndef GEOMETRY_PASS
        float u    = Z0 * inversesqrt(Z0 * Z0 + b * b);
        float defl = (2.0 / (W * W)) / max(plen, 1e-4)
                   * (1.29 * u + 0.07) * max(LENS_DEPTH - 2.14 * u + 0.75, 0.0)
                   * window * shield;
        vec2  dir  = p / max(plen, 1e-5);
        vec3  term;
        // mild chromatic aberration: blue bends a touch more than red; faded
        // in away from the handoff circle (the geodesic side has none)
        float ab = 0.035 * smoothstep(1.0, 2.0, b / bmax);
        for (int i = 0; i < 3; i++) {
            float k   = 1.0 + (float(i) - 1.0) * ab;
            vec2  sp  = p - dir * defl * k;
            sp += visibleLensOffset(p, rh, LENS_DEPTH, style == 3 ? 1.25 : 0.72) * window;
            vec2  suv = mirrorUV(center + sp / vec2(aspect, 1.0));
            term[i]   = desktopSample(suv)[i];
        }
        // same starfield as the geodesic region, lit through the weak-field
        // bend so stars don't pop at the boundary circle
        vec3 d = normalize(vec3(-(pr / b) * (2.0 / b), -1.0));
        bg = term + stars(d) * L.star * window * shield;
#endif
    } else {

#ifndef GEOMETRY_PASS
    ivec2 localPixel = ivec2(gl_FragCoord.xy - viewportOrigin);
    vec4 mapping = useGeometryCache == 1 ? texelFetch(geometryMap, localPixel, 0) : vec4(0.0, 0.0, 0.0, -1.0);
    if (mapping.w >= 0.0) {
        captured = mapping.w > 0.5;
        vec4 first = texelFetch(crossingMap0, localPixel, 0);
        vec4 second = texelFetch(crossingMap1, localPixel, 0);
        bg = desktopSample(mapping.xy + vec2(first.w, second.w)).rgb * mapping.z;
        shadeCrossing(first.xyz, L, rin, rout, dil, emitc, trans);
        shadeCrossing(second.xyz, L, rin, rout, dil, emitc, trans);
    } else {
#endif
    // ====================== near field: Kerr-Newman LUT or Schwarzschild geodesic ==================
    if (kerrLutEnabled == 1) {
        vec4 kBg;
        float kToward;
        vec3 kCross0, kCross1;
        evalKerrLUT(pr, spin, captured, kBg, kToward, kCross0, kCross1);
        if (kCross0.x > rin && kCross0.x < rout) {
#ifdef GEOMETRY_PASS
            geometryCrossing0 = vec4(kCross0, 0.0);
            crossingCount = 1;
#else
            shadeCrossing(kCross0, L, rin, rout, dil, emitc, trans);
#endif
        }
        if (kCross1.x > rin && kCross1.x < rout) {
#ifdef GEOMETRY_PASS
            if (crossingCount == 0) {
                geometryCrossing0 = vec4(kCross1, 0.0);
                crossingCount = 1;
            } else {
                geometryCrossing1 = vec4(kCross1, 0.0);
                crossingCount = 2;
            }
#else
            shadeCrossing(kCross1, L, rin, rout, dil, emitc, trans);
#endif
        }
#ifdef GEOMETRY_PASS
        geometryBackground.w = captured ? 1.0 : 0.0;
#endif
        if (!captured) {
            vec2 dxy = kBg.zw;
            float dz = -sqrt(max(1.0 - dot(dxy, dxy), 0.0025));
#ifndef GEOMETRY_PASS
            bg += stars(normalize(vec3(dxy, dz))) * L.star * window * shield;
#endif
            if (kToward > 0.001) {
                vec2 hp = pr + kBg.xy + dxy * (-LENS_DEPTH / dz);
                vec2 q = rot(hp, -L.roll) / W;
                vec2 sp = vec2(q.x, -q.y);
                sp += visibleLensOffset(p, rh, LENS_DEPTH, style == 3 ? 1.25 : 0.72) * window;
                vec2 suv = mirrorUV(center + (p + (sp - p) * window * shield) / vec2(aspect, 1.0));
#ifdef GEOMETRY_PASS
                vec2 coarse = floor(suv * 1024.0) / 1024.0;
                geometryBackground.xyz = vec3(coarse, kToward);
                geometryCrossing0.w = suv.x - coarse.x;
                geometryCrossing1.w = suv.y - coarse.y;
#else
                bg += desktopSample(suv).rgb * kToward;
#endif
            }
        }
    } else {
    // Fallback Schwarzschild ray tracer when LUT is unavailable.
    vec3  x  = vec3(pr, Z0);
    vec3  v  = vec3(0.0, 0.0, -1.0);
    float h2 = dot(pr, pr);

    // disk plane: normal tilted DISK_INCL about the screen x-axis
    float ci = cos(L.incl), si = sin(L.incl);
    vec3  n  = vec3(0.0, si, ci);
    vec3  e2 = vec3(0.0, ci, -si);      // in-plane axis completing (x̂, e2, n)
    float sdir = L.speed < 0.0 ? -1.0 : 1.0;

    // accumulated disk light (HDR)
    float sPrev = dot(x, n);
    vec3  xPrev = x;

    for (int i = 0; i < N_STEPS; i++) {
        float r2 = dot(x, x);
        if (r2 < 1.0) { captured = true; break; }        // through the horizon
        if (x.z < -Z0 && v.z < 0.0) break;               // escaped out the back
        if (r2 > 4.0 * Z0 * Z0) break;                   // flung far sideways
        float r  = sqrt(r2);
        // step scales with radius: fine near the photon sphere, coarse far
        // out (the far cap is loose — bending falls off as 1/r^4, and longer
        // approach/exit strides leave more of the N_STEPS budget for the
        // strongly curved region)
        float dt = clamp(0.16 * r, 0.03, 1.5);
        // leapfrog (kick-drift-kick) keeps the near-critical orbits stable
        vec3 a = -1.5 * h2 * x / (r2 * r2 * r);
        v += a * (0.5 * dt);
        x += v * dt;
        r2 = dot(x, x);
        r  = sqrt(r2);
        a  = -1.5 * h2 * x / (r2 * r2 * r);
        v += a * (0.5 * dt);

        // ---- thin-disk crossing: the ray pierced the disk plane ----
        float s = dot(x, n);
        if (s * sPrev < 0.0) {
            float tc = sPrev / (sPrev - s);
            vec3  xc = mix(xPrev, x, tc);
            float rc = length(xc);
            if (rc > rin && rc < rout) {
                // disk-plane polar coords for the streak texture
                float phi   = atan(dot(xc, e2), xc.x);
                float turns = phi / 6.2831853;
                // √(1 − 1.5/r): time runs slower for the inner orbits — the
                // pattern visibly freezes toward the inner edge; dil winds the
                // whole disk down as the hole grows
                float gloc  = sqrt(max(1.0 - 1.5 / rc, 0.02));

                // relativistic Doppler + gravitational shift for gas on a
                // circular geodesic: g = √(1 − 1.5/r) / (1 − β·k̂), with the
                // photon direction at the crossing taken from the ray itself
                vec3  gasdir = normalize(cross(n, xc)) * sdir;
                float beta   = clamp(inversesqrt(max(2.0 * (rc - 1.0), 0.2)), 0.0, 0.99);
                float g      = gloc / max(1.0 + beta * dot(gasdir, normalize(v)), 0.05);
                g = mix(1.0, g, L.dopp);

#ifdef GEOMETRY_PASS
                if (crossingCount == 0) geometryCrossing0 = vec4(rc, turns, g, 0.0);
                if (crossingCount == 1) geometryCrossing1 = vec4(rc, turns, g, 0.0);
                crossingCount++;
#else
                shadeCrossing(vec3(rc, turns, g), L, rin, rout, dil, emitc, trans);
#endif
            }
        }
        sPrev = s;
        xPrev = x;
    }
    // rays still wound up near the photon sphere when the budget ran out are
    // as good as captured
    if (!captured && dot(x, x) < 4.0) captured = true;
#ifdef GEOMETRY_PASS
    geometryBackground.w = captured ? 1.0 : 0.0;
#endif

    // ---- background: where did the escaped ray come from? ----
    if (!captured) {
        vec3 d = normalize(v);
#ifndef GEOMETRY_PASS
        bg += stars(d) * L.star * window * shield;
#endif
        if (d.z < -0.05) {
            // project the straight exit ray onto the terminal sky plane at
            // z = -LENS_DEPTH and map back to screen space
            float tpl = (-LENS_DEPTH - x.z) / d.z;
            vec3  hp  = x + d * tpl;
            vec2  q   = rot(hp.xy, -L.roll) / W;
            vec2 sp = vec2(q.x, -q.y);
            sp.x -= spin * rh * 0.28 * exp(-dot(p,p)/(rh*rh*10.0));
            sp = rot(sp, -frameDrag);
            sp += visibleLensOffset(p, rh, LENS_DEPTH, style == 3 ? 1.25 : 0.72) * window;
            // the *displacement* is faded by window/shield, never the color —
            // a continuous warp leaves no seam at the work area or far field
            vec2  suv = mirrorUV(center + (p + (sp - p) * window * shield) / vec2(aspect, 1.0));
            // rays bent past ~90° never reach the sky plane behind the hole;
            // they fade to the starfield instead of sampling garbage
            float toward = smoothstep(0.05, 0.35, -d.z);
#ifdef GEOMETRY_PASS
            // Every point on this grid is exactly representable in half precision. Preserve
            // subpixel UVs in the two unused crossing channels; no extra texture or fetch.
            vec2 coarse = floor(suv * 1024.0) / 1024.0;
            geometryBackground.xyz = vec3(coarse, toward);
            geometryCrossing0.w = suv.x - coarse.x;
            geometryCrossing1.w = suv.y - coarse.y;
#else
            bg += desktopSample(suv).rgb * toward;
#endif
        }
    }
    }
#ifndef GEOMETRY_PASS
    }
#endif
    }

#ifdef GEOMETRY_PASS
    // Rare rays with more crossings use the exact uncached integrator.
    if (crossingCount > 2) geometryBackground.w = -1.0;
    fragColor = vec4(0.0);
#else
    // disk light is HDR; tonemap it on top of the (untouched) terminal sample
    vec3 diskLight = vec3(1.0) - exp(-emitc * L.expo);
    if(useCustomColor == 1) diskLight = customRGB * max(diskLight.r,max(diskLight.g,diskLight.b));
    if(stackedMode != 0 && style != 3) {
        // A smooth projected sweep stays legible without amplifying subpixel
        // geodesic crossings into flickering high-contrast speckles.
        vec2 diskPoint = rot(p, -L.roll);
        float angle = atan(diskPoint.y / max(abs(cos(L.incl)), 0.20), diskPoint.x);
        float phase = angle - diskPhase * 0.65;
        float arc = pow(0.5 + 0.5 * cos(phase), 3.0);
        float ripple = 0.5 + 0.5 * sin(phase * 2.0 + plen / max(rh, 1e-4));
        diskLight *= 0.24 + 0.74 * arc + 0.14 * ripple;
    }
    // Local procedural halo: it carries the long-task trail without sampling
    // offset desktop texels, so the black-hole shadow stays uncontaminated by
    // a second, misregistered copy of the work area.
    float haloRadius = rh * (2.25 + 0.18 * abs(spin));
    float haloWidth = max(rh * (0.36 + 0.16 * trail), 1e-4);
    float haloBand = exp(-pow((plen - haloRadius) / haloWidth, 2.0));
    float haloEdge = smoothstep(1.08 * rh, 1.36 * rh, plen) *
                     (1.0 - smoothstep(5.2 * rh, 7.0 * rh, plen));
    float haloAngle = atan(p.y, p.x);
    float haloMotion = 0.72 + 0.28 * sin(dustPhase * (1.1 + 0.45 * abs(spin)) +
                                             haloAngle * (2.0 + 1.5 * abs(spin)) + spin * 0.7);
    vec3 haloColor = codexState == 3 ? vec3(0.72, 0.60, 1.0) :
                     (codexState == 4 ? vec3(0.46, 1.0, 0.70) :
                     (codexState == 5 ? vec3(1.0, 0.24, 0.12) : vec3(0.95, 0.62, 0.34)));
    vec3 halo = haloColor * trail * haloBand * haloEdge * haloMotion * (0.12 + 0.28 * energy);

    vec3 dust = codexDust(p, rh, dustPhase);
    float resultPhase = dustPhase + haloAngle * 0.35;
    bool isComplete = codexState == 4;
    bool isError = codexState == 5;
    float pulseRadius = rh * (isError ? 2.04 + 0.14 * sin(resultPhase * 8.0) :
                              (isComplete ? 2.15 + 0.035 * sin(resultPhase * 3.2) : 2.15));
    float pulseWidth = rh * (isError ? 0.54 : (isComplete ? 0.62 : 0.60));
    float pulseRing = exp(-pow((plen - pulseRadius) / max(pulseWidth, 1e-4), 2.0));
    float pulseMotion = isError ? 0.84 + 0.28 * sin(resultPhase * 11.0 + haloAngle * 3.0) :
                        (isComplete ? 0.94 + 0.08 * sin(resultPhase * 4.0 + haloAngle) : 1.0);
    vec3 pulseColor = isComplete ? vec3(0.44, 1.0, 0.68) :
                      (isError ? vec3(1.0, 0.22, 0.10) : vec3(1.0, 0.78, 0.46));
    float pulseClear = smoothstep(1.08 * rh, 1.34 * rh, plen);
    vec3 pulse = pulseColor * codexPulse * pulseRing * pulseMotion * pulseClear * 1.25;
    vec3 col = bg * trans + diskLight + halo + dust + pulse;
    if(stackedMode != 0 && style != 3) {
        float rim = exp(-pow((plen - rh * 1.035) / max(rh * 0.025, 1e-5), 2.0));
        vec3 rimColor = useCustomColor == 1 ? customRGB : blackbody(L.temp);
        col += rimColor * rim * (0.18 + encounterStrength * 0.20);
        float shockRadius = rh * (1.25 + (1.0 - collisionStrength) * 1.5);
        float shock = exp(-pow((plen - shockRadius) / max(rh * 0.10, 1e-5), 2.0));
        col += rimColor * shock * collisionStrength * 0.65 *
               smoothstep(1.08 * rh, 1.25 * rh, plen);
    }
    float a = hasCapture == 1 ? 1.0 : (captured ? 1.0 : clamp(max(col.r,max(col.g,col.b)) + 1.0-trans,0.0,1.0));
    fragColor = vec4(col, a);
#endif
}

void main() {
#ifdef GEOMETRY_PASS
 geometryBackground=vec4(0.0); geometryCrossing0=vec4(0.0); geometryCrossing1=vec4(0.0);
#endif
 vec2 pixel = gl_FragCoord.xy - viewportOrigin;
 vec2 coord = vec2(pixel.x, iResolution.y-pixel.y);
 float r = length(coord/iResolution - 0.5);
#ifdef GEOMETRY_PASS
 if(r > 0.5) return;
 vec4 unused; mainImage(unused, coord);
#else
 if(r > 0.5) { outputColor=vec4(0); return; }
 vec4 c; mainImage(c, coord);
 float fade=1.0-smoothstep(0.40,0.50,r);
 outputColor=vec4(c.rgb*fade,c.a*fade);
#endif
}
