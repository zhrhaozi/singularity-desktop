import Foundation
import OpenGL.GL3

/// CPU-decoded Kerr / Kerr-Newman 4D geodesic lookup table shared across views.
final class KerrLUTData {
    static let shared: KerrLUTData? = KerrLUTData.loadBundled()

    let nSpin: Int
    let nCharge: Int
    let nIncl: Int
    let resolution: Int
    let rMaxM: Float
    let warpC1: Float
    let warpC3: Float
    let spins: [Float]
    let chargeFractions: [Float]
    let inclinations: [Float]
    let iscoRs: [Float]
    let horizonRs: [Float]
    let bgData: Data
    let c0Data: Data
    let c1Data: Data

    var totalLayers: Int { nSpin * nCharge * nIncl }

    struct LookupParams {
        let ia0: Int32
        let ia1: Int32
        let iq0: Int32
        let iq1: Int32
        let ii0: Int32
        let ii1: Int32
        let wa: Float
        let wq: Float
        let wi: Float
        let iscoRs: Float
    }

    private init(
        nSpin: Int, nCharge: Int, nIncl: Int, resolution: Int,
        rMaxM: Float, warpC1: Float, warpC3: Float,
        spins: [Float], chargeFractions: [Float], inclinations: [Float],
        iscoRs: [Float], horizonRs: [Float],
        bgData: Data, c0Data: Data, c1Data: Data
    ) {
        self.nSpin = nSpin
        self.nCharge = nCharge
        self.nIncl = nIncl
        self.resolution = resolution
        self.rMaxM = rMaxM
        self.warpC1 = warpC1
        self.warpC3 = warpC3
        self.spins = spins
        self.chargeFractions = chargeFractions
        self.inclinations = inclinations
        self.iscoRs = iscoRs
        self.horizonRs = horizonRs
        self.bgData = bgData
        self.c0Data = c0Data
        self.c1Data = c1Data
    }

    private static func bracket(_ value: Float, in grid: [Float]) -> (Int, Int, Float) {
        guard grid.count > 1 else { return (0, 0, 0) }
        if value <= grid[0] { return (0, 0, 0) }
        let last = grid.count - 1
        if value >= grid[last] { return (last, last, 0) }
        for i in 0..<last {
            if value <= grid[i + 1] {
                let span = grid[i + 1] - grid[i]
                let t = span > 1e-6 ? (value - grid[i]) / span : 0
                return (i, i + 1, min(1, max(0, t)))
            }
        }
        return (last, last, 0)
    }

    func lookup(absSpin: Float, charge: Float, inclination: Float) -> LookupParams {
        let a = min(spins.last ?? 0.99, max(0, absSpin))
        let qMax = sqrt(max(0, 0.98 * 0.98 - a * a))
        let qFrac = qMax > 1e-4 ? min(1, max(0, charge / qMax)) : 0
        let (ia0, ia1, wa) = Self.bracket(a, in: spins)
        let (iq0, iq1, wq) = Self.bracket(qFrac, in: chargeFractions)
        let (ii0, ii1, wi) = Self.bracket(inclination, in: inclinations)

        func isco(_ ia: Int, _ iq: Int) -> Float { iscoRs[ia * nCharge + iq] }
        let iscoA0 = isco(ia0, iq0) * (1 - wq) + isco(ia0, iq1) * wq
        let iscoA1 = isco(ia1, iq0) * (1 - wq) + isco(ia1, iq1) * wq
        let iscoVal = iscoA0 * (1 - wa) + iscoA1 * wa

        return LookupParams(
            ia0: Int32(ia0), ia1: Int32(ia1),
            iq0: Int32(iq0), iq1: Int32(iq1),
            ii0: Int32(ii0), ii1: Int32(ii1),
            wa: wa, wq: wq, wi: wi, iscoRs: iscoVal
        )
    }

    private static func loadBundled() -> KerrLUTData? {
        guard let url = Bundle.main.url(forResource: "kerr_newman_lut_96", withExtension: "bin.zlib"),
            let compressed = try? Data(contentsOf: url), compressed.count > 6
        else { return nil }
        // Python zlib.compress wraps raw RFC-1951 deflate with a 2-byte header and 4-byte Adler32 trailer.
        let deflateBody = compressed.subdata(in: 2..<(compressed.count - 4))
        guard let raw = try? (deflateBody as NSData).decompressed(using: .zlib) as Data, raw.count > 36 else {
            log("KERR_LUT_DECOMPRESS_FAILED")
            return nil
        }
        guard String(data: raw.prefix(8), encoding: .ascii) == "SKNLUT01" else {
            log("KERR_LUT_BAD_MAGIC")
            return nil
        }
        var offset = 8
        func readUInt32() -> Int {
            let v = raw.subdata(in: offset..<(offset + 4)).withUnsafeBytes {
                UInt32(littleEndian: $0.load(as: UInt32.self))
            }
            offset += 4
            return Int(v)
        }
        func readFloat() -> Float {
            let bits = raw.subdata(in: offset..<(offset + 4)).withUnsafeBytes {
                UInt32(littleEndian: $0.load(as: UInt32.self))
            }
            offset += 4
            return Float(bitPattern: bits)
        }
        func readFloats(_ count: Int) -> [Float] {
            var out = [Float](repeating: 0, count: count)
            for i in 0..<count { out[i] = readFloat() }
            return out
        }

        let nSpin = readUInt32()
        let nCharge = readUInt32()
        let nIncl = readUInt32()
        let res = readUInt32()
        let rMaxM = readFloat()
        let c1 = readFloat()
        let c3 = readFloat()
        guard nSpin > 0, nCharge > 0, nIncl > 0, res > 0 else { return nil }

        let spins = readFloats(nSpin)
        let chargeFractions = readFloats(nCharge)
        let inclinations = readFloats(nIncl)
        let iscoRs = readFloats(nSpin * nCharge)
        let horizonRs = readFloats(nSpin * nCharge)

        let texBytes = nSpin * nCharge * nIncl * res * res * 4 * 2
        guard raw.count >= offset + 3 * texBytes else {
            log("KERR_LUT_TRUNCATED")
            return nil
        }
        let bgData = raw.subdata(in: offset..<(offset + texBytes))
        let c0Data = raw.subdata(in: (offset + texBytes)..<(offset + 2 * texBytes))
        let c1Data = raw.subdata(in: (offset + 2 * texBytes)..<(offset + 3 * texBytes))

        log("KERR_LUT_LOADED \(nSpin)x\(nCharge)x\(nIncl)@\(res)")
        return KerrLUTData(
            nSpin: nSpin, nCharge: nCharge, nIncl: nIncl, resolution: res,
            rMaxM: rMaxM, warpC1: c1, warpC3: c3,
            spins: spins, chargeFractions: chargeFractions, inclinations: inclinations,
            iscoRs: iscoRs, horizonRs: horizonRs,
            bgData: bgData, c0Data: c0Data, c1Data: c1Data
        )
    }
}

/// Per-OpenGL-context 2D texture array upload of KerrLUTData (bound to TEXTURE6..8).
final class KerrLUTTexture {
    let data: KerrLUTData
    private var textures = [GLuint](repeating: 0, count: 3)
    private(set) var available = false

    init?(data: KerrLUTData) {
        self.data = data
        glGenTextures(3, &textures)
        let payloads = [data.bgData, data.c0Data, data.c1Data]
        let w = GLsizei(data.resolution)
        let h = GLsizei(data.resolution)
        let depth = GLsizei(data.totalLayers)
        for i in 0..<3 {
            glActiveTexture(GLenum(GL_TEXTURE6) + GLenum(i))
            glBindTexture(GLenum(GL_TEXTURE_2D_ARRAY), textures[i])
            glTexParameteri(GLenum(GL_TEXTURE_2D_ARRAY), GLenum(GL_TEXTURE_MIN_FILTER), GL_NEAREST)
            glTexParameteri(GLenum(GL_TEXTURE_2D_ARRAY), GLenum(GL_TEXTURE_MAG_FILTER), GL_NEAREST)
            glTexParameteri(GLenum(GL_TEXTURE_2D_ARRAY), GLenum(GL_TEXTURE_WRAP_S), GL_CLAMP_TO_EDGE)
            glTexParameteri(GLenum(GL_TEXTURE_2D_ARRAY), GLenum(GL_TEXTURE_WRAP_T), GL_CLAMP_TO_EDGE)
            payloads[i].withUnsafeBytes { ptr in
                glTexImage3D(
                    GLenum(GL_TEXTURE_2D_ARRAY), 0, GL_RGBA16F, w, h, depth, 0,
                    GLenum(GL_RGBA), GLenum(GL_HALF_FLOAT), ptr.baseAddress
                )
            }
        }
        glActiveTexture(GLenum(GL_TEXTURE0))
        if glGetError() == GL_NO_ERROR {
            available = true
        } else {
            release()
            return nil
        }
    }

    func bind() {
        guard available else { return }
        for i in 0..<3 {
            glActiveTexture(GLenum(GL_TEXTURE6) + GLenum(i))
            glBindTexture(GLenum(GL_TEXTURE_2D_ARRAY), textures[i])
        }
        glActiveTexture(GLenum(GL_TEXTURE0))
    }

    func release() {
        if textures.contains(where: { $0 != 0 }) {
            glDeleteTextures(3, &textures)
            textures = [0, 0, 0]
        }
        available = false
    }
}
