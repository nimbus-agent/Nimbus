// nimbus-action-dist bun=1.4.5 inputHash=sha256:1a562f2bcf4659f5fd66d449fa5f6ed796d75196e7aa39b15daa91408c1aa2f1
import { createRequire } from "node:module";
var __create = Object.create;
var __getProtoOf = Object.getPrototypeOf;
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toESMCache_node;
var __toESMCache_esm;
var __toESM = (mod, isNodeMode, target) => {
  var canCache = mod != null && typeof mod === "object";
  if (canCache) {
    var cache = isNodeMode ? __toESMCache_node ??= new WeakMap : __toESMCache_esm ??= new WeakMap;
    var cached = cache.get(mod);
    if (cached)
      return cached;
  }
  target = mod != null ? __create(__getProtoOf(mod)) : {};
  const to = isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", { value: mod, enumerable: true }) : target;
  if (mod && typeof mod === "object" || typeof mod === "function") {
    for (let key of __getOwnPropNames(mod))
      if (!__hasOwnProp.call(to, key))
        __defProp(to, key, {
          get: __accessProp.bind(mod, key),
          enumerable: true
        });
  }
  if (canCache)
    cache.set(mod, to);
  return to;
};
var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// ../../../node_modules/.bun/tweetnacl@1.0.3/node_modules/tweetnacl/nacl-fast.js
var require_nacl_fast = __commonJS(function(exports, module) {
  (function(nacl) {
    var gf = function(init) {
      var i, r = new Float64Array(16);
      if (init)
        for (i = 0;i < init.length; i++)
          r[i] = init[i];
      return r;
    };
    var randombytes = function() {
      throw new Error("no PRNG");
    };
    var _0 = new Uint8Array(16);
    var _9 = new Uint8Array(32);
    _9[0] = 9;
    var gf0 = gf(), gf1 = gf([1]), _121665 = gf([56129, 1]), D = gf([30883, 4953, 19914, 30187, 55467, 16705, 2637, 112, 59544, 30585, 16505, 36039, 65139, 11119, 27886, 20995]), D2 = gf([61785, 9906, 39828, 60374, 45398, 33411, 5274, 224, 53552, 61171, 33010, 6542, 64743, 22239, 55772, 9222]), X = gf([54554, 36645, 11616, 51542, 42930, 38181, 51040, 26924, 56412, 64982, 57905, 49316, 21502, 52590, 14035, 8553]), Y = gf([26200, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214]), I = gf([41136, 18958, 6951, 50414, 58488, 44335, 6150, 12099, 55207, 15867, 153, 11085, 57099, 20417, 9344, 11139]);
    function ts64(x, i, h, l) {
      x[i] = h >> 24 & 255;
      x[i + 1] = h >> 16 & 255;
      x[i + 2] = h >> 8 & 255;
      x[i + 3] = h & 255;
      x[i + 4] = l >> 24 & 255;
      x[i + 5] = l >> 16 & 255;
      x[i + 6] = l >> 8 & 255;
      x[i + 7] = l & 255;
    }
    function vn(x, xi, y, yi, n) {
      var i, d = 0;
      for (i = 0;i < n; i++)
        d |= x[xi + i] ^ y[yi + i];
      return (1 & d - 1 >>> 8) - 1;
    }
    function crypto_verify_16(x, xi, y, yi) {
      return vn(x, xi, y, yi, 16);
    }
    function crypto_verify_32(x, xi, y, yi) {
      return vn(x, xi, y, yi, 32);
    }
    function core_salsa20(o, p, k, c) {
      var j0 = c[0] & 255 | (c[1] & 255) << 8 | (c[2] & 255) << 16 | (c[3] & 255) << 24, j1 = k[0] & 255 | (k[1] & 255) << 8 | (k[2] & 255) << 16 | (k[3] & 255) << 24, j2 = k[4] & 255 | (k[5] & 255) << 8 | (k[6] & 255) << 16 | (k[7] & 255) << 24, j3 = k[8] & 255 | (k[9] & 255) << 8 | (k[10] & 255) << 16 | (k[11] & 255) << 24, j4 = k[12] & 255 | (k[13] & 255) << 8 | (k[14] & 255) << 16 | (k[15] & 255) << 24, j5 = c[4] & 255 | (c[5] & 255) << 8 | (c[6] & 255) << 16 | (c[7] & 255) << 24, j6 = p[0] & 255 | (p[1] & 255) << 8 | (p[2] & 255) << 16 | (p[3] & 255) << 24, j7 = p[4] & 255 | (p[5] & 255) << 8 | (p[6] & 255) << 16 | (p[7] & 255) << 24, j8 = p[8] & 255 | (p[9] & 255) << 8 | (p[10] & 255) << 16 | (p[11] & 255) << 24, j9 = p[12] & 255 | (p[13] & 255) << 8 | (p[14] & 255) << 16 | (p[15] & 255) << 24, j10 = c[8] & 255 | (c[9] & 255) << 8 | (c[10] & 255) << 16 | (c[11] & 255) << 24, j11 = k[16] & 255 | (k[17] & 255) << 8 | (k[18] & 255) << 16 | (k[19] & 255) << 24, j12 = k[20] & 255 | (k[21] & 255) << 8 | (k[22] & 255) << 16 | (k[23] & 255) << 24, j13 = k[24] & 255 | (k[25] & 255) << 8 | (k[26] & 255) << 16 | (k[27] & 255) << 24, j14 = k[28] & 255 | (k[29] & 255) << 8 | (k[30] & 255) << 16 | (k[31] & 255) << 24, j15 = c[12] & 255 | (c[13] & 255) << 8 | (c[14] & 255) << 16 | (c[15] & 255) << 24;
      var x0 = j0, x1 = j1, x2 = j2, x3 = j3, x4 = j4, x5 = j5, x6 = j6, x7 = j7, x8 = j8, x9 = j9, x10 = j10, x11 = j11, x12 = j12, x13 = j13, x14 = j14, x15 = j15, u;
      for (var i = 0;i < 20; i += 2) {
        u = x0 + x12 | 0;
        x4 ^= u << 7 | u >>> 32 - 7;
        u = x4 + x0 | 0;
        x8 ^= u << 9 | u >>> 32 - 9;
        u = x8 + x4 | 0;
        x12 ^= u << 13 | u >>> 32 - 13;
        u = x12 + x8 | 0;
        x0 ^= u << 18 | u >>> 32 - 18;
        u = x5 + x1 | 0;
        x9 ^= u << 7 | u >>> 32 - 7;
        u = x9 + x5 | 0;
        x13 ^= u << 9 | u >>> 32 - 9;
        u = x13 + x9 | 0;
        x1 ^= u << 13 | u >>> 32 - 13;
        u = x1 + x13 | 0;
        x5 ^= u << 18 | u >>> 32 - 18;
        u = x10 + x6 | 0;
        x14 ^= u << 7 | u >>> 32 - 7;
        u = x14 + x10 | 0;
        x2 ^= u << 9 | u >>> 32 - 9;
        u = x2 + x14 | 0;
        x6 ^= u << 13 | u >>> 32 - 13;
        u = x6 + x2 | 0;
        x10 ^= u << 18 | u >>> 32 - 18;
        u = x15 + x11 | 0;
        x3 ^= u << 7 | u >>> 32 - 7;
        u = x3 + x15 | 0;
        x7 ^= u << 9 | u >>> 32 - 9;
        u = x7 + x3 | 0;
        x11 ^= u << 13 | u >>> 32 - 13;
        u = x11 + x7 | 0;
        x15 ^= u << 18 | u >>> 32 - 18;
        u = x0 + x3 | 0;
        x1 ^= u << 7 | u >>> 32 - 7;
        u = x1 + x0 | 0;
        x2 ^= u << 9 | u >>> 32 - 9;
        u = x2 + x1 | 0;
        x3 ^= u << 13 | u >>> 32 - 13;
        u = x3 + x2 | 0;
        x0 ^= u << 18 | u >>> 32 - 18;
        u = x5 + x4 | 0;
        x6 ^= u << 7 | u >>> 32 - 7;
        u = x6 + x5 | 0;
        x7 ^= u << 9 | u >>> 32 - 9;
        u = x7 + x6 | 0;
        x4 ^= u << 13 | u >>> 32 - 13;
        u = x4 + x7 | 0;
        x5 ^= u << 18 | u >>> 32 - 18;
        u = x10 + x9 | 0;
        x11 ^= u << 7 | u >>> 32 - 7;
        u = x11 + x10 | 0;
        x8 ^= u << 9 | u >>> 32 - 9;
        u = x8 + x11 | 0;
        x9 ^= u << 13 | u >>> 32 - 13;
        u = x9 + x8 | 0;
        x10 ^= u << 18 | u >>> 32 - 18;
        u = x15 + x14 | 0;
        x12 ^= u << 7 | u >>> 32 - 7;
        u = x12 + x15 | 0;
        x13 ^= u << 9 | u >>> 32 - 9;
        u = x13 + x12 | 0;
        x14 ^= u << 13 | u >>> 32 - 13;
        u = x14 + x13 | 0;
        x15 ^= u << 18 | u >>> 32 - 18;
      }
      x0 = x0 + j0 | 0;
      x1 = x1 + j1 | 0;
      x2 = x2 + j2 | 0;
      x3 = x3 + j3 | 0;
      x4 = x4 + j4 | 0;
      x5 = x5 + j5 | 0;
      x6 = x6 + j6 | 0;
      x7 = x7 + j7 | 0;
      x8 = x8 + j8 | 0;
      x9 = x9 + j9 | 0;
      x10 = x10 + j10 | 0;
      x11 = x11 + j11 | 0;
      x12 = x12 + j12 | 0;
      x13 = x13 + j13 | 0;
      x14 = x14 + j14 | 0;
      x15 = x15 + j15 | 0;
      o[0] = x0 >>> 0 & 255;
      o[1] = x0 >>> 8 & 255;
      o[2] = x0 >>> 16 & 255;
      o[3] = x0 >>> 24 & 255;
      o[4] = x1 >>> 0 & 255;
      o[5] = x1 >>> 8 & 255;
      o[6] = x1 >>> 16 & 255;
      o[7] = x1 >>> 24 & 255;
      o[8] = x2 >>> 0 & 255;
      o[9] = x2 >>> 8 & 255;
      o[10] = x2 >>> 16 & 255;
      o[11] = x2 >>> 24 & 255;
      o[12] = x3 >>> 0 & 255;
      o[13] = x3 >>> 8 & 255;
      o[14] = x3 >>> 16 & 255;
      o[15] = x3 >>> 24 & 255;
      o[16] = x4 >>> 0 & 255;
      o[17] = x4 >>> 8 & 255;
      o[18] = x4 >>> 16 & 255;
      o[19] = x4 >>> 24 & 255;
      o[20] = x5 >>> 0 & 255;
      o[21] = x5 >>> 8 & 255;
      o[22] = x5 >>> 16 & 255;
      o[23] = x5 >>> 24 & 255;
      o[24] = x6 >>> 0 & 255;
      o[25] = x6 >>> 8 & 255;
      o[26] = x6 >>> 16 & 255;
      o[27] = x6 >>> 24 & 255;
      o[28] = x7 >>> 0 & 255;
      o[29] = x7 >>> 8 & 255;
      o[30] = x7 >>> 16 & 255;
      o[31] = x7 >>> 24 & 255;
      o[32] = x8 >>> 0 & 255;
      o[33] = x8 >>> 8 & 255;
      o[34] = x8 >>> 16 & 255;
      o[35] = x8 >>> 24 & 255;
      o[36] = x9 >>> 0 & 255;
      o[37] = x9 >>> 8 & 255;
      o[38] = x9 >>> 16 & 255;
      o[39] = x9 >>> 24 & 255;
      o[40] = x10 >>> 0 & 255;
      o[41] = x10 >>> 8 & 255;
      o[42] = x10 >>> 16 & 255;
      o[43] = x10 >>> 24 & 255;
      o[44] = x11 >>> 0 & 255;
      o[45] = x11 >>> 8 & 255;
      o[46] = x11 >>> 16 & 255;
      o[47] = x11 >>> 24 & 255;
      o[48] = x12 >>> 0 & 255;
      o[49] = x12 >>> 8 & 255;
      o[50] = x12 >>> 16 & 255;
      o[51] = x12 >>> 24 & 255;
      o[52] = x13 >>> 0 & 255;
      o[53] = x13 >>> 8 & 255;
      o[54] = x13 >>> 16 & 255;
      o[55] = x13 >>> 24 & 255;
      o[56] = x14 >>> 0 & 255;
      o[57] = x14 >>> 8 & 255;
      o[58] = x14 >>> 16 & 255;
      o[59] = x14 >>> 24 & 255;
      o[60] = x15 >>> 0 & 255;
      o[61] = x15 >>> 8 & 255;
      o[62] = x15 >>> 16 & 255;
      o[63] = x15 >>> 24 & 255;
    }
    function core_hsalsa20(o, p, k, c) {
      var j0 = c[0] & 255 | (c[1] & 255) << 8 | (c[2] & 255) << 16 | (c[3] & 255) << 24, j1 = k[0] & 255 | (k[1] & 255) << 8 | (k[2] & 255) << 16 | (k[3] & 255) << 24, j2 = k[4] & 255 | (k[5] & 255) << 8 | (k[6] & 255) << 16 | (k[7] & 255) << 24, j3 = k[8] & 255 | (k[9] & 255) << 8 | (k[10] & 255) << 16 | (k[11] & 255) << 24, j4 = k[12] & 255 | (k[13] & 255) << 8 | (k[14] & 255) << 16 | (k[15] & 255) << 24, j5 = c[4] & 255 | (c[5] & 255) << 8 | (c[6] & 255) << 16 | (c[7] & 255) << 24, j6 = p[0] & 255 | (p[1] & 255) << 8 | (p[2] & 255) << 16 | (p[3] & 255) << 24, j7 = p[4] & 255 | (p[5] & 255) << 8 | (p[6] & 255) << 16 | (p[7] & 255) << 24, j8 = p[8] & 255 | (p[9] & 255) << 8 | (p[10] & 255) << 16 | (p[11] & 255) << 24, j9 = p[12] & 255 | (p[13] & 255) << 8 | (p[14] & 255) << 16 | (p[15] & 255) << 24, j10 = c[8] & 255 | (c[9] & 255) << 8 | (c[10] & 255) << 16 | (c[11] & 255) << 24, j11 = k[16] & 255 | (k[17] & 255) << 8 | (k[18] & 255) << 16 | (k[19] & 255) << 24, j12 = k[20] & 255 | (k[21] & 255) << 8 | (k[22] & 255) << 16 | (k[23] & 255) << 24, j13 = k[24] & 255 | (k[25] & 255) << 8 | (k[26] & 255) << 16 | (k[27] & 255) << 24, j14 = k[28] & 255 | (k[29] & 255) << 8 | (k[30] & 255) << 16 | (k[31] & 255) << 24, j15 = c[12] & 255 | (c[13] & 255) << 8 | (c[14] & 255) << 16 | (c[15] & 255) << 24;
      var x0 = j0, x1 = j1, x2 = j2, x3 = j3, x4 = j4, x5 = j5, x6 = j6, x7 = j7, x8 = j8, x9 = j9, x10 = j10, x11 = j11, x12 = j12, x13 = j13, x14 = j14, x15 = j15, u;
      for (var i = 0;i < 20; i += 2) {
        u = x0 + x12 | 0;
        x4 ^= u << 7 | u >>> 32 - 7;
        u = x4 + x0 | 0;
        x8 ^= u << 9 | u >>> 32 - 9;
        u = x8 + x4 | 0;
        x12 ^= u << 13 | u >>> 32 - 13;
        u = x12 + x8 | 0;
        x0 ^= u << 18 | u >>> 32 - 18;
        u = x5 + x1 | 0;
        x9 ^= u << 7 | u >>> 32 - 7;
        u = x9 + x5 | 0;
        x13 ^= u << 9 | u >>> 32 - 9;
        u = x13 + x9 | 0;
        x1 ^= u << 13 | u >>> 32 - 13;
        u = x1 + x13 | 0;
        x5 ^= u << 18 | u >>> 32 - 18;
        u = x10 + x6 | 0;
        x14 ^= u << 7 | u >>> 32 - 7;
        u = x14 + x10 | 0;
        x2 ^= u << 9 | u >>> 32 - 9;
        u = x2 + x14 | 0;
        x6 ^= u << 13 | u >>> 32 - 13;
        u = x6 + x2 | 0;
        x10 ^= u << 18 | u >>> 32 - 18;
        u = x15 + x11 | 0;
        x3 ^= u << 7 | u >>> 32 - 7;
        u = x3 + x15 | 0;
        x7 ^= u << 9 | u >>> 32 - 9;
        u = x7 + x3 | 0;
        x11 ^= u << 13 | u >>> 32 - 13;
        u = x11 + x7 | 0;
        x15 ^= u << 18 | u >>> 32 - 18;
        u = x0 + x3 | 0;
        x1 ^= u << 7 | u >>> 32 - 7;
        u = x1 + x0 | 0;
        x2 ^= u << 9 | u >>> 32 - 9;
        u = x2 + x1 | 0;
        x3 ^= u << 13 | u >>> 32 - 13;
        u = x3 + x2 | 0;
        x0 ^= u << 18 | u >>> 32 - 18;
        u = x5 + x4 | 0;
        x6 ^= u << 7 | u >>> 32 - 7;
        u = x6 + x5 | 0;
        x7 ^= u << 9 | u >>> 32 - 9;
        u = x7 + x6 | 0;
        x4 ^= u << 13 | u >>> 32 - 13;
        u = x4 + x7 | 0;
        x5 ^= u << 18 | u >>> 32 - 18;
        u = x10 + x9 | 0;
        x11 ^= u << 7 | u >>> 32 - 7;
        u = x11 + x10 | 0;
        x8 ^= u << 9 | u >>> 32 - 9;
        u = x8 + x11 | 0;
        x9 ^= u << 13 | u >>> 32 - 13;
        u = x9 + x8 | 0;
        x10 ^= u << 18 | u >>> 32 - 18;
        u = x15 + x14 | 0;
        x12 ^= u << 7 | u >>> 32 - 7;
        u = x12 + x15 | 0;
        x13 ^= u << 9 | u >>> 32 - 9;
        u = x13 + x12 | 0;
        x14 ^= u << 13 | u >>> 32 - 13;
        u = x14 + x13 | 0;
        x15 ^= u << 18 | u >>> 32 - 18;
      }
      o[0] = x0 >>> 0 & 255;
      o[1] = x0 >>> 8 & 255;
      o[2] = x0 >>> 16 & 255;
      o[3] = x0 >>> 24 & 255;
      o[4] = x5 >>> 0 & 255;
      o[5] = x5 >>> 8 & 255;
      o[6] = x5 >>> 16 & 255;
      o[7] = x5 >>> 24 & 255;
      o[8] = x10 >>> 0 & 255;
      o[9] = x10 >>> 8 & 255;
      o[10] = x10 >>> 16 & 255;
      o[11] = x10 >>> 24 & 255;
      o[12] = x15 >>> 0 & 255;
      o[13] = x15 >>> 8 & 255;
      o[14] = x15 >>> 16 & 255;
      o[15] = x15 >>> 24 & 255;
      o[16] = x6 >>> 0 & 255;
      o[17] = x6 >>> 8 & 255;
      o[18] = x6 >>> 16 & 255;
      o[19] = x6 >>> 24 & 255;
      o[20] = x7 >>> 0 & 255;
      o[21] = x7 >>> 8 & 255;
      o[22] = x7 >>> 16 & 255;
      o[23] = x7 >>> 24 & 255;
      o[24] = x8 >>> 0 & 255;
      o[25] = x8 >>> 8 & 255;
      o[26] = x8 >>> 16 & 255;
      o[27] = x8 >>> 24 & 255;
      o[28] = x9 >>> 0 & 255;
      o[29] = x9 >>> 8 & 255;
      o[30] = x9 >>> 16 & 255;
      o[31] = x9 >>> 24 & 255;
    }
    function crypto_core_salsa20(out, inp, k, c) {
      core_salsa20(out, inp, k, c);
    }
    function crypto_core_hsalsa20(out, inp, k, c) {
      core_hsalsa20(out, inp, k, c);
    }
    var sigma = new Uint8Array([101, 120, 112, 97, 110, 100, 32, 51, 50, 45, 98, 121, 116, 101, 32, 107]);
    function crypto_stream_salsa20_xor(c, cpos, m, mpos, b, n, k) {
      var z = new Uint8Array(16), x = new Uint8Array(64);
      var u, i;
      for (i = 0;i < 16; i++)
        z[i] = 0;
      for (i = 0;i < 8; i++)
        z[i] = n[i];
      while (b >= 64) {
        crypto_core_salsa20(x, z, k, sigma);
        for (i = 0;i < 64; i++)
          c[cpos + i] = m[mpos + i] ^ x[i];
        u = 1;
        for (i = 8;i < 16; i++) {
          u = u + (z[i] & 255) | 0;
          z[i] = u & 255;
          u >>>= 8;
        }
        b -= 64;
        cpos += 64;
        mpos += 64;
      }
      if (b > 0) {
        crypto_core_salsa20(x, z, k, sigma);
        for (i = 0;i < b; i++)
          c[cpos + i] = m[mpos + i] ^ x[i];
      }
      return 0;
    }
    function crypto_stream_salsa20(c, cpos, b, n, k) {
      var z = new Uint8Array(16), x = new Uint8Array(64);
      var u, i;
      for (i = 0;i < 16; i++)
        z[i] = 0;
      for (i = 0;i < 8; i++)
        z[i] = n[i];
      while (b >= 64) {
        crypto_core_salsa20(x, z, k, sigma);
        for (i = 0;i < 64; i++)
          c[cpos + i] = x[i];
        u = 1;
        for (i = 8;i < 16; i++) {
          u = u + (z[i] & 255) | 0;
          z[i] = u & 255;
          u >>>= 8;
        }
        b -= 64;
        cpos += 64;
      }
      if (b > 0) {
        crypto_core_salsa20(x, z, k, sigma);
        for (i = 0;i < b; i++)
          c[cpos + i] = x[i];
      }
      return 0;
    }
    function crypto_stream(c, cpos, d, n, k) {
      var s = new Uint8Array(32);
      crypto_core_hsalsa20(s, n, k, sigma);
      var sn = new Uint8Array(8);
      for (var i = 0;i < 8; i++)
        sn[i] = n[i + 16];
      return crypto_stream_salsa20(c, cpos, d, sn, s);
    }
    function crypto_stream_xor(c, cpos, m, mpos, d, n, k) {
      var s = new Uint8Array(32);
      crypto_core_hsalsa20(s, n, k, sigma);
      var sn = new Uint8Array(8);
      for (var i = 0;i < 8; i++)
        sn[i] = n[i + 16];
      return crypto_stream_salsa20_xor(c, cpos, m, mpos, d, sn, s);
    }
    var poly1305 = function(key) {
      this.buffer = new Uint8Array(16);
      this.r = new Uint16Array(10);
      this.h = new Uint16Array(10);
      this.pad = new Uint16Array(8);
      this.leftover = 0;
      this.fin = 0;
      var t0, t1, t2, t3, t4, t5, t6, t7;
      t0 = key[0] & 255 | (key[1] & 255) << 8;
      this.r[0] = t0 & 8191;
      t1 = key[2] & 255 | (key[3] & 255) << 8;
      this.r[1] = (t0 >>> 13 | t1 << 3) & 8191;
      t2 = key[4] & 255 | (key[5] & 255) << 8;
      this.r[2] = (t1 >>> 10 | t2 << 6) & 7939;
      t3 = key[6] & 255 | (key[7] & 255) << 8;
      this.r[3] = (t2 >>> 7 | t3 << 9) & 8191;
      t4 = key[8] & 255 | (key[9] & 255) << 8;
      this.r[4] = (t3 >>> 4 | t4 << 12) & 255;
      this.r[5] = t4 >>> 1 & 8190;
      t5 = key[10] & 255 | (key[11] & 255) << 8;
      this.r[6] = (t4 >>> 14 | t5 << 2) & 8191;
      t6 = key[12] & 255 | (key[13] & 255) << 8;
      this.r[7] = (t5 >>> 11 | t6 << 5) & 8065;
      t7 = key[14] & 255 | (key[15] & 255) << 8;
      this.r[8] = (t6 >>> 8 | t7 << 8) & 8191;
      this.r[9] = t7 >>> 5 & 127;
      this.pad[0] = key[16] & 255 | (key[17] & 255) << 8;
      this.pad[1] = key[18] & 255 | (key[19] & 255) << 8;
      this.pad[2] = key[20] & 255 | (key[21] & 255) << 8;
      this.pad[3] = key[22] & 255 | (key[23] & 255) << 8;
      this.pad[4] = key[24] & 255 | (key[25] & 255) << 8;
      this.pad[5] = key[26] & 255 | (key[27] & 255) << 8;
      this.pad[6] = key[28] & 255 | (key[29] & 255) << 8;
      this.pad[7] = key[30] & 255 | (key[31] & 255) << 8;
    };
    poly1305.prototype.blocks = function(m, mpos, bytes) {
      var hibit = this.fin ? 0 : 1 << 11;
      var t0, t1, t2, t3, t4, t5, t6, t7, c;
      var d0, d1, d2, d3, d4, d5, d6, d7, d8, d9;
      var h0 = this.h[0], h1 = this.h[1], h2 = this.h[2], h3 = this.h[3], h4 = this.h[4], h5 = this.h[5], h6 = this.h[6], h7 = this.h[7], h8 = this.h[8], h9 = this.h[9];
      var r0 = this.r[0], r1 = this.r[1], r2 = this.r[2], r3 = this.r[3], r4 = this.r[4], r5 = this.r[5], r6 = this.r[6], r7 = this.r[7], r8 = this.r[8], r9 = this.r[9];
      while (bytes >= 16) {
        t0 = m[mpos + 0] & 255 | (m[mpos + 1] & 255) << 8;
        h0 += t0 & 8191;
        t1 = m[mpos + 2] & 255 | (m[mpos + 3] & 255) << 8;
        h1 += (t0 >>> 13 | t1 << 3) & 8191;
        t2 = m[mpos + 4] & 255 | (m[mpos + 5] & 255) << 8;
        h2 += (t1 >>> 10 | t2 << 6) & 8191;
        t3 = m[mpos + 6] & 255 | (m[mpos + 7] & 255) << 8;
        h3 += (t2 >>> 7 | t3 << 9) & 8191;
        t4 = m[mpos + 8] & 255 | (m[mpos + 9] & 255) << 8;
        h4 += (t3 >>> 4 | t4 << 12) & 8191;
        h5 += t4 >>> 1 & 8191;
        t5 = m[mpos + 10] & 255 | (m[mpos + 11] & 255) << 8;
        h6 += (t4 >>> 14 | t5 << 2) & 8191;
        t6 = m[mpos + 12] & 255 | (m[mpos + 13] & 255) << 8;
        h7 += (t5 >>> 11 | t6 << 5) & 8191;
        t7 = m[mpos + 14] & 255 | (m[mpos + 15] & 255) << 8;
        h8 += (t6 >>> 8 | t7 << 8) & 8191;
        h9 += t7 >>> 5 | hibit;
        c = 0;
        d0 = c;
        d0 += h0 * r0;
        d0 += h1 * (5 * r9);
        d0 += h2 * (5 * r8);
        d0 += h3 * (5 * r7);
        d0 += h4 * (5 * r6);
        c = d0 >>> 13;
        d0 &= 8191;
        d0 += h5 * (5 * r5);
        d0 += h6 * (5 * r4);
        d0 += h7 * (5 * r3);
        d0 += h8 * (5 * r2);
        d0 += h9 * (5 * r1);
        c += d0 >>> 13;
        d0 &= 8191;
        d1 = c;
        d1 += h0 * r1;
        d1 += h1 * r0;
        d1 += h2 * (5 * r9);
        d1 += h3 * (5 * r8);
        d1 += h4 * (5 * r7);
        c = d1 >>> 13;
        d1 &= 8191;
        d1 += h5 * (5 * r6);
        d1 += h6 * (5 * r5);
        d1 += h7 * (5 * r4);
        d1 += h8 * (5 * r3);
        d1 += h9 * (5 * r2);
        c += d1 >>> 13;
        d1 &= 8191;
        d2 = c;
        d2 += h0 * r2;
        d2 += h1 * r1;
        d2 += h2 * r0;
        d2 += h3 * (5 * r9);
        d2 += h4 * (5 * r8);
        c = d2 >>> 13;
        d2 &= 8191;
        d2 += h5 * (5 * r7);
        d2 += h6 * (5 * r6);
        d2 += h7 * (5 * r5);
        d2 += h8 * (5 * r4);
        d2 += h9 * (5 * r3);
        c += d2 >>> 13;
        d2 &= 8191;
        d3 = c;
        d3 += h0 * r3;
        d3 += h1 * r2;
        d3 += h2 * r1;
        d3 += h3 * r0;
        d3 += h4 * (5 * r9);
        c = d3 >>> 13;
        d3 &= 8191;
        d3 += h5 * (5 * r8);
        d3 += h6 * (5 * r7);
        d3 += h7 * (5 * r6);
        d3 += h8 * (5 * r5);
        d3 += h9 * (5 * r4);
        c += d3 >>> 13;
        d3 &= 8191;
        d4 = c;
        d4 += h0 * r4;
        d4 += h1 * r3;
        d4 += h2 * r2;
        d4 += h3 * r1;
        d4 += h4 * r0;
        c = d4 >>> 13;
        d4 &= 8191;
        d4 += h5 * (5 * r9);
        d4 += h6 * (5 * r8);
        d4 += h7 * (5 * r7);
        d4 += h8 * (5 * r6);
        d4 += h9 * (5 * r5);
        c += d4 >>> 13;
        d4 &= 8191;
        d5 = c;
        d5 += h0 * r5;
        d5 += h1 * r4;
        d5 += h2 * r3;
        d5 += h3 * r2;
        d5 += h4 * r1;
        c = d5 >>> 13;
        d5 &= 8191;
        d5 += h5 * r0;
        d5 += h6 * (5 * r9);
        d5 += h7 * (5 * r8);
        d5 += h8 * (5 * r7);
        d5 += h9 * (5 * r6);
        c += d5 >>> 13;
        d5 &= 8191;
        d6 = c;
        d6 += h0 * r6;
        d6 += h1 * r5;
        d6 += h2 * r4;
        d6 += h3 * r3;
        d6 += h4 * r2;
        c = d6 >>> 13;
        d6 &= 8191;
        d6 += h5 * r1;
        d6 += h6 * r0;
        d6 += h7 * (5 * r9);
        d6 += h8 * (5 * r8);
        d6 += h9 * (5 * r7);
        c += d6 >>> 13;
        d6 &= 8191;
        d7 = c;
        d7 += h0 * r7;
        d7 += h1 * r6;
        d7 += h2 * r5;
        d7 += h3 * r4;
        d7 += h4 * r3;
        c = d7 >>> 13;
        d7 &= 8191;
        d7 += h5 * r2;
        d7 += h6 * r1;
        d7 += h7 * r0;
        d7 += h8 * (5 * r9);
        d7 += h9 * (5 * r8);
        c += d7 >>> 13;
        d7 &= 8191;
        d8 = c;
        d8 += h0 * r8;
        d8 += h1 * r7;
        d8 += h2 * r6;
        d8 += h3 * r5;
        d8 += h4 * r4;
        c = d8 >>> 13;
        d8 &= 8191;
        d8 += h5 * r3;
        d8 += h6 * r2;
        d8 += h7 * r1;
        d8 += h8 * r0;
        d8 += h9 * (5 * r9);
        c += d8 >>> 13;
        d8 &= 8191;
        d9 = c;
        d9 += h0 * r9;
        d9 += h1 * r8;
        d9 += h2 * r7;
        d9 += h3 * r6;
        d9 += h4 * r5;
        c = d9 >>> 13;
        d9 &= 8191;
        d9 += h5 * r4;
        d9 += h6 * r3;
        d9 += h7 * r2;
        d9 += h8 * r1;
        d9 += h9 * r0;
        c += d9 >>> 13;
        d9 &= 8191;
        c = (c << 2) + c | 0;
        c = c + d0 | 0;
        d0 = c & 8191;
        c = c >>> 13;
        d1 += c;
        h0 = d0;
        h1 = d1;
        h2 = d2;
        h3 = d3;
        h4 = d4;
        h5 = d5;
        h6 = d6;
        h7 = d7;
        h8 = d8;
        h9 = d9;
        mpos += 16;
        bytes -= 16;
      }
      this.h[0] = h0;
      this.h[1] = h1;
      this.h[2] = h2;
      this.h[3] = h3;
      this.h[4] = h4;
      this.h[5] = h5;
      this.h[6] = h6;
      this.h[7] = h7;
      this.h[8] = h8;
      this.h[9] = h9;
    };
    poly1305.prototype.finish = function(mac, macpos) {
      var g = new Uint16Array(10);
      var c, mask, f, i;
      if (this.leftover) {
        i = this.leftover;
        this.buffer[i++] = 1;
        for (;i < 16; i++)
          this.buffer[i] = 0;
        this.fin = 1;
        this.blocks(this.buffer, 0, 16);
      }
      c = this.h[1] >>> 13;
      this.h[1] &= 8191;
      for (i = 2;i < 10; i++) {
        this.h[i] += c;
        c = this.h[i] >>> 13;
        this.h[i] &= 8191;
      }
      this.h[0] += c * 5;
      c = this.h[0] >>> 13;
      this.h[0] &= 8191;
      this.h[1] += c;
      c = this.h[1] >>> 13;
      this.h[1] &= 8191;
      this.h[2] += c;
      g[0] = this.h[0] + 5;
      c = g[0] >>> 13;
      g[0] &= 8191;
      for (i = 1;i < 10; i++) {
        g[i] = this.h[i] + c;
        c = g[i] >>> 13;
        g[i] &= 8191;
      }
      g[9] -= 1 << 13;
      mask = (c ^ 1) - 1;
      for (i = 0;i < 10; i++)
        g[i] &= mask;
      mask = ~mask;
      for (i = 0;i < 10; i++)
        this.h[i] = this.h[i] & mask | g[i];
      this.h[0] = (this.h[0] | this.h[1] << 13) & 65535;
      this.h[1] = (this.h[1] >>> 3 | this.h[2] << 10) & 65535;
      this.h[2] = (this.h[2] >>> 6 | this.h[3] << 7) & 65535;
      this.h[3] = (this.h[3] >>> 9 | this.h[4] << 4) & 65535;
      this.h[4] = (this.h[4] >>> 12 | this.h[5] << 1 | this.h[6] << 14) & 65535;
      this.h[5] = (this.h[6] >>> 2 | this.h[7] << 11) & 65535;
      this.h[6] = (this.h[7] >>> 5 | this.h[8] << 8) & 65535;
      this.h[7] = (this.h[8] >>> 8 | this.h[9] << 5) & 65535;
      f = this.h[0] + this.pad[0];
      this.h[0] = f & 65535;
      for (i = 1;i < 8; i++) {
        f = (this.h[i] + this.pad[i] | 0) + (f >>> 16) | 0;
        this.h[i] = f & 65535;
      }
      mac[macpos + 0] = this.h[0] >>> 0 & 255;
      mac[macpos + 1] = this.h[0] >>> 8 & 255;
      mac[macpos + 2] = this.h[1] >>> 0 & 255;
      mac[macpos + 3] = this.h[1] >>> 8 & 255;
      mac[macpos + 4] = this.h[2] >>> 0 & 255;
      mac[macpos + 5] = this.h[2] >>> 8 & 255;
      mac[macpos + 6] = this.h[3] >>> 0 & 255;
      mac[macpos + 7] = this.h[3] >>> 8 & 255;
      mac[macpos + 8] = this.h[4] >>> 0 & 255;
      mac[macpos + 9] = this.h[4] >>> 8 & 255;
      mac[macpos + 10] = this.h[5] >>> 0 & 255;
      mac[macpos + 11] = this.h[5] >>> 8 & 255;
      mac[macpos + 12] = this.h[6] >>> 0 & 255;
      mac[macpos + 13] = this.h[6] >>> 8 & 255;
      mac[macpos + 14] = this.h[7] >>> 0 & 255;
      mac[macpos + 15] = this.h[7] >>> 8 & 255;
    };
    poly1305.prototype.update = function(m, mpos, bytes) {
      var i, want;
      if (this.leftover) {
        want = 16 - this.leftover;
        if (want > bytes)
          want = bytes;
        for (i = 0;i < want; i++)
          this.buffer[this.leftover + i] = m[mpos + i];
        bytes -= want;
        mpos += want;
        this.leftover += want;
        if (this.leftover < 16)
          return;
        this.blocks(this.buffer, 0, 16);
        this.leftover = 0;
      }
      if (bytes >= 16) {
        want = bytes - bytes % 16;
        this.blocks(m, mpos, want);
        mpos += want;
        bytes -= want;
      }
      if (bytes) {
        for (i = 0;i < bytes; i++)
          this.buffer[this.leftover + i] = m[mpos + i];
        this.leftover += bytes;
      }
    };
    function crypto_onetimeauth(out, outpos, m, mpos, n, k) {
      var s = new poly1305(k);
      s.update(m, mpos, n);
      s.finish(out, outpos);
      return 0;
    }
    function crypto_onetimeauth_verify(h, hpos, m, mpos, n, k) {
      var x = new Uint8Array(16);
      crypto_onetimeauth(x, 0, m, mpos, n, k);
      return crypto_verify_16(h, hpos, x, 0);
    }
    function crypto_secretbox(c, m, d, n, k) {
      var i;
      if (d < 32)
        return -1;
      crypto_stream_xor(c, 0, m, 0, d, n, k);
      crypto_onetimeauth(c, 16, c, 32, d - 32, c);
      for (i = 0;i < 16; i++)
        c[i] = 0;
      return 0;
    }
    function crypto_secretbox_open(m, c, d, n, k) {
      var i;
      var x = new Uint8Array(32);
      if (d < 32)
        return -1;
      crypto_stream(x, 0, 32, n, k);
      if (crypto_onetimeauth_verify(c, 16, c, 32, d - 32, x) !== 0)
        return -1;
      crypto_stream_xor(m, 0, c, 0, d, n, k);
      for (i = 0;i < 32; i++)
        m[i] = 0;
      return 0;
    }
    function set25519(r, a) {
      var i;
      for (i = 0;i < 16; i++)
        r[i] = a[i] | 0;
    }
    function car25519(o) {
      var i, v, c = 1;
      for (i = 0;i < 16; i++) {
        v = o[i] + c + 65535;
        c = Math.floor(v / 65536);
        o[i] = v - c * 65536;
      }
      o[0] += c - 1 + 37 * (c - 1);
    }
    function sel25519(p, q, b) {
      var t, c = ~(b - 1);
      for (var i = 0;i < 16; i++) {
        t = c & (p[i] ^ q[i]);
        p[i] ^= t;
        q[i] ^= t;
      }
    }
    function pack25519(o, n) {
      var i, j, b;
      var m = gf(), t = gf();
      for (i = 0;i < 16; i++)
        t[i] = n[i];
      car25519(t);
      car25519(t);
      car25519(t);
      for (j = 0;j < 2; j++) {
        m[0] = t[0] - 65517;
        for (i = 1;i < 15; i++) {
          m[i] = t[i] - 65535 - (m[i - 1] >> 16 & 1);
          m[i - 1] &= 65535;
        }
        m[15] = t[15] - 32767 - (m[14] >> 16 & 1);
        b = m[15] >> 16 & 1;
        m[14] &= 65535;
        sel25519(t, m, 1 - b);
      }
      for (i = 0;i < 16; i++) {
        o[2 * i] = t[i] & 255;
        o[2 * i + 1] = t[i] >> 8;
      }
    }
    function neq25519(a, b) {
      var c = new Uint8Array(32), d = new Uint8Array(32);
      pack25519(c, a);
      pack25519(d, b);
      return crypto_verify_32(c, 0, d, 0);
    }
    function par25519(a) {
      var d = new Uint8Array(32);
      pack25519(d, a);
      return d[0] & 1;
    }
    function unpack25519(o, n) {
      var i;
      for (i = 0;i < 16; i++)
        o[i] = n[2 * i] + (n[2 * i + 1] << 8);
      o[15] &= 32767;
    }
    function A(o, a, b) {
      for (var i = 0;i < 16; i++)
        o[i] = a[i] + b[i];
    }
    function Z(o, a, b) {
      for (var i = 0;i < 16; i++)
        o[i] = a[i] - b[i];
    }
    function M(o, a, b) {
      var v, c, t0 = 0, t1 = 0, t2 = 0, t3 = 0, t4 = 0, t5 = 0, t6 = 0, t7 = 0, t8 = 0, t9 = 0, t10 = 0, t11 = 0, t12 = 0, t13 = 0, t14 = 0, t15 = 0, t16 = 0, t17 = 0, t18 = 0, t19 = 0, t20 = 0, t21 = 0, t22 = 0, t23 = 0, t24 = 0, t25 = 0, t26 = 0, t27 = 0, t28 = 0, t29 = 0, t30 = 0, b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3], b4 = b[4], b5 = b[5], b6 = b[6], b7 = b[7], b8 = b[8], b9 = b[9], b10 = b[10], b11 = b[11], b12 = b[12], b13 = b[13], b14 = b[14], b15 = b[15];
      v = a[0];
      t0 += v * b0;
      t1 += v * b1;
      t2 += v * b2;
      t3 += v * b3;
      t4 += v * b4;
      t5 += v * b5;
      t6 += v * b6;
      t7 += v * b7;
      t8 += v * b8;
      t9 += v * b9;
      t10 += v * b10;
      t11 += v * b11;
      t12 += v * b12;
      t13 += v * b13;
      t14 += v * b14;
      t15 += v * b15;
      v = a[1];
      t1 += v * b0;
      t2 += v * b1;
      t3 += v * b2;
      t4 += v * b3;
      t5 += v * b4;
      t6 += v * b5;
      t7 += v * b6;
      t8 += v * b7;
      t9 += v * b8;
      t10 += v * b9;
      t11 += v * b10;
      t12 += v * b11;
      t13 += v * b12;
      t14 += v * b13;
      t15 += v * b14;
      t16 += v * b15;
      v = a[2];
      t2 += v * b0;
      t3 += v * b1;
      t4 += v * b2;
      t5 += v * b3;
      t6 += v * b4;
      t7 += v * b5;
      t8 += v * b6;
      t9 += v * b7;
      t10 += v * b8;
      t11 += v * b9;
      t12 += v * b10;
      t13 += v * b11;
      t14 += v * b12;
      t15 += v * b13;
      t16 += v * b14;
      t17 += v * b15;
      v = a[3];
      t3 += v * b0;
      t4 += v * b1;
      t5 += v * b2;
      t6 += v * b3;
      t7 += v * b4;
      t8 += v * b5;
      t9 += v * b6;
      t10 += v * b7;
      t11 += v * b8;
      t12 += v * b9;
      t13 += v * b10;
      t14 += v * b11;
      t15 += v * b12;
      t16 += v * b13;
      t17 += v * b14;
      t18 += v * b15;
      v = a[4];
      t4 += v * b0;
      t5 += v * b1;
      t6 += v * b2;
      t7 += v * b3;
      t8 += v * b4;
      t9 += v * b5;
      t10 += v * b6;
      t11 += v * b7;
      t12 += v * b8;
      t13 += v * b9;
      t14 += v * b10;
      t15 += v * b11;
      t16 += v * b12;
      t17 += v * b13;
      t18 += v * b14;
      t19 += v * b15;
      v = a[5];
      t5 += v * b0;
      t6 += v * b1;
      t7 += v * b2;
      t8 += v * b3;
      t9 += v * b4;
      t10 += v * b5;
      t11 += v * b6;
      t12 += v * b7;
      t13 += v * b8;
      t14 += v * b9;
      t15 += v * b10;
      t16 += v * b11;
      t17 += v * b12;
      t18 += v * b13;
      t19 += v * b14;
      t20 += v * b15;
      v = a[6];
      t6 += v * b0;
      t7 += v * b1;
      t8 += v * b2;
      t9 += v * b3;
      t10 += v * b4;
      t11 += v * b5;
      t12 += v * b6;
      t13 += v * b7;
      t14 += v * b8;
      t15 += v * b9;
      t16 += v * b10;
      t17 += v * b11;
      t18 += v * b12;
      t19 += v * b13;
      t20 += v * b14;
      t21 += v * b15;
      v = a[7];
      t7 += v * b0;
      t8 += v * b1;
      t9 += v * b2;
      t10 += v * b3;
      t11 += v * b4;
      t12 += v * b5;
      t13 += v * b6;
      t14 += v * b7;
      t15 += v * b8;
      t16 += v * b9;
      t17 += v * b10;
      t18 += v * b11;
      t19 += v * b12;
      t20 += v * b13;
      t21 += v * b14;
      t22 += v * b15;
      v = a[8];
      t8 += v * b0;
      t9 += v * b1;
      t10 += v * b2;
      t11 += v * b3;
      t12 += v * b4;
      t13 += v * b5;
      t14 += v * b6;
      t15 += v * b7;
      t16 += v * b8;
      t17 += v * b9;
      t18 += v * b10;
      t19 += v * b11;
      t20 += v * b12;
      t21 += v * b13;
      t22 += v * b14;
      t23 += v * b15;
      v = a[9];
      t9 += v * b0;
      t10 += v * b1;
      t11 += v * b2;
      t12 += v * b3;
      t13 += v * b4;
      t14 += v * b5;
      t15 += v * b6;
      t16 += v * b7;
      t17 += v * b8;
      t18 += v * b9;
      t19 += v * b10;
      t20 += v * b11;
      t21 += v * b12;
      t22 += v * b13;
      t23 += v * b14;
      t24 += v * b15;
      v = a[10];
      t10 += v * b0;
      t11 += v * b1;
      t12 += v * b2;
      t13 += v * b3;
      t14 += v * b4;
      t15 += v * b5;
      t16 += v * b6;
      t17 += v * b7;
      t18 += v * b8;
      t19 += v * b9;
      t20 += v * b10;
      t21 += v * b11;
      t22 += v * b12;
      t23 += v * b13;
      t24 += v * b14;
      t25 += v * b15;
      v = a[11];
      t11 += v * b0;
      t12 += v * b1;
      t13 += v * b2;
      t14 += v * b3;
      t15 += v * b4;
      t16 += v * b5;
      t17 += v * b6;
      t18 += v * b7;
      t19 += v * b8;
      t20 += v * b9;
      t21 += v * b10;
      t22 += v * b11;
      t23 += v * b12;
      t24 += v * b13;
      t25 += v * b14;
      t26 += v * b15;
      v = a[12];
      t12 += v * b0;
      t13 += v * b1;
      t14 += v * b2;
      t15 += v * b3;
      t16 += v * b4;
      t17 += v * b5;
      t18 += v * b6;
      t19 += v * b7;
      t20 += v * b8;
      t21 += v * b9;
      t22 += v * b10;
      t23 += v * b11;
      t24 += v * b12;
      t25 += v * b13;
      t26 += v * b14;
      t27 += v * b15;
      v = a[13];
      t13 += v * b0;
      t14 += v * b1;
      t15 += v * b2;
      t16 += v * b3;
      t17 += v * b4;
      t18 += v * b5;
      t19 += v * b6;
      t20 += v * b7;
      t21 += v * b8;
      t22 += v * b9;
      t23 += v * b10;
      t24 += v * b11;
      t25 += v * b12;
      t26 += v * b13;
      t27 += v * b14;
      t28 += v * b15;
      v = a[14];
      t14 += v * b0;
      t15 += v * b1;
      t16 += v * b2;
      t17 += v * b3;
      t18 += v * b4;
      t19 += v * b5;
      t20 += v * b6;
      t21 += v * b7;
      t22 += v * b8;
      t23 += v * b9;
      t24 += v * b10;
      t25 += v * b11;
      t26 += v * b12;
      t27 += v * b13;
      t28 += v * b14;
      t29 += v * b15;
      v = a[15];
      t15 += v * b0;
      t16 += v * b1;
      t17 += v * b2;
      t18 += v * b3;
      t19 += v * b4;
      t20 += v * b5;
      t21 += v * b6;
      t22 += v * b7;
      t23 += v * b8;
      t24 += v * b9;
      t25 += v * b10;
      t26 += v * b11;
      t27 += v * b12;
      t28 += v * b13;
      t29 += v * b14;
      t30 += v * b15;
      t0 += 38 * t16;
      t1 += 38 * t17;
      t2 += 38 * t18;
      t3 += 38 * t19;
      t4 += 38 * t20;
      t5 += 38 * t21;
      t6 += 38 * t22;
      t7 += 38 * t23;
      t8 += 38 * t24;
      t9 += 38 * t25;
      t10 += 38 * t26;
      t11 += 38 * t27;
      t12 += 38 * t28;
      t13 += 38 * t29;
      t14 += 38 * t30;
      c = 1;
      v = t0 + c + 65535;
      c = Math.floor(v / 65536);
      t0 = v - c * 65536;
      v = t1 + c + 65535;
      c = Math.floor(v / 65536);
      t1 = v - c * 65536;
      v = t2 + c + 65535;
      c = Math.floor(v / 65536);
      t2 = v - c * 65536;
      v = t3 + c + 65535;
      c = Math.floor(v / 65536);
      t3 = v - c * 65536;
      v = t4 + c + 65535;
      c = Math.floor(v / 65536);
      t4 = v - c * 65536;
      v = t5 + c + 65535;
      c = Math.floor(v / 65536);
      t5 = v - c * 65536;
      v = t6 + c + 65535;
      c = Math.floor(v / 65536);
      t6 = v - c * 65536;
      v = t7 + c + 65535;
      c = Math.floor(v / 65536);
      t7 = v - c * 65536;
      v = t8 + c + 65535;
      c = Math.floor(v / 65536);
      t8 = v - c * 65536;
      v = t9 + c + 65535;
      c = Math.floor(v / 65536);
      t9 = v - c * 65536;
      v = t10 + c + 65535;
      c = Math.floor(v / 65536);
      t10 = v - c * 65536;
      v = t11 + c + 65535;
      c = Math.floor(v / 65536);
      t11 = v - c * 65536;
      v = t12 + c + 65535;
      c = Math.floor(v / 65536);
      t12 = v - c * 65536;
      v = t13 + c + 65535;
      c = Math.floor(v / 65536);
      t13 = v - c * 65536;
      v = t14 + c + 65535;
      c = Math.floor(v / 65536);
      t14 = v - c * 65536;
      v = t15 + c + 65535;
      c = Math.floor(v / 65536);
      t15 = v - c * 65536;
      t0 += c - 1 + 37 * (c - 1);
      c = 1;
      v = t0 + c + 65535;
      c = Math.floor(v / 65536);
      t0 = v - c * 65536;
      v = t1 + c + 65535;
      c = Math.floor(v / 65536);
      t1 = v - c * 65536;
      v = t2 + c + 65535;
      c = Math.floor(v / 65536);
      t2 = v - c * 65536;
      v = t3 + c + 65535;
      c = Math.floor(v / 65536);
      t3 = v - c * 65536;
      v = t4 + c + 65535;
      c = Math.floor(v / 65536);
      t4 = v - c * 65536;
      v = t5 + c + 65535;
      c = Math.floor(v / 65536);
      t5 = v - c * 65536;
      v = t6 + c + 65535;
      c = Math.floor(v / 65536);
      t6 = v - c * 65536;
      v = t7 + c + 65535;
      c = Math.floor(v / 65536);
      t7 = v - c * 65536;
      v = t8 + c + 65535;
      c = Math.floor(v / 65536);
      t8 = v - c * 65536;
      v = t9 + c + 65535;
      c = Math.floor(v / 65536);
      t9 = v - c * 65536;
      v = t10 + c + 65535;
      c = Math.floor(v / 65536);
      t10 = v - c * 65536;
      v = t11 + c + 65535;
      c = Math.floor(v / 65536);
      t11 = v - c * 65536;
      v = t12 + c + 65535;
      c = Math.floor(v / 65536);
      t12 = v - c * 65536;
      v = t13 + c + 65535;
      c = Math.floor(v / 65536);
      t13 = v - c * 65536;
      v = t14 + c + 65535;
      c = Math.floor(v / 65536);
      t14 = v - c * 65536;
      v = t15 + c + 65535;
      c = Math.floor(v / 65536);
      t15 = v - c * 65536;
      t0 += c - 1 + 37 * (c - 1);
      o[0] = t0;
      o[1] = t1;
      o[2] = t2;
      o[3] = t3;
      o[4] = t4;
      o[5] = t5;
      o[6] = t6;
      o[7] = t7;
      o[8] = t8;
      o[9] = t9;
      o[10] = t10;
      o[11] = t11;
      o[12] = t12;
      o[13] = t13;
      o[14] = t14;
      o[15] = t15;
    }
    function S(o, a) {
      M(o, a, a);
    }
    function inv25519(o, i) {
      var c = gf();
      var a;
      for (a = 0;a < 16; a++)
        c[a] = i[a];
      for (a = 253;a >= 0; a--) {
        S(c, c);
        if (a !== 2 && a !== 4)
          M(c, c, i);
      }
      for (a = 0;a < 16; a++)
        o[a] = c[a];
    }
    function pow2523(o, i) {
      var c = gf();
      var a;
      for (a = 0;a < 16; a++)
        c[a] = i[a];
      for (a = 250;a >= 0; a--) {
        S(c, c);
        if (a !== 1)
          M(c, c, i);
      }
      for (a = 0;a < 16; a++)
        o[a] = c[a];
    }
    function crypto_scalarmult(q, n, p) {
      var z = new Uint8Array(32);
      var x = new Float64Array(80), r, i;
      var a = gf(), b = gf(), c = gf(), d = gf(), e = gf(), f = gf();
      for (i = 0;i < 31; i++)
        z[i] = n[i];
      z[31] = n[31] & 127 | 64;
      z[0] &= 248;
      unpack25519(x, p);
      for (i = 0;i < 16; i++) {
        b[i] = x[i];
        d[i] = a[i] = c[i] = 0;
      }
      a[0] = d[0] = 1;
      for (i = 254;i >= 0; --i) {
        r = z[i >>> 3] >>> (i & 7) & 1;
        sel25519(a, b, r);
        sel25519(c, d, r);
        A(e, a, c);
        Z(a, a, c);
        A(c, b, d);
        Z(b, b, d);
        S(d, e);
        S(f, a);
        M(a, c, a);
        M(c, b, e);
        A(e, a, c);
        Z(a, a, c);
        S(b, a);
        Z(c, d, f);
        M(a, c, _121665);
        A(a, a, d);
        M(c, c, a);
        M(a, d, f);
        M(d, b, x);
        S(b, e);
        sel25519(a, b, r);
        sel25519(c, d, r);
      }
      for (i = 0;i < 16; i++) {
        x[i + 16] = a[i];
        x[i + 32] = c[i];
        x[i + 48] = b[i];
        x[i + 64] = d[i];
      }
      var x32 = x.subarray(32);
      var x16 = x.subarray(16);
      inv25519(x32, x32);
      M(x16, x16, x32);
      pack25519(q, x16);
      return 0;
    }
    function crypto_scalarmult_base(q, n) {
      return crypto_scalarmult(q, n, _9);
    }
    function crypto_box_keypair(y, x) {
      randombytes(x, 32);
      return crypto_scalarmult_base(y, x);
    }
    function crypto_box_beforenm(k, y, x) {
      var s = new Uint8Array(32);
      crypto_scalarmult(s, x, y);
      return crypto_core_hsalsa20(k, _0, s, sigma);
    }
    var crypto_box_afternm = crypto_secretbox;
    var crypto_box_open_afternm = crypto_secretbox_open;
    function crypto_box(c, m, d, n, y, x) {
      var k = new Uint8Array(32);
      crypto_box_beforenm(k, y, x);
      return crypto_box_afternm(c, m, d, n, k);
    }
    function crypto_box_open(m, c, d, n, y, x) {
      var k = new Uint8Array(32);
      crypto_box_beforenm(k, y, x);
      return crypto_box_open_afternm(m, c, d, n, k);
    }
    var K = [
      1116352408,
      3609767458,
      1899447441,
      602891725,
      3049323471,
      3964484399,
      3921009573,
      2173295548,
      961987163,
      4081628472,
      1508970993,
      3053834265,
      2453635748,
      2937671579,
      2870763221,
      3664609560,
      3624381080,
      2734883394,
      310598401,
      1164996542,
      607225278,
      1323610764,
      1426881987,
      3590304994,
      1925078388,
      4068182383,
      2162078206,
      991336113,
      2614888103,
      633803317,
      3248222580,
      3479774868,
      3835390401,
      2666613458,
      4022224774,
      944711139,
      264347078,
      2341262773,
      604807628,
      2007800933,
      770255983,
      1495990901,
      1249150122,
      1856431235,
      1555081692,
      3175218132,
      1996064986,
      2198950837,
      2554220882,
      3999719339,
      2821834349,
      766784016,
      2952996808,
      2566594879,
      3210313671,
      3203337956,
      3336571891,
      1034457026,
      3584528711,
      2466948901,
      113926993,
      3758326383,
      338241895,
      168717936,
      666307205,
      1188179964,
      773529912,
      1546045734,
      1294757372,
      1522805485,
      1396182291,
      2643833823,
      1695183700,
      2343527390,
      1986661051,
      1014477480,
      2177026350,
      1206759142,
      2456956037,
      344077627,
      2730485921,
      1290863460,
      2820302411,
      3158454273,
      3259730800,
      3505952657,
      3345764771,
      106217008,
      3516065817,
      3606008344,
      3600352804,
      1432725776,
      4094571909,
      1467031594,
      275423344,
      851169720,
      430227734,
      3100823752,
      506948616,
      1363258195,
      659060556,
      3750685593,
      883997877,
      3785050280,
      958139571,
      3318307427,
      1322822218,
      3812723403,
      1537002063,
      2003034995,
      1747873779,
      3602036899,
      1955562222,
      1575990012,
      2024104815,
      1125592928,
      2227730452,
      2716904306,
      2361852424,
      442776044,
      2428436474,
      593698344,
      2756734187,
      3733110249,
      3204031479,
      2999351573,
      3329325298,
      3815920427,
      3391569614,
      3928383900,
      3515267271,
      566280711,
      3940187606,
      3454069534,
      4118630271,
      4000239992,
      116418474,
      1914138554,
      174292421,
      2731055270,
      289380356,
      3203993006,
      460393269,
      320620315,
      685471733,
      587496836,
      852142971,
      1086792851,
      1017036298,
      365543100,
      1126000580,
      2618297676,
      1288033470,
      3409855158,
      1501505948,
      4234509866,
      1607167915,
      987167468,
      1816402316,
      1246189591
    ];
    function crypto_hashblocks_hl(hh, hl, m, n) {
      var wh = new Int32Array(16), wl = new Int32Array(16), bh0, bh1, bh2, bh3, bh4, bh5, bh6, bh7, bl0, bl1, bl2, bl3, bl4, bl5, bl6, bl7, th, tl, i, j, h, l, a, b, c, d;
      var ah0 = hh[0], ah1 = hh[1], ah2 = hh[2], ah3 = hh[3], ah4 = hh[4], ah5 = hh[5], ah6 = hh[6], ah7 = hh[7], al0 = hl[0], al1 = hl[1], al2 = hl[2], al3 = hl[3], al4 = hl[4], al5 = hl[5], al6 = hl[6], al7 = hl[7];
      var pos = 0;
      while (n >= 128) {
        for (i = 0;i < 16; i++) {
          j = 8 * i + pos;
          wh[i] = m[j + 0] << 24 | m[j + 1] << 16 | m[j + 2] << 8 | m[j + 3];
          wl[i] = m[j + 4] << 24 | m[j + 5] << 16 | m[j + 6] << 8 | m[j + 7];
        }
        for (i = 0;i < 80; i++) {
          bh0 = ah0;
          bh1 = ah1;
          bh2 = ah2;
          bh3 = ah3;
          bh4 = ah4;
          bh5 = ah5;
          bh6 = ah6;
          bh7 = ah7;
          bl0 = al0;
          bl1 = al1;
          bl2 = al2;
          bl3 = al3;
          bl4 = al4;
          bl5 = al5;
          bl6 = al6;
          bl7 = al7;
          h = ah7;
          l = al7;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = (ah4 >>> 14 | al4 << 32 - 14) ^ (ah4 >>> 18 | al4 << 32 - 18) ^ (al4 >>> 41 - 32 | ah4 << 32 - (41 - 32));
          l = (al4 >>> 14 | ah4 << 32 - 14) ^ (al4 >>> 18 | ah4 << 32 - 18) ^ (ah4 >>> 41 - 32 | al4 << 32 - (41 - 32));
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          h = ah4 & ah5 ^ ~ah4 & ah6;
          l = al4 & al5 ^ ~al4 & al6;
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          h = K[i * 2];
          l = K[i * 2 + 1];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          h = wh[i % 16];
          l = wl[i % 16];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          th = c & 65535 | d << 16;
          tl = a & 65535 | b << 16;
          h = th;
          l = tl;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = (ah0 >>> 28 | al0 << 32 - 28) ^ (al0 >>> 34 - 32 | ah0 << 32 - (34 - 32)) ^ (al0 >>> 39 - 32 | ah0 << 32 - (39 - 32));
          l = (al0 >>> 28 | ah0 << 32 - 28) ^ (ah0 >>> 34 - 32 | al0 << 32 - (34 - 32)) ^ (ah0 >>> 39 - 32 | al0 << 32 - (39 - 32));
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          h = ah0 & ah1 ^ ah0 & ah2 ^ ah1 & ah2;
          l = al0 & al1 ^ al0 & al2 ^ al1 & al2;
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          bh7 = c & 65535 | d << 16;
          bl7 = a & 65535 | b << 16;
          h = bh3;
          l = bl3;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = th;
          l = tl;
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          bh3 = c & 65535 | d << 16;
          bl3 = a & 65535 | b << 16;
          ah1 = bh0;
          ah2 = bh1;
          ah3 = bh2;
          ah4 = bh3;
          ah5 = bh4;
          ah6 = bh5;
          ah7 = bh6;
          ah0 = bh7;
          al1 = bl0;
          al2 = bl1;
          al3 = bl2;
          al4 = bl3;
          al5 = bl4;
          al6 = bl5;
          al7 = bl6;
          al0 = bl7;
          if (i % 16 === 15) {
            for (j = 0;j < 16; j++) {
              h = wh[j];
              l = wl[j];
              a = l & 65535;
              b = l >>> 16;
              c = h & 65535;
              d = h >>> 16;
              h = wh[(j + 9) % 16];
              l = wl[(j + 9) % 16];
              a += l & 65535;
              b += l >>> 16;
              c += h & 65535;
              d += h >>> 16;
              th = wh[(j + 1) % 16];
              tl = wl[(j + 1) % 16];
              h = (th >>> 1 | tl << 32 - 1) ^ (th >>> 8 | tl << 32 - 8) ^ th >>> 7;
              l = (tl >>> 1 | th << 32 - 1) ^ (tl >>> 8 | th << 32 - 8) ^ (tl >>> 7 | th << 32 - 7);
              a += l & 65535;
              b += l >>> 16;
              c += h & 65535;
              d += h >>> 16;
              th = wh[(j + 14) % 16];
              tl = wl[(j + 14) % 16];
              h = (th >>> 19 | tl << 32 - 19) ^ (tl >>> 61 - 32 | th << 32 - (61 - 32)) ^ th >>> 6;
              l = (tl >>> 19 | th << 32 - 19) ^ (th >>> 61 - 32 | tl << 32 - (61 - 32)) ^ (tl >>> 6 | th << 32 - 6);
              a += l & 65535;
              b += l >>> 16;
              c += h & 65535;
              d += h >>> 16;
              b += a >>> 16;
              c += b >>> 16;
              d += c >>> 16;
              wh[j] = c & 65535 | d << 16;
              wl[j] = a & 65535 | b << 16;
            }
          }
        }
        h = ah0;
        l = al0;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[0];
        l = hl[0];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[0] = ah0 = c & 65535 | d << 16;
        hl[0] = al0 = a & 65535 | b << 16;
        h = ah1;
        l = al1;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[1];
        l = hl[1];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[1] = ah1 = c & 65535 | d << 16;
        hl[1] = al1 = a & 65535 | b << 16;
        h = ah2;
        l = al2;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[2];
        l = hl[2];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[2] = ah2 = c & 65535 | d << 16;
        hl[2] = al2 = a & 65535 | b << 16;
        h = ah3;
        l = al3;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[3];
        l = hl[3];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[3] = ah3 = c & 65535 | d << 16;
        hl[3] = al3 = a & 65535 | b << 16;
        h = ah4;
        l = al4;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[4];
        l = hl[4];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[4] = ah4 = c & 65535 | d << 16;
        hl[4] = al4 = a & 65535 | b << 16;
        h = ah5;
        l = al5;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[5];
        l = hl[5];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[5] = ah5 = c & 65535 | d << 16;
        hl[5] = al5 = a & 65535 | b << 16;
        h = ah6;
        l = al6;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[6];
        l = hl[6];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[6] = ah6 = c & 65535 | d << 16;
        hl[6] = al6 = a & 65535 | b << 16;
        h = ah7;
        l = al7;
        a = l & 65535;
        b = l >>> 16;
        c = h & 65535;
        d = h >>> 16;
        h = hh[7];
        l = hl[7];
        a += l & 65535;
        b += l >>> 16;
        c += h & 65535;
        d += h >>> 16;
        b += a >>> 16;
        c += b >>> 16;
        d += c >>> 16;
        hh[7] = ah7 = c & 65535 | d << 16;
        hl[7] = al7 = a & 65535 | b << 16;
        pos += 128;
        n -= 128;
      }
      return n;
    }
    function crypto_hash(out, m, n) {
      var hh = new Int32Array(8), hl = new Int32Array(8), x = new Uint8Array(256), i, b = n;
      hh[0] = 1779033703;
      hh[1] = 3144134277;
      hh[2] = 1013904242;
      hh[3] = 2773480762;
      hh[4] = 1359893119;
      hh[5] = 2600822924;
      hh[6] = 528734635;
      hh[7] = 1541459225;
      hl[0] = 4089235720;
      hl[1] = 2227873595;
      hl[2] = 4271175723;
      hl[3] = 1595750129;
      hl[4] = 2917565137;
      hl[5] = 725511199;
      hl[6] = 4215389547;
      hl[7] = 327033209;
      crypto_hashblocks_hl(hh, hl, m, n);
      n %= 128;
      for (i = 0;i < n; i++)
        x[i] = m[b - n + i];
      x[n] = 128;
      n = 256 - 128 * (n < 112 ? 1 : 0);
      x[n - 9] = 0;
      ts64(x, n - 8, b / 536870912 | 0, b << 3);
      crypto_hashblocks_hl(hh, hl, x, n);
      for (i = 0;i < 8; i++)
        ts64(out, 8 * i, hh[i], hl[i]);
      return 0;
    }
    function add(p, q) {
      var a = gf(), b = gf(), c = gf(), d = gf(), e = gf(), f = gf(), g = gf(), h = gf(), t = gf();
      Z(a, p[1], p[0]);
      Z(t, q[1], q[0]);
      M(a, a, t);
      A(b, p[0], p[1]);
      A(t, q[0], q[1]);
      M(b, b, t);
      M(c, p[3], q[3]);
      M(c, c, D2);
      M(d, p[2], q[2]);
      A(d, d, d);
      Z(e, b, a);
      Z(f, d, c);
      A(g, d, c);
      A(h, b, a);
      M(p[0], e, f);
      M(p[1], h, g);
      M(p[2], g, f);
      M(p[3], e, h);
    }
    function cswap(p, q, b) {
      var i;
      for (i = 0;i < 4; i++) {
        sel25519(p[i], q[i], b);
      }
    }
    function pack(r, p) {
      var tx = gf(), ty = gf(), zi = gf();
      inv25519(zi, p[2]);
      M(tx, p[0], zi);
      M(ty, p[1], zi);
      pack25519(r, ty);
      r[31] ^= par25519(tx) << 7;
    }
    function scalarmult(p, q, s) {
      var b, i;
      set25519(p[0], gf0);
      set25519(p[1], gf1);
      set25519(p[2], gf1);
      set25519(p[3], gf0);
      for (i = 255;i >= 0; --i) {
        b = s[i / 8 | 0] >> (i & 7) & 1;
        cswap(p, q, b);
        add(q, p);
        add(p, p);
        cswap(p, q, b);
      }
    }
    function scalarbase(p, s) {
      var q = [gf(), gf(), gf(), gf()];
      set25519(q[0], X);
      set25519(q[1], Y);
      set25519(q[2], gf1);
      M(q[3], X, Y);
      scalarmult(p, q, s);
    }
    function crypto_sign_keypair(pk, sk, seeded) {
      var d = new Uint8Array(64);
      var p = [gf(), gf(), gf(), gf()];
      var i;
      if (!seeded)
        randombytes(sk, 32);
      crypto_hash(d, sk, 32);
      d[0] &= 248;
      d[31] &= 127;
      d[31] |= 64;
      scalarbase(p, d);
      pack(pk, p);
      for (i = 0;i < 32; i++)
        sk[i + 32] = pk[i];
      return 0;
    }
    var L = new Float64Array([237, 211, 245, 92, 26, 99, 18, 88, 214, 156, 247, 162, 222, 249, 222, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16]);
    function modL(r, x) {
      var carry, i, j, k;
      for (i = 63;i >= 32; --i) {
        carry = 0;
        for (j = i - 32, k = i - 12;j < k; ++j) {
          x[j] += carry - 16 * x[i] * L[j - (i - 32)];
          carry = Math.floor((x[j] + 128) / 256);
          x[j] -= carry * 256;
        }
        x[j] += carry;
        x[i] = 0;
      }
      carry = 0;
      for (j = 0;j < 32; j++) {
        x[j] += carry - (x[31] >> 4) * L[j];
        carry = x[j] >> 8;
        x[j] &= 255;
      }
      for (j = 0;j < 32; j++)
        x[j] -= carry * L[j];
      for (i = 0;i < 32; i++) {
        x[i + 1] += x[i] >> 8;
        r[i] = x[i] & 255;
      }
    }
    function reduce(r) {
      var x = new Float64Array(64), i;
      for (i = 0;i < 64; i++)
        x[i] = r[i];
      for (i = 0;i < 64; i++)
        r[i] = 0;
      modL(r, x);
    }
    function crypto_sign(sm, m, n, sk) {
      var d = new Uint8Array(64), h = new Uint8Array(64), r = new Uint8Array(64);
      var i, j, x = new Float64Array(64);
      var p = [gf(), gf(), gf(), gf()];
      crypto_hash(d, sk, 32);
      d[0] &= 248;
      d[31] &= 127;
      d[31] |= 64;
      var smlen = n + 64;
      for (i = 0;i < n; i++)
        sm[64 + i] = m[i];
      for (i = 0;i < 32; i++)
        sm[32 + i] = d[32 + i];
      crypto_hash(r, sm.subarray(32), n + 32);
      reduce(r);
      scalarbase(p, r);
      pack(sm, p);
      for (i = 32;i < 64; i++)
        sm[i] = sk[i];
      crypto_hash(h, sm, n + 64);
      reduce(h);
      for (i = 0;i < 64; i++)
        x[i] = 0;
      for (i = 0;i < 32; i++)
        x[i] = r[i];
      for (i = 0;i < 32; i++) {
        for (j = 0;j < 32; j++) {
          x[i + j] += h[i] * d[j];
        }
      }
      modL(sm.subarray(32), x);
      return smlen;
    }
    function unpackneg(r, p) {
      var t = gf(), chk = gf(), num = gf(), den = gf(), den2 = gf(), den4 = gf(), den6 = gf();
      set25519(r[2], gf1);
      unpack25519(r[1], p);
      S(num, r[1]);
      M(den, num, D);
      Z(num, num, r[2]);
      A(den, r[2], den);
      S(den2, den);
      S(den4, den2);
      M(den6, den4, den2);
      M(t, den6, num);
      M(t, t, den);
      pow2523(t, t);
      M(t, t, num);
      M(t, t, den);
      M(t, t, den);
      M(r[0], t, den);
      S(chk, r[0]);
      M(chk, chk, den);
      if (neq25519(chk, num))
        M(r[0], r[0], I);
      S(chk, r[0]);
      M(chk, chk, den);
      if (neq25519(chk, num))
        return -1;
      if (par25519(r[0]) === p[31] >> 7)
        Z(r[0], gf0, r[0]);
      M(r[3], r[0], r[1]);
      return 0;
    }
    function crypto_sign_open(m, sm, n, pk) {
      var i;
      var t = new Uint8Array(32), h = new Uint8Array(64);
      var p = [gf(), gf(), gf(), gf()], q = [gf(), gf(), gf(), gf()];
      if (n < 64)
        return -1;
      if (unpackneg(q, pk))
        return -1;
      for (i = 0;i < n; i++)
        m[i] = sm[i];
      for (i = 0;i < 32; i++)
        m[i + 32] = pk[i];
      crypto_hash(h, m, n);
      reduce(h);
      scalarmult(p, q, h);
      scalarbase(q, sm.subarray(32));
      add(p, q);
      pack(t, p);
      n -= 64;
      if (crypto_verify_32(sm, 0, t, 0)) {
        for (i = 0;i < n; i++)
          m[i] = 0;
        return -1;
      }
      for (i = 0;i < n; i++)
        m[i] = sm[i + 64];
      return n;
    }
    var crypto_secretbox_KEYBYTES = 32, crypto_secretbox_NONCEBYTES = 24, crypto_secretbox_ZEROBYTES = 32, crypto_secretbox_BOXZEROBYTES = 16, crypto_scalarmult_BYTES = 32, crypto_scalarmult_SCALARBYTES = 32, crypto_box_PUBLICKEYBYTES = 32, crypto_box_SECRETKEYBYTES = 32, crypto_box_BEFORENMBYTES = 32, crypto_box_NONCEBYTES = crypto_secretbox_NONCEBYTES, crypto_box_ZEROBYTES = crypto_secretbox_ZEROBYTES, crypto_box_BOXZEROBYTES = crypto_secretbox_BOXZEROBYTES, crypto_sign_BYTES = 64, crypto_sign_PUBLICKEYBYTES = 32, crypto_sign_SECRETKEYBYTES = 64, crypto_sign_SEEDBYTES = 32, crypto_hash_BYTES = 64;
    nacl.lowlevel = {
      crypto_core_hsalsa20,
      crypto_stream_xor,
      crypto_stream,
      crypto_stream_salsa20_xor,
      crypto_stream_salsa20,
      crypto_onetimeauth,
      crypto_onetimeauth_verify,
      crypto_verify_16,
      crypto_verify_32,
      crypto_secretbox,
      crypto_secretbox_open,
      crypto_scalarmult,
      crypto_scalarmult_base,
      crypto_box_beforenm,
      crypto_box_afternm,
      crypto_box,
      crypto_box_open,
      crypto_box_keypair,
      crypto_hash,
      crypto_sign,
      crypto_sign_keypair,
      crypto_sign_open,
      crypto_secretbox_KEYBYTES,
      crypto_secretbox_NONCEBYTES,
      crypto_secretbox_ZEROBYTES,
      crypto_secretbox_BOXZEROBYTES,
      crypto_scalarmult_BYTES,
      crypto_scalarmult_SCALARBYTES,
      crypto_box_PUBLICKEYBYTES,
      crypto_box_SECRETKEYBYTES,
      crypto_box_BEFORENMBYTES,
      crypto_box_NONCEBYTES,
      crypto_box_ZEROBYTES,
      crypto_box_BOXZEROBYTES,
      crypto_sign_BYTES,
      crypto_sign_PUBLICKEYBYTES,
      crypto_sign_SECRETKEYBYTES,
      crypto_sign_SEEDBYTES,
      crypto_hash_BYTES,
      gf,
      D,
      L,
      pack25519,
      unpack25519,
      M,
      A,
      S,
      Z,
      pow2523,
      add,
      set25519,
      modL,
      scalarmult,
      scalarbase
    };
    function checkLengths(k, n) {
      if (k.length !== crypto_secretbox_KEYBYTES)
        throw new Error("bad key size");
      if (n.length !== crypto_secretbox_NONCEBYTES)
        throw new Error("bad nonce size");
    }
    function checkBoxLengths(pk, sk) {
      if (pk.length !== crypto_box_PUBLICKEYBYTES)
        throw new Error("bad public key size");
      if (sk.length !== crypto_box_SECRETKEYBYTES)
        throw new Error("bad secret key size");
    }
    function checkArrayTypes() {
      for (var i = 0;i < arguments.length; i++) {
        if (!(arguments[i] instanceof Uint8Array))
          throw new TypeError("unexpected type, use Uint8Array");
      }
    }
    function cleanup(arr) {
      for (var i = 0;i < arr.length; i++)
        arr[i] = 0;
    }
    nacl.randomBytes = function(n) {
      var b = new Uint8Array(n);
      randombytes(b, n);
      return b;
    };
    nacl.secretbox = function(msg, nonce, key) {
      checkArrayTypes(msg, nonce, key);
      checkLengths(key, nonce);
      var m = new Uint8Array(crypto_secretbox_ZEROBYTES + msg.length);
      var c = new Uint8Array(m.length);
      for (var i = 0;i < msg.length; i++)
        m[i + crypto_secretbox_ZEROBYTES] = msg[i];
      crypto_secretbox(c, m, m.length, nonce, key);
      return c.subarray(crypto_secretbox_BOXZEROBYTES);
    };
    nacl.secretbox.open = function(box, nonce, key) {
      checkArrayTypes(box, nonce, key);
      checkLengths(key, nonce);
      var c = new Uint8Array(crypto_secretbox_BOXZEROBYTES + box.length);
      var m = new Uint8Array(c.length);
      for (var i = 0;i < box.length; i++)
        c[i + crypto_secretbox_BOXZEROBYTES] = box[i];
      if (c.length < 32)
        return null;
      if (crypto_secretbox_open(m, c, c.length, nonce, key) !== 0)
        return null;
      return m.subarray(crypto_secretbox_ZEROBYTES);
    };
    nacl.secretbox.keyLength = crypto_secretbox_KEYBYTES;
    nacl.secretbox.nonceLength = crypto_secretbox_NONCEBYTES;
    nacl.secretbox.overheadLength = crypto_secretbox_BOXZEROBYTES;
    nacl.scalarMult = function(n, p) {
      checkArrayTypes(n, p);
      if (n.length !== crypto_scalarmult_SCALARBYTES)
        throw new Error("bad n size");
      if (p.length !== crypto_scalarmult_BYTES)
        throw new Error("bad p size");
      var q = new Uint8Array(crypto_scalarmult_BYTES);
      crypto_scalarmult(q, n, p);
      return q;
    };
    nacl.scalarMult.base = function(n) {
      checkArrayTypes(n);
      if (n.length !== crypto_scalarmult_SCALARBYTES)
        throw new Error("bad n size");
      var q = new Uint8Array(crypto_scalarmult_BYTES);
      crypto_scalarmult_base(q, n);
      return q;
    };
    nacl.scalarMult.scalarLength = crypto_scalarmult_SCALARBYTES;
    nacl.scalarMult.groupElementLength = crypto_scalarmult_BYTES;
    nacl.box = function(msg, nonce, publicKey, secretKey) {
      var k = nacl.box.before(publicKey, secretKey);
      return nacl.secretbox(msg, nonce, k);
    };
    nacl.box.before = function(publicKey, secretKey) {
      checkArrayTypes(publicKey, secretKey);
      checkBoxLengths(publicKey, secretKey);
      var k = new Uint8Array(crypto_box_BEFORENMBYTES);
      crypto_box_beforenm(k, publicKey, secretKey);
      return k;
    };
    nacl.box.after = nacl.secretbox;
    nacl.box.open = function(msg, nonce, publicKey, secretKey) {
      var k = nacl.box.before(publicKey, secretKey);
      return nacl.secretbox.open(msg, nonce, k);
    };
    nacl.box.open.after = nacl.secretbox.open;
    nacl.box.keyPair = function() {
      var pk = new Uint8Array(crypto_box_PUBLICKEYBYTES);
      var sk = new Uint8Array(crypto_box_SECRETKEYBYTES);
      crypto_box_keypair(pk, sk);
      return { publicKey: pk, secretKey: sk };
    };
    nacl.box.keyPair.fromSecretKey = function(secretKey) {
      checkArrayTypes(secretKey);
      if (secretKey.length !== crypto_box_SECRETKEYBYTES)
        throw new Error("bad secret key size");
      var pk = new Uint8Array(crypto_box_PUBLICKEYBYTES);
      crypto_scalarmult_base(pk, secretKey);
      return { publicKey: pk, secretKey: new Uint8Array(secretKey) };
    };
    nacl.box.publicKeyLength = crypto_box_PUBLICKEYBYTES;
    nacl.box.secretKeyLength = crypto_box_SECRETKEYBYTES;
    nacl.box.sharedKeyLength = crypto_box_BEFORENMBYTES;
    nacl.box.nonceLength = crypto_box_NONCEBYTES;
    nacl.box.overheadLength = nacl.secretbox.overheadLength;
    nacl.sign = function(msg, secretKey) {
      checkArrayTypes(msg, secretKey);
      if (secretKey.length !== crypto_sign_SECRETKEYBYTES)
        throw new Error("bad secret key size");
      var signedMsg = new Uint8Array(crypto_sign_BYTES + msg.length);
      crypto_sign(signedMsg, msg, msg.length, secretKey);
      return signedMsg;
    };
    nacl.sign.open = function(signedMsg, publicKey) {
      checkArrayTypes(signedMsg, publicKey);
      if (publicKey.length !== crypto_sign_PUBLICKEYBYTES)
        throw new Error("bad public key size");
      var tmp = new Uint8Array(signedMsg.length);
      var mlen = crypto_sign_open(tmp, signedMsg, signedMsg.length, publicKey);
      if (mlen < 0)
        return null;
      var m = new Uint8Array(mlen);
      for (var i = 0;i < m.length; i++)
        m[i] = tmp[i];
      return m;
    };
    nacl.sign.detached = function(msg, secretKey) {
      var signedMsg = nacl.sign(msg, secretKey);
      var sig = new Uint8Array(crypto_sign_BYTES);
      for (var i = 0;i < sig.length; i++)
        sig[i] = signedMsg[i];
      return sig;
    };
    nacl.sign.detached.verify = function(msg, sig, publicKey) {
      checkArrayTypes(msg, sig, publicKey);
      if (sig.length !== crypto_sign_BYTES)
        throw new Error("bad signature size");
      if (publicKey.length !== crypto_sign_PUBLICKEYBYTES)
        throw new Error("bad public key size");
      var sm = new Uint8Array(crypto_sign_BYTES + msg.length);
      var m = new Uint8Array(crypto_sign_BYTES + msg.length);
      var i;
      for (i = 0;i < crypto_sign_BYTES; i++)
        sm[i] = sig[i];
      for (i = 0;i < msg.length; i++)
        sm[i + crypto_sign_BYTES] = msg[i];
      return crypto_sign_open(m, sm, sm.length, publicKey) >= 0;
    };
    nacl.sign.keyPair = function() {
      var pk = new Uint8Array(crypto_sign_PUBLICKEYBYTES);
      var sk = new Uint8Array(crypto_sign_SECRETKEYBYTES);
      crypto_sign_keypair(pk, sk);
      return { publicKey: pk, secretKey: sk };
    };
    nacl.sign.keyPair.fromSecretKey = function(secretKey) {
      checkArrayTypes(secretKey);
      if (secretKey.length !== crypto_sign_SECRETKEYBYTES)
        throw new Error("bad secret key size");
      var pk = new Uint8Array(crypto_sign_PUBLICKEYBYTES);
      for (var i = 0;i < pk.length; i++)
        pk[i] = secretKey[32 + i];
      return { publicKey: pk, secretKey: new Uint8Array(secretKey) };
    };
    nacl.sign.keyPair.fromSeed = function(seed) {
      checkArrayTypes(seed);
      if (seed.length !== crypto_sign_SEEDBYTES)
        throw new Error("bad seed size");
      var pk = new Uint8Array(crypto_sign_PUBLICKEYBYTES);
      var sk = new Uint8Array(crypto_sign_SECRETKEYBYTES);
      for (var i = 0;i < 32; i++)
        sk[i] = seed[i];
      crypto_sign_keypair(pk, sk, true);
      return { publicKey: pk, secretKey: sk };
    };
    nacl.sign.publicKeyLength = crypto_sign_PUBLICKEYBYTES;
    nacl.sign.secretKeyLength = crypto_sign_SECRETKEYBYTES;
    nacl.sign.seedLength = crypto_sign_SEEDBYTES;
    nacl.sign.signatureLength = crypto_sign_BYTES;
    nacl.hash = function(msg) {
      checkArrayTypes(msg);
      var h = new Uint8Array(crypto_hash_BYTES);
      crypto_hash(h, msg, msg.length);
      return h;
    };
    nacl.hash.hashLength = crypto_hash_BYTES;
    nacl.verify = function(x, y) {
      checkArrayTypes(x, y);
      if (x.length === 0 || y.length === 0)
        return false;
      if (x.length !== y.length)
        return false;
      return vn(x, 0, y, 0, x.length) === 0 ? true : false;
    };
    nacl.setPRNG = function(fn) {
      randombytes = fn;
    };
    (function() {
      var crypto2 = typeof self !== "undefined" ? self.crypto || self.msCrypto : null;
      if (crypto2 && crypto2.getRandomValues) {
        var QUOTA = 65536;
        nacl.setPRNG(function(x, n) {
          var i, v = new Uint8Array(n);
          for (i = 0;i < n; i += QUOTA) {
            crypto2.getRandomValues(v.subarray(i, i + Math.min(n - i, QUOTA)));
          }
          for (i = 0;i < n; i++)
            x[i] = v[i];
          cleanup(v);
        });
      } else if (true) {
        crypto2 = __require("crypto");
        if (crypto2 && crypto2.randomBytes) {
          nacl.setPRNG(function(x, n) {
            var i, v = crypto2.randomBytes(n);
            for (i = 0;i < n; i++)
              x[i] = v[i];
            cleanup(v);
          });
        }
      }
    })();
  })(typeof module !== "undefined" && exports ? exports : self.nacl = self.nacl || {});
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/internal/constants.js
var require_constants = __commonJS(function(exports, module) {
  var SEMVER_SPEC_VERSION = "2.0.0";
  var MAX_LENGTH = 256;
  var MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER || 9007199254740991;
  var MAX_SAFE_COMPONENT_LENGTH = 16;
  var MAX_SAFE_BUILD_LENGTH = MAX_LENGTH - 6;
  var WHITESPACE_CHARACTERS = [
    "\t",
    `
`,
    "\v",
    "\f",
    "\r",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    " ",
    "\u2028",
    "\u2029",
    " ",
    " ",
    "　",
    "\uFEFF"
  ];
  var RELEASE_TYPES = [
    "major",
    "premajor",
    "minor",
    "preminor",
    "patch",
    "prepatch",
    "prerelease"
  ];
  module.exports = {
    MAX_LENGTH,
    MAX_SAFE_COMPONENT_LENGTH,
    MAX_SAFE_BUILD_LENGTH,
    MAX_SAFE_INTEGER,
    WHITESPACE_CHARACTERS,
    RELEASE_TYPES,
    SEMVER_SPEC_VERSION,
    FLAG_INCLUDE_PRERELEASE: 1,
    FLAG_LOOSE: 2
  };
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/internal/debug.js
var require_debug = __commonJS(function(exports, module) {
  var debug = typeof process === "object" && process.env && process.env.NODE_DEBUG && /\bsemver\b/i.test(process.env.NODE_DEBUG) ? (...args) => console.error("SEMVER", ...args) : () => {};
  module.exports = debug;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/internal/re.js
var require_re = __commonJS(function(exports, module) {
  var {
    MAX_SAFE_COMPONENT_LENGTH,
    MAX_SAFE_BUILD_LENGTH,
    MAX_LENGTH
  } = require_constants();
  var debug = require_debug();
  exports = module.exports = {};
  var re = exports.re = [];
  var safeRe = exports.safeRe = [];
  var src = exports.src = [];
  var safeSrc = exports.safeSrc = [];
  var t = exports.t = {};
  var R = 0;
  var LETTERDASHNUMBER = "[a-zA-Z0-9-]";
  var safeRegexReplacements = [
    ["\\s", 1],
    ["\\d", MAX_LENGTH],
    [LETTERDASHNUMBER, MAX_SAFE_BUILD_LENGTH]
  ];
  var makeSafeRegex = (value) => {
    for (const [token, max] of safeRegexReplacements) {
      value = value.split(`${token}*`).join(`${token}{0,${max}}`).split(`${token}+`).join(`${token}{1,${max}}`);
    }
    return value;
  };
  var createToken = (name, value, isGlobal) => {
    const safe = makeSafeRegex(value);
    const index = R++;
    debug(name, index, value);
    t[name] = index;
    src[index] = value;
    safeSrc[index] = safe;
    re[index] = new RegExp(value, isGlobal ? "g" : undefined);
    safeRe[index] = new RegExp(safe, isGlobal ? "g" : undefined);
  };
  createToken("NUMERICIDENTIFIER", "0|[1-9]\\d*");
  createToken("NUMERICIDENTIFIERLOOSE", "\\d+");
  createToken("NONNUMERICIDENTIFIER", `\\d*[a-zA-Z-]${LETTERDASHNUMBER}*`);
  createToken("MAINVERSION", `(${src[t.NUMERICIDENTIFIER]})\\.` + `(${src[t.NUMERICIDENTIFIER]})\\.` + `(${src[t.NUMERICIDENTIFIER]})`);
  createToken("MAINVERSIONLOOSE", `(${src[t.NUMERICIDENTIFIERLOOSE]})\\.` + `(${src[t.NUMERICIDENTIFIERLOOSE]})\\.` + `(${src[t.NUMERICIDENTIFIERLOOSE]})`);
  createToken("PRERELEASEIDENTIFIER", `(?:${src[t.NONNUMERICIDENTIFIER]}|${src[t.NUMERICIDENTIFIER]})`);
  createToken("PRERELEASEIDENTIFIERLOOSE", `(?:${src[t.NONNUMERICIDENTIFIER]}|${src[t.NUMERICIDENTIFIERLOOSE]})`);
  createToken("PRERELEASE", `(?:-(${src[t.PRERELEASEIDENTIFIER]}(?:\\.${src[t.PRERELEASEIDENTIFIER]})*))`);
  createToken("PRERELEASELOOSE", `(?:-?(${src[t.PRERELEASEIDENTIFIERLOOSE]}(?:\\.${src[t.PRERELEASEIDENTIFIERLOOSE]})*))`);
  createToken("BUILDIDENTIFIER", `${LETTERDASHNUMBER}+`);
  createToken("BUILD", `(?:\\+(${src[t.BUILDIDENTIFIER]}(?:\\.${src[t.BUILDIDENTIFIER]})*))`);
  createToken("FULLPLAIN", `v?${src[t.MAINVERSION]}${src[t.PRERELEASE]}?${src[t.BUILD]}?`);
  createToken("FULL", `^${src[t.FULLPLAIN]}$`);
  createToken("LOOSEPLAIN", `[v=\\s]*${src[t.MAINVERSIONLOOSE]}${src[t.PRERELEASELOOSE]}?${src[t.BUILD]}?`);
  createToken("LOOSE", `^${src[t.LOOSEPLAIN]}$`);
  createToken("GTLT", "((?:<|>)?=?)");
  createToken("XRANGEIDENTIFIERLOOSE", `${src[t.NUMERICIDENTIFIERLOOSE]}|x|X|\\*`);
  createToken("XRANGEIDENTIFIER", `${src[t.NUMERICIDENTIFIER]}|x|X|\\*`);
  createToken("XRANGEPLAIN", `[v=\\s]*(${src[t.XRANGEIDENTIFIER]})` + `(?:\\.(${src[t.XRANGEIDENTIFIER]})` + `(?:\\.(${src[t.XRANGEIDENTIFIER]})` + `(?:${src[t.PRERELEASE]})?${src[t.BUILD]}?` + `)?)?`);
  createToken("XRANGEPLAINLOOSE", `[v=\\s]*(${src[t.XRANGEIDENTIFIERLOOSE]})` + `(?:\\.(${src[t.XRANGEIDENTIFIERLOOSE]})` + `(?:\\.(${src[t.XRANGEIDENTIFIERLOOSE]})` + `(?:${src[t.PRERELEASELOOSE]})?${src[t.BUILD]}?` + `)?)?`);
  createToken("XRANGE", `^${src[t.GTLT]}\\s*${src[t.XRANGEPLAIN]}$`);
  createToken("XRANGELOOSE", `^${src[t.GTLT]}\\s*${src[t.XRANGEPLAINLOOSE]}$`);
  createToken("COERCEPLAIN", `${"(^|[^\\d])" + "(\\d{1,"}${MAX_SAFE_COMPONENT_LENGTH}})` + `(?:\\.(\\d{1,${MAX_SAFE_COMPONENT_LENGTH}}))?` + `(?:\\.(\\d{1,${MAX_SAFE_COMPONENT_LENGTH}}))?`);
  createToken("COERCE", `${src[t.COERCEPLAIN]}(?:$|[^\\d])`);
  createToken("COERCEFULL", src[t.COERCEPLAIN] + `(?:${src[t.PRERELEASE]})?` + `(?:${src[t.BUILD]})?` + `(?:$|[^\\d])`);
  createToken("COERCERTL", src[t.COERCE], true);
  createToken("COERCERTLFULL", src[t.COERCEFULL], true);
  createToken("LONETILDE", "(?:~>?)");
  createToken("TILDETRIM", `(\\s*)${src[t.LONETILDE]}\\s+`, true);
  exports.tildeTrimReplace = "$1~";
  createToken("TILDE", `^${src[t.LONETILDE]}${src[t.XRANGEPLAIN]}$`);
  createToken("TILDELOOSE", `^${src[t.LONETILDE]}${src[t.XRANGEPLAINLOOSE]}$`);
  createToken("LONECARET", "(?:\\^)");
  createToken("CARETTRIM", `(\\s*)${src[t.LONECARET]}\\s+`, true);
  exports.caretTrimReplace = "$1^";
  createToken("CARET", `^${src[t.LONECARET]}${src[t.XRANGEPLAIN]}$`);
  createToken("CARETLOOSE", `^${src[t.LONECARET]}${src[t.XRANGEPLAINLOOSE]}$`);
  createToken("COMPARATORLOOSE", `^${src[t.GTLT]}\\s*(${src[t.LOOSEPLAIN]})$|^$`);
  createToken("COMPARATOR", `^${src[t.GTLT]}\\s*(${src[t.FULLPLAIN]})$|^$`);
  createToken("COMPARATORTRIM", `(\\s*)${src[t.GTLT]}\\s*(${src[t.LOOSEPLAIN]}|${src[t.XRANGEPLAIN]})`, true);
  exports.comparatorTrimReplace = "$1$2$3";
  createToken("HYPHENRANGE", `^\\s*(${src[t.XRANGEPLAIN]})` + `\\s+-\\s+` + `(${src[t.XRANGEPLAIN]})` + `\\s*$`);
  createToken("HYPHENRANGELOOSE", `^\\s*(${src[t.XRANGEPLAINLOOSE]})` + `\\s+-\\s+` + `(${src[t.XRANGEPLAINLOOSE]})` + `\\s*$`);
  createToken("STAR", "(<|>)?=?\\s*\\*");
  createToken("GTE0", "^\\s*>=\\s*0\\.0\\.0\\s*$");
  createToken("GTE0PRE", "^\\s*>=\\s*0\\.0\\.0-0\\s*$");
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/internal/parse-options.js
var require_parse_options = __commonJS(function(exports, module) {
  var looseOption = Object.freeze({ loose: true });
  var emptyOpts = Object.freeze({});
  var parseOptions = (options) => {
    if (!options) {
      return emptyOpts;
    }
    if (typeof options !== "object") {
      return looseOption;
    }
    return options;
  };
  module.exports = parseOptions;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/internal/identifiers.js
var require_identifiers = __commonJS(function(exports, module) {
  var numeric = /^[0-9]+$/;
  var compareIdentifiers = (a, b) => {
    if (typeof a === "number" && typeof b === "number") {
      return a === b ? 0 : a < b ? -1 : 1;
    }
    const anum = numeric.test(a);
    const bnum = numeric.test(b);
    if (anum && bnum) {
      a = +a;
      b = +b;
    }
    return a === b ? 0 : anum && !bnum ? -1 : bnum && !anum ? 1 : a < b ? -1 : 1;
  };
  var rcompareIdentifiers = (a, b) => compareIdentifiers(b, a);
  module.exports = {
    compareIdentifiers,
    rcompareIdentifiers
  };
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/classes/semver.js
var require_semver = __commonJS(function(exports, module) {
  var debug = require_debug();
  var { MAX_LENGTH, MAX_SAFE_INTEGER } = require_constants();
  var { safeRe: re, t } = require_re();
  var parseOptions = require_parse_options();
  var { compareIdentifiers } = require_identifiers();
  var isPrereleaseIdentifier = (prerelease, identifier) => {
    const identifiers = identifier.split(".");
    if (identifiers.length > prerelease.length) {
      return false;
    }
    for (let i = 0;i < identifiers.length; i++) {
      if (compareIdentifiers(prerelease[i], identifiers[i]) !== 0) {
        return false;
      }
    }
    return true;
  };

  class SemVer {
    constructor(version, options) {
      options = parseOptions(options);
      if (version instanceof SemVer) {
        if (version.loose === !!options.loose && version.includePrerelease === !!options.includePrerelease) {
          return version;
        } else {
          version = version.version;
        }
      } else if (typeof version !== "string") {
        throw new TypeError(`Invalid version. Must be a string. Got type "${typeof version}".`);
      }
      if (version.length > MAX_LENGTH) {
        throw new TypeError(`version is longer than ${MAX_LENGTH} characters`);
      }
      debug("SemVer", version, options);
      this.options = options;
      this.loose = !!options.loose;
      this.includePrerelease = !!options.includePrerelease;
      const m = version.trim().match(options.loose ? re[t.LOOSE] : re[t.FULL]);
      if (!m) {
        throw new TypeError(`Invalid Version: ${version}`);
      }
      this.raw = version;
      this.major = +m[1];
      this.minor = +m[2];
      this.patch = +m[3];
      if (this.major > MAX_SAFE_INTEGER || this.major < 0) {
        throw new TypeError("Invalid major version");
      }
      if (this.minor > MAX_SAFE_INTEGER || this.minor < 0) {
        throw new TypeError("Invalid minor version");
      }
      if (this.patch > MAX_SAFE_INTEGER || this.patch < 0) {
        throw new TypeError("Invalid patch version");
      }
      if (!m[4]) {
        this.prerelease = [];
      } else {
        this.prerelease = m[4].split(".").map((id) => {
          if (/^[0-9]+$/.test(id)) {
            const num = +id;
            if (num >= 0 && num < MAX_SAFE_INTEGER) {
              return num;
            }
          }
          return id;
        });
      }
      this.build = m[5] ? m[5].split(".") : [];
      this.format();
    }
    format() {
      this.version = `${this.major}.${this.minor}.${this.patch}`;
      if (this.prerelease.length) {
        this.version += `-${this.prerelease.join(".")}`;
      }
      return this.version;
    }
    toString() {
      return this.version;
    }
    compare(other) {
      debug("SemVer.compare", this.version, this.options, other);
      if (!(other instanceof SemVer)) {
        if (typeof other === "string" && other === this.version) {
          return 0;
        }
        other = new SemVer(other, this.options);
      }
      if (other.version === this.version) {
        return 0;
      }
      return this.compareMain(other) || this.comparePre(other);
    }
    compareMain(other) {
      if (!(other instanceof SemVer)) {
        other = new SemVer(other, this.options);
      }
      if (this.major < other.major) {
        return -1;
      }
      if (this.major > other.major) {
        return 1;
      }
      if (this.minor < other.minor) {
        return -1;
      }
      if (this.minor > other.minor) {
        return 1;
      }
      if (this.patch < other.patch) {
        return -1;
      }
      if (this.patch > other.patch) {
        return 1;
      }
      return 0;
    }
    comparePre(other) {
      if (!(other instanceof SemVer)) {
        other = new SemVer(other, this.options);
      }
      if (this.prerelease.length && !other.prerelease.length) {
        return -1;
      } else if (!this.prerelease.length && other.prerelease.length) {
        return 1;
      } else if (!this.prerelease.length && !other.prerelease.length) {
        return 0;
      }
      let i = 0;
      do {
        const a = this.prerelease[i];
        const b = other.prerelease[i];
        debug("prerelease compare", i, a, b);
        if (a === undefined && b === undefined) {
          return 0;
        } else if (b === undefined) {
          return 1;
        } else if (a === undefined) {
          return -1;
        } else if (a === b) {
          continue;
        } else {
          return compareIdentifiers(a, b);
        }
      } while (++i);
    }
    compareBuild(other) {
      if (!(other instanceof SemVer)) {
        other = new SemVer(other, this.options);
      }
      let i = 0;
      do {
        const a = this.build[i];
        const b = other.build[i];
        debug("build compare", i, a, b);
        if (a === undefined && b === undefined) {
          return 0;
        } else if (b === undefined) {
          return 1;
        } else if (a === undefined) {
          return -1;
        } else if (a === b) {
          continue;
        } else {
          return compareIdentifiers(a, b);
        }
      } while (++i);
    }
    inc(release, identifier, identifierBase) {
      if (release.startsWith("pre")) {
        if (!identifier && identifierBase === false) {
          throw new Error("invalid increment argument: identifier is empty");
        }
        if (identifier) {
          const match = `-${identifier}`.match(this.options.loose ? re[t.PRERELEASELOOSE] : re[t.PRERELEASE]);
          if (!match || match[1] !== identifier) {
            throw new Error(`invalid identifier: ${identifier}`);
          }
        }
      }
      switch (release) {
        case "premajor":
          this.prerelease.length = 0;
          this.patch = 0;
          this.minor = 0;
          this.major++;
          this.inc("pre", identifier, identifierBase);
          break;
        case "preminor":
          this.prerelease.length = 0;
          this.patch = 0;
          this.minor++;
          this.inc("pre", identifier, identifierBase);
          break;
        case "prepatch":
          this.prerelease.length = 0;
          this.inc("patch", identifier, identifierBase);
          this.inc("pre", identifier, identifierBase);
          break;
        case "prerelease":
          if (this.prerelease.length === 0) {
            this.inc("patch", identifier, identifierBase);
          }
          this.inc("pre", identifier, identifierBase);
          break;
        case "release":
          if (this.prerelease.length === 0) {
            throw new Error(`version ${this.raw} is not a prerelease`);
          }
          this.prerelease.length = 0;
          break;
        case "major":
          if (this.minor !== 0 || this.patch !== 0 || this.prerelease.length === 0) {
            this.major++;
          }
          this.minor = 0;
          this.patch = 0;
          this.prerelease = [];
          break;
        case "minor":
          if (this.patch !== 0 || this.prerelease.length === 0) {
            this.minor++;
          }
          this.patch = 0;
          this.prerelease = [];
          break;
        case "patch":
          if (this.prerelease.length === 0) {
            this.patch++;
          }
          this.prerelease = [];
          break;
        case "pre": {
          const base = Number(identifierBase) ? 1 : 0;
          if (this.prerelease.length === 0) {
            this.prerelease = [base];
          } else {
            let i = this.prerelease.length;
            while (--i >= 0) {
              if (typeof this.prerelease[i] === "number") {
                this.prerelease[i]++;
                i = -2;
              }
            }
            if (i === -1) {
              if (identifier === this.prerelease.join(".") && identifierBase === false) {
                throw new Error("invalid increment argument: identifier already exists");
              }
              this.prerelease.push(base);
            }
          }
          if (identifier) {
            let prerelease = [identifier, base];
            if (identifierBase === false) {
              prerelease = [identifier];
            }
            if (isPrereleaseIdentifier(this.prerelease, identifier)) {
              const prereleaseBase = this.prerelease[identifier.split(".").length];
              if (isNaN(prereleaseBase)) {
                this.prerelease = prerelease;
              }
            } else {
              this.prerelease = prerelease;
            }
          }
          break;
        }
        default:
          throw new Error(`invalid increment argument: ${release}`);
      }
      this.raw = this.format();
      if (this.build.length) {
        this.raw += `+${this.build.join(".")}`;
      }
      return this;
    }
  }
  module.exports = SemVer;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/parse.js
var require_parse = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var parse = (version, options, throwErrors = false) => {
    if (version instanceof SemVer) {
      return version;
    }
    try {
      return new SemVer(version, options);
    } catch (er) {
      if (!throwErrors) {
        return null;
      }
      throw er;
    }
  };
  module.exports = parse;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/valid.js
var require_valid = __commonJS(function(exports, module) {
  var parse = require_parse();
  var valid = (version, options) => {
    const v = parse(version, options);
    return v ? v.version : null;
  };
  module.exports = valid;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/clean.js
var require_clean = __commonJS(function(exports, module) {
  var parse = require_parse();
  var clean = (version, options) => {
    const s = parse(version.trim().replace(/^[=v]+/, ""), options);
    return s ? s.version : null;
  };
  module.exports = clean;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/inc.js
var require_inc = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var inc = (version, release, options, identifier, identifierBase) => {
    if (typeof options === "string") {
      identifierBase = identifier;
      identifier = options;
      options = undefined;
    }
    try {
      return new SemVer(version instanceof SemVer ? version.version : version, options).inc(release, identifier, identifierBase).version;
    } catch (er) {
      return null;
    }
  };
  module.exports = inc;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/diff.js
var require_diff = __commonJS(function(exports, module) {
  var parse = require_parse();
  var diff = (version1, version2) => {
    const v1 = parse(version1, null, true);
    const v2 = parse(version2, null, true);
    const comparison = v1.compare(v2);
    if (comparison === 0) {
      return null;
    }
    const v1Higher = comparison > 0;
    const highVersion = v1Higher ? v1 : v2;
    const lowVersion = v1Higher ? v2 : v1;
    const highHasPre = !!highVersion.prerelease.length;
    const lowHasPre = !!lowVersion.prerelease.length;
    if (lowHasPre && !highHasPre) {
      if (!lowVersion.patch && !lowVersion.minor) {
        return "major";
      }
      if (lowVersion.compareMain(highVersion) === 0) {
        if (lowVersion.minor && !lowVersion.patch) {
          return "minor";
        }
        return "patch";
      }
    }
    const prefix = highHasPre ? "pre" : "";
    if (v1.major !== v2.major) {
      return prefix + "major";
    }
    if (v1.minor !== v2.minor) {
      return prefix + "minor";
    }
    if (v1.patch !== v2.patch) {
      return prefix + "patch";
    }
    return "prerelease";
  };
  module.exports = diff;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/major.js
var require_major = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var major = (a, loose) => new SemVer(a, loose).major;
  module.exports = major;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/minor.js
var require_minor = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var minor = (a, loose) => new SemVer(a, loose).minor;
  module.exports = minor;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/patch.js
var require_patch = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var patch = (a, loose) => new SemVer(a, loose).patch;
  module.exports = patch;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/prerelease.js
var require_prerelease = __commonJS(function(exports, module) {
  var parse = require_parse();
  var prerelease = (version, options) => {
    const parsed = parse(version, options);
    return parsed && parsed.prerelease.length ? parsed.prerelease : null;
  };
  module.exports = prerelease;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/compare.js
var require_compare = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var compare = (a, b, loose) => new SemVer(a, loose).compare(new SemVer(b, loose));
  module.exports = compare;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/rcompare.js
var require_rcompare = __commonJS(function(exports, module) {
  var compare = require_compare();
  var rcompare = (a, b, loose) => compare(b, a, loose);
  module.exports = rcompare;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/compare-loose.js
var require_compare_loose = __commonJS(function(exports, module) {
  var compare = require_compare();
  var compareLoose = (a, b) => compare(a, b, true);
  module.exports = compareLoose;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/compare-build.js
var require_compare_build = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var compareBuild = (a, b, loose) => {
    const versionA = new SemVer(a, loose);
    const versionB = new SemVer(b, loose);
    return versionA.compare(versionB) || versionA.compareBuild(versionB);
  };
  module.exports = compareBuild;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/sort.js
var require_sort = __commonJS(function(exports, module) {
  var compareBuild = require_compare_build();
  var sort = (list, loose) => list.sort((a, b) => compareBuild(a, b, loose));
  module.exports = sort;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/rsort.js
var require_rsort = __commonJS(function(exports, module) {
  var compareBuild = require_compare_build();
  var rsort = (list, loose) => list.sort((a, b) => compareBuild(b, a, loose));
  module.exports = rsort;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/gt.js
var require_gt = __commonJS(function(exports, module) {
  var compare = require_compare();
  var gt = (a, b, loose) => compare(a, b, loose) > 0;
  module.exports = gt;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/lt.js
var require_lt = __commonJS(function(exports, module) {
  var compare = require_compare();
  var lt = (a, b, loose) => compare(a, b, loose) < 0;
  module.exports = lt;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/eq.js
var require_eq = __commonJS(function(exports, module) {
  var compare = require_compare();
  var eq = (a, b, loose) => compare(a, b, loose) === 0;
  module.exports = eq;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/neq.js
var require_neq = __commonJS(function(exports, module) {
  var compare = require_compare();
  var neq = (a, b, loose) => compare(a, b, loose) !== 0;
  module.exports = neq;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/gte.js
var require_gte = __commonJS(function(exports, module) {
  var compare = require_compare();
  var gte = (a, b, loose) => compare(a, b, loose) >= 0;
  module.exports = gte;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/lte.js
var require_lte = __commonJS(function(exports, module) {
  var compare = require_compare();
  var lte = (a, b, loose) => compare(a, b, loose) <= 0;
  module.exports = lte;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/cmp.js
var require_cmp = __commonJS(function(exports, module) {
  var eq = require_eq();
  var neq = require_neq();
  var gt = require_gt();
  var gte = require_gte();
  var lt = require_lt();
  var lte = require_lte();
  var cmp = (a, op, b, loose) => {
    switch (op) {
      case "===":
        if (typeof a === "object") {
          a = a.version;
        }
        if (typeof b === "object") {
          b = b.version;
        }
        return a === b;
      case "!==":
        if (typeof a === "object") {
          a = a.version;
        }
        if (typeof b === "object") {
          b = b.version;
        }
        return a !== b;
      case "":
      case "=":
      case "==":
        return eq(a, b, loose);
      case "!=":
        return neq(a, b, loose);
      case ">":
        return gt(a, b, loose);
      case ">=":
        return gte(a, b, loose);
      case "<":
        return lt(a, b, loose);
      case "<=":
        return lte(a, b, loose);
      default:
        throw new TypeError(`Invalid operator: ${op}`);
    }
  };
  module.exports = cmp;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/coerce.js
var require_coerce = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var parse = require_parse();
  var { safeRe: re, t } = require_re();
  var coerce = (version, options) => {
    if (version instanceof SemVer) {
      return version;
    }
    if (typeof version === "number") {
      version = String(version);
    }
    if (typeof version !== "string") {
      return null;
    }
    options = options || {};
    let match = null;
    if (!options.rtl) {
      match = version.match(options.includePrerelease ? re[t.COERCEFULL] : re[t.COERCE]);
    } else {
      const coerceRtlRegex = options.includePrerelease ? re[t.COERCERTLFULL] : re[t.COERCERTL];
      let next;
      while ((next = coerceRtlRegex.exec(version)) && (!match || match.index + match[0].length !== version.length)) {
        if (!match || next.index + next[0].length !== match.index + match[0].length) {
          match = next;
        }
        coerceRtlRegex.lastIndex = next.index + next[1].length + next[2].length;
      }
      coerceRtlRegex.lastIndex = -1;
    }
    if (match === null) {
      return null;
    }
    const major = match[2];
    const minor = match[3] || "0";
    const patch = match[4] || "0";
    const prerelease = options.includePrerelease && match[5] ? `-${match[5]}` : "";
    const build = options.includePrerelease && match[6] ? `+${match[6]}` : "";
    return parse(`${major}.${minor}.${patch}${prerelease}${build}`, options);
  };
  module.exports = coerce;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/truncate.js
var require_truncate = __commonJS(function(exports, module) {
  var parse = require_parse();
  var constants = require_constants();
  var SemVer = require_semver();
  var truncate = (version, truncation, options) => {
    if (!constants.RELEASE_TYPES.includes(truncation)) {
      return null;
    }
    const clonedVersion = cloneInputVersion(version, options);
    return clonedVersion && doTruncation(clonedVersion, truncation);
  };
  var cloneInputVersion = (version, options) => {
    const versionStringToParse = version instanceof SemVer ? version.version : version;
    return parse(versionStringToParse, options);
  };
  var doTruncation = (version, truncation) => {
    if (isPrerelease(truncation)) {
      return version.version;
    }
    version.prerelease = [];
    switch (truncation) {
      case "major":
        version.minor = 0;
        version.patch = 0;
        break;
      case "minor":
        version.patch = 0;
        break;
    }
    return version.format();
  };
  var isPrerelease = (type) => {
    return type.startsWith("pre");
  };
  module.exports = truncate;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/internal/lrucache.js
var require_lrucache = __commonJS(function(exports, module) {
  class LRUCache {
    constructor() {
      this.max = 1000;
      this.map = new Map;
    }
    get(key) {
      const value = this.map.get(key);
      if (value === undefined) {
        return;
      } else {
        this.map.delete(key);
        this.map.set(key, value);
        return value;
      }
    }
    delete(key) {
      return this.map.delete(key);
    }
    set(key, value) {
      const deleted = this.delete(key);
      if (!deleted && value !== undefined) {
        if (this.map.size >= this.max) {
          const firstKey = this.map.keys().next().value;
          this.delete(firstKey);
        }
        this.map.set(key, value);
      }
      return this;
    }
  }
  module.exports = LRUCache;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/internal/trim-comparator-whitespace.js
var require_trim_comparator_whitespace = __commonJS(function(exports, module) {
  var {
    MAX_LENGTH,
    MAX_SAFE_BUILD_LENGTH,
    WHITESPACE_CHARACTERS
  } = require_constants();
  var whitespace = new Uint8Array(65536);
  for (const char of WHITESPACE_CHARACTERS) {
    whitespace[char.charCodeAt(0)] = 1;
  }
  var isWhitespace = (char) => char !== undefined && whitespace[char.charCodeAt(0)] === 1;
  var isVersionPrefix = (char) => char === "v" || char === "=" || isWhitespace(char);
  var isDigit = (char) => char !== undefined && char >= "0" && char <= "9";
  var isLetter = (char) => char !== undefined && (char >= "a" && char <= "z" || char >= "A" && char <= "Z");
  var isIdentifierCharacter = (char) => isDigit(char) || isLetter(char) || char === "-";
  var isVersionStart = (char) => isDigit(char) || char === "x" || char === "X" || char === "*";
  var findDigitsEndIndex = (range, start, limit, digitRuns) => {
    if (!isDigit(range[start])) {
      return start;
    }
    if (start >= digitRuns.start && start < digitRuns.end) {
      return Math.min(start + limit, digitRuns.end);
    }
    if (start >= digitRuns.previousStart && start < digitRuns.previousEnd) {
      return Math.min(start + limit, digitRuns.previousEnd);
    }
    let end = start + 1;
    while (isDigit(range[end])) {
      end++;
    }
    digitRuns.previousStart = digitRuns.start;
    digitRuns.previousEnd = digitRuns.end;
    digitRuns.start = start;
    digitRuns.end = end;
    return Math.min(start + limit, end);
  };
  var findVersionNumberEndIndex = (range, start, loose, digitRuns) => {
    if (!loose && range[start] === "0") {
      return start + 1;
    }
    return findDigitsEndIndex(range, start, loose ? MAX_LENGTH : MAX_LENGTH + 1, digitRuns);
  };
  var findPrereleaseIdentifierEndIndex = (range, start, loose, digitRuns) => {
    const digitsEnd = findDigitsEndIndex(range, start, MAX_LENGTH, digitRuns);
    if (isLetter(range[digitsEnd]) || range[digitsEnd] === "-") {
      let end = digitsEnd + 1;
      const limit = end + MAX_SAFE_BUILD_LENGTH;
      while (end < limit && isIdentifierCharacter(range[end])) {
        end++;
      }
      return end;
    }
    return findVersionNumberEndIndex(range, start, loose, digitRuns);
  };
  var findPrereleaseEndIndex = (range, start, loose, digitRuns) => {
    const hyphen = range[start] === "-";
    if (!loose && !hyphen) {
      return start;
    }
    const identifierStart = start + (hyphen ? 1 : 0);
    let end = findPrereleaseIdentifierEndIndex(range, identifierStart, loose, digitRuns);
    if (end === identifierStart) {
      if (!loose || !hyphen) {
        return start;
      }
      end = findPrereleaseIdentifierEndIndex(range, start, loose, digitRuns);
    }
    while (range[end] === ".") {
      const next = findPrereleaseIdentifierEndIndex(range, end + 1, loose, digitRuns);
      if (next === end + 1) {
        break;
      }
      end = next;
    }
    return end;
  };
  var findBuildIdentifierEndIndex = (range, start) => {
    let end = start;
    while (end - start < MAX_SAFE_BUILD_LENGTH && isIdentifierCharacter(range[end])) {
      end++;
    }
    return end;
  };
  var findBuildEndIndex = (range, start) => {
    if (range[start] !== "+") {
      return start;
    }
    let end = findBuildIdentifierEndIndex(range, start + 1);
    if (end === start + 1) {
      return start;
    }
    while (range[end] === ".") {
      const next = findBuildIdentifierEndIndex(range, end + 1);
      if (next === end + 1) {
        break;
      }
      end = next;
    }
    return end;
  };
  var findLooseFullVersionEndIndex = (range, start, digitRuns) => {
    let end = start;
    for (let component = 0;component < 3; component++) {
      const next = findVersionNumberEndIndex(range, end, true, digitRuns);
      if (next === end) {
        return start;
      }
      end = next;
      if (component < 2) {
        if (range[end] !== ".") {
          return start;
        }
        end++;
      }
    }
    const prereleaseEnd = findPrereleaseEndIndex(range, end, true, digitRuns);
    return findBuildEndIndex(range, prereleaseEnd);
  };
  var findPartialVersionComponentEndIndex = (range, start, digitRuns) => {
    if (isDigit(range[start])) {
      return findVersionNumberEndIndex(range, start, false, digitRuns);
    }
    return isVersionStart(range[start]) ? start + 1 : start;
  };
  var findPartialVersionEndIndex = (range, start, digitRuns) => {
    let end = findPartialVersionComponentEndIndex(range, start, digitRuns);
    for (let component = 0;component < 2; component++) {
      if (range[end] !== ".") {
        return end;
      }
      const next = findPartialVersionComponentEndIndex(range, end + 1, digitRuns);
      if (next === end + 1) {
        return end;
      }
      end = next;
    }
    const prereleaseEnd = findPrereleaseEndIndex(range, end, false, digitRuns);
    return findBuildEndIndex(range, prereleaseEnd);
  };
  var findVersionEndIndex = (range, start, digitRuns) => {
    const fullVersionEnd = findLooseFullVersionEndIndex(range, start, digitRuns);
    return fullVersionEnd !== start ? fullVersionEnd : findPartialVersionEndIndex(range, start, digitRuns);
  };
  var findRemovableWhitespaceIndex = (range, matchStart) => {
    let position = matchStart;
    if (isWhitespace(range[position])) {
      position++;
    }
    if (range[position] === "<" || range[position] === ">") {
      position++;
    }
    if (range[position] === "=") {
      position++;
    }
    return isWhitespace(range[position]) ? position : -1;
  };
  var trimComparatorWhitespace = (range) => {
    let result = "";
    let copyFrom = 0;
    let cursor = 0;
    const digitRuns = { start: -1, end: -1, previousStart: -1, previousEnd: -1 };
    while (cursor < range.length) {
      const matchStart = cursor;
      if (range[cursor] === "<" || range[cursor] === ">") {
        cursor++;
      } else if (!isVersionPrefix(range[cursor]) && !isVersionStart(range[cursor])) {
        cursor++;
        continue;
      }
      while (cursor < range.length && isVersionPrefix(range[cursor])) {
        cursor++;
      }
      if (!isVersionStart(range[cursor])) {
        continue;
      }
      const whitespacePosition = findRemovableWhitespaceIndex(range, matchStart);
      if (whitespacePosition !== -1) {
        result += range.slice(copyFrom, whitespacePosition);
        copyFrom = whitespacePosition + 1;
      }
      cursor = findVersionEndIndex(range, cursor, digitRuns);
    }
    return result + range.slice(copyFrom);
  };
  module.exports = trimComparatorWhitespace;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/classes/range.js
var require_range = __commonJS(function(exports, module) {
  var SPACE_CHARACTERS = /\s+/g;

  class Range {
    constructor(range, options) {
      options = parseOptions(options);
      if (range instanceof Range) {
        if (range.loose === !!options.loose && range.includePrerelease === !!options.includePrerelease) {
          return range;
        } else {
          return new Range(range.raw, options);
        }
      }
      if (range instanceof Comparator) {
        this.raw = range.value;
        this.set = [[range]];
        this.formatted = undefined;
        return this;
      }
      this.options = options;
      this.loose = !!options.loose;
      this.includePrerelease = !!options.includePrerelease;
      this.raw = range.trim().replace(SPACE_CHARACTERS, " ");
      this.set = this.raw.split("||").map((r) => this.parseRange(r.trim())).filter((c) => c.length);
      if (!this.set.length) {
        throw new TypeError(`Invalid SemVer Range: ${this.raw}`);
      }
      if (this.set.length > 1) {
        const first = this.set[0];
        this.set = this.set.filter((c) => !isNullSet(c[0]));
        if (this.set.length === 0) {
          this.set = [first];
        } else if (this.set.length > 1) {
          for (const c of this.set) {
            if (c.length === 1 && isAny(c[0])) {
              this.set = [c];
              break;
            }
          }
        }
      }
      this.formatted = undefined;
    }
    get range() {
      if (this.formatted === undefined) {
        this.formatted = "";
        for (let i = 0;i < this.set.length; i++) {
          if (i > 0) {
            this.formatted += "||";
          }
          const comps = this.set[i];
          for (let k = 0;k < comps.length; k++) {
            if (k > 0) {
              this.formatted += " ";
            }
            this.formatted += comps[k].toString().trim();
          }
        }
      }
      return this.formatted;
    }
    format() {
      return this.range;
    }
    toString() {
      return this.range;
    }
    parseRange(range) {
      range = range.replace(BUILDSTRIPRE, "");
      const memoOpts = (this.options.includePrerelease && FLAG_INCLUDE_PRERELEASE) | (this.options.loose && FLAG_LOOSE);
      const memoKey = memoOpts + ":" + range;
      const cached = cache.get(memoKey);
      if (cached) {
        return cached;
      }
      const loose = this.options.loose;
      const hr = loose ? re[t.HYPHENRANGELOOSE] : re[t.HYPHENRANGE];
      range = range.replace(hr, hyphenReplace(this.options.includePrerelease));
      debug("hyphen replace", range);
      range = trimComparatorWhitespace(range);
      debug("comparator trim", range);
      range = range.replace(re[t.TILDETRIM], tildeTrimReplace);
      debug("tilde trim", range);
      range = range.replace(re[t.CARETTRIM], caretTrimReplace);
      debug("caret trim", range);
      let rangeList = range.split(" ").map((comp) => parseComparator(comp, this.options)).join(" ").split(/\s+/).map((comp) => replaceGTE0(comp, this.options));
      if (loose) {
        rangeList = rangeList.filter((comp) => {
          debug("loose invalid filter", comp, this.options);
          return !!comp.match(re[t.COMPARATORLOOSE]);
        });
      }
      debug("range list", rangeList);
      const rangeMap = new Map;
      const comparators = rangeList.map((comp) => new Comparator(comp, this.options));
      for (const comp of comparators) {
        if (isNullSet(comp)) {
          return [comp];
        }
        rangeMap.set(comp.value, comp);
      }
      if (rangeMap.size > 1 && rangeMap.has("")) {
        rangeMap.delete("");
      }
      const result = [...rangeMap.values()];
      cache.set(memoKey, result);
      return result;
    }
    intersects(range, options) {
      if (!(range instanceof Range)) {
        throw new TypeError("a Range is required");
      }
      return this.set.some((thisComparators) => {
        return isSatisfiable(thisComparators, options) && range.set.some((rangeComparators) => {
          return isSatisfiable(rangeComparators, options) && thisComparators.every((thisComparator) => {
            return rangeComparators.every((rangeComparator) => {
              return thisComparator.intersects(rangeComparator, options);
            });
          });
        });
      });
    }
    test(version) {
      if (!version) {
        return false;
      }
      if (typeof version === "string") {
        try {
          version = new SemVer(version, this.options);
        } catch (er) {
          return false;
        }
      }
      for (let i = 0;i < this.set.length; i++) {
        if (testSet(this.set[i], version, this.options)) {
          return true;
        }
      }
      return false;
    }
  }
  module.exports = Range;
  var LRU = require_lrucache();
  var cache = new LRU;
  var parseOptions = require_parse_options();
  var Comparator = require_comparator();
  var debug = require_debug();
  var SemVer = require_semver();
  var trimComparatorWhitespace = require_trim_comparator_whitespace();
  var {
    safeRe: re,
    src,
    t,
    tildeTrimReplace,
    caretTrimReplace
  } = require_re();
  var { FLAG_INCLUDE_PRERELEASE, FLAG_LOOSE } = require_constants();
  var BUILDSTRIPRE = new RegExp(src[t.BUILD], "g");
  var isNullSet = (c) => c.value === "<0.0.0-0";
  var isAny = (c) => c.value === "";
  var isSatisfiable = (comparators, options) => {
    let result = true;
    const remainingComparators = comparators.slice();
    let testComparator = remainingComparators.pop();
    while (result && remainingComparators.length) {
      result = remainingComparators.every((otherComparator) => {
        return testComparator.intersects(otherComparator, options);
      });
      testComparator = remainingComparators.pop();
    }
    return result;
  };
  var parseComparator = (comp, options) => {
    comp = comp.replace(re[t.BUILD], "");
    debug("comp", comp, options);
    comp = replaceCarets(comp, options);
    debug("caret", comp);
    comp = replaceTildes(comp, options);
    debug("tildes", comp);
    comp = replaceXRanges(comp, options);
    debug("xrange", comp);
    comp = replaceStars(comp, options);
    debug("stars", comp);
    return comp;
  };
  var isX = (id) => !id || id.toLowerCase() === "x" || id === "*";
  var invalidXRangeOrder = (M, m, p) => isX(M) && !isX(m) || isX(m) && p && !isX(p);
  var replaceTildes = (comp, options) => {
    return comp.trim().split(/\s+/).map((c) => replaceTilde(c, options)).join(" ");
  };
  var replaceTilde = (comp, options) => {
    const r = options.loose ? re[t.TILDELOOSE] : re[t.TILDE];
    const z = options.includePrerelease ? "-0" : "";
    return comp.replace(r, (_, M, m, p, pr) => {
      debug("tilde", comp, _, M, m, p, pr);
      let ret;
      if (isX(M)) {
        ret = "";
      } else if (isX(m)) {
        ret = `>=${M}.0.0${z} <${+M + 1}.0.0-0`;
      } else if (isX(p)) {
        ret = `>=${M}.${m}.0${z} <${M}.${+m + 1}.0-0`;
      } else if (pr) {
        debug("replaceTilde pr", pr);
        ret = `>=${M}.${m}.${p}-${pr} <${M}.${+m + 1}.0-0`;
      } else {
        ret = `>=${M}.${m}.${p} <${M}.${+m + 1}.0-0`;
      }
      debug("tilde return", ret);
      return ret;
    });
  };
  var replaceCarets = (comp, options) => {
    return comp.trim().split(/\s+/).map((c) => replaceCaret(c, options)).join(" ");
  };
  var replaceCaret = (comp, options) => {
    debug("caret", comp, options);
    const r = options.loose ? re[t.CARETLOOSE] : re[t.CARET];
    const z = options.includePrerelease ? "-0" : "";
    return comp.replace(r, (_, M, m, p, pr) => {
      debug("caret", comp, _, M, m, p, pr);
      let ret;
      if (isX(M)) {
        ret = "";
      } else if (isX(m)) {
        ret = `>=${M}.0.0${z} <${+M + 1}.0.0-0`;
      } else if (isX(p)) {
        if (M === "0") {
          ret = `>=${M}.${m}.0${z} <${M}.${+m + 1}.0-0`;
        } else {
          ret = `>=${M}.${m}.0${z} <${+M + 1}.0.0-0`;
        }
      } else if (pr) {
        debug("replaceCaret pr", pr);
        if (M === "0") {
          if (m === "0") {
            ret = `>=${M}.${m}.${p}-${pr} <${M}.${m}.${+p + 1}-0`;
          } else {
            ret = `>=${M}.${m}.${p}-${pr} <${M}.${+m + 1}.0-0`;
          }
        } else {
          ret = `>=${M}.${m}.${p}-${pr} <${+M + 1}.0.0-0`;
        }
      } else {
        debug("no pr");
        if (M === "0") {
          if (m === "0") {
            ret = `>=${M}.${m}.${p} <${M}.${m}.${+p + 1}-0`;
          } else {
            ret = `>=${M}.${m}.${p} <${M}.${+m + 1}.0-0`;
          }
        } else {
          ret = `>=${M}.${m}.${p} <${+M + 1}.0.0-0`;
        }
      }
      debug("caret return", ret);
      return ret;
    });
  };
  var replaceXRanges = (comp, options) => {
    debug("replaceXRanges", comp, options);
    return comp.split(/\s+/).map((c) => replaceXRange(c, options)).join(" ");
  };
  var replaceXRange = (comp, options) => {
    comp = comp.trim();
    const r = options.loose ? re[t.XRANGELOOSE] : re[t.XRANGE];
    return comp.replace(r, (ret, gtlt, M, m, p, pr) => {
      debug("xRange", comp, ret, gtlt, M, m, p, pr);
      if (invalidXRangeOrder(M, m, p)) {
        return comp;
      }
      const xM = isX(M);
      const xm = xM || isX(m);
      const xp = xm || isX(p);
      const anyX = xp;
      if (gtlt === "=" && anyX) {
        gtlt = "";
      }
      pr = options.includePrerelease ? "-0" : "";
      if (xM) {
        if (gtlt === ">" || gtlt === "<") {
          ret = "<0.0.0-0";
        } else {
          ret = "*";
        }
      } else if (gtlt && anyX) {
        if (xm) {
          m = 0;
        }
        p = 0;
        if (gtlt === ">") {
          gtlt = ">=";
          if (xm) {
            M = +M + 1;
            m = 0;
            p = 0;
          } else {
            m = +m + 1;
            p = 0;
          }
        } else if (gtlt === "<=") {
          gtlt = "<";
          if (xm) {
            M = +M + 1;
          } else {
            m = +m + 1;
          }
        }
        if (gtlt === "<") {
          pr = "-0";
        }
        ret = `${gtlt + M}.${m}.${p}${pr}`;
      } else if (xm) {
        ret = `>=${M}.0.0${pr} <${+M + 1}.0.0-0`;
      } else if (xp) {
        ret = `>=${M}.${m}.0${pr} <${M}.${+m + 1}.0-0`;
      }
      debug("xRange return", ret);
      return ret;
    });
  };
  var replaceStars = (comp, options) => {
    debug("replaceStars", comp, options);
    return comp.trim().replace(re[t.STAR], "");
  };
  var replaceGTE0 = (comp, options) => {
    debug("replaceGTE0", comp, options);
    return comp.trim().replace(re[options.includePrerelease ? t.GTE0PRE : t.GTE0], "");
  };
  var hyphenReplace = (incPr) => ($0, from, fM, fm, fp, fpr, fb, to, tM, tm, tp, tpr) => {
    if (isX(fM)) {
      from = "";
    } else if (isX(fm)) {
      from = `>=${fM}.0.0${incPr ? "-0" : ""}`;
    } else if (isX(fp)) {
      from = `>=${fM}.${fm}.0${incPr ? "-0" : ""}`;
    } else if (fpr) {
      from = `>=${from}`;
    } else {
      from = `>=${from}${incPr ? "-0" : ""}`;
    }
    if (isX(tM)) {
      to = "";
    } else if (isX(tm)) {
      to = `<${+tM + 1}.0.0-0`;
    } else if (isX(tp)) {
      to = `<${tM}.${+tm + 1}.0-0`;
    } else if (tpr) {
      to = `<=${tM}.${tm}.${tp}-${tpr}`;
    } else if (incPr) {
      to = `<${tM}.${tm}.${+tp + 1}-0`;
    } else {
      to = `<=${to}`;
    }
    return `${from} ${to}`.trim();
  };
  var testSet = (set, version, options) => {
    for (let i = 0;i < set.length; i++) {
      if (!set[i].test(version)) {
        return false;
      }
    }
    if (version.prerelease.length && !options.includePrerelease) {
      for (let i = 0;i < set.length; i++) {
        debug(set[i].semver);
        if (set[i].semver === Comparator.ANY) {
          continue;
        }
        if (set[i].semver.prerelease.length > 0) {
          const allowed = set[i].semver;
          if (allowed.major === version.major && allowed.minor === version.minor && allowed.patch === version.patch) {
            return true;
          }
        }
      }
      return false;
    }
    return true;
  };
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/classes/comparator.js
var require_comparator = __commonJS(function(exports, module) {
  var ANY = Symbol("SemVer ANY");

  class Comparator {
    static get ANY() {
      return ANY;
    }
    constructor(comp, options) {
      options = parseOptions(options);
      if (comp instanceof Comparator) {
        if (comp.loose === !!options.loose) {
          return comp;
        } else {
          comp = comp.value;
        }
      }
      comp = comp.trim().split(/\s+/).join(" ");
      debug("comparator", comp, options);
      this.options = options;
      this.loose = !!options.loose;
      this.parse(comp);
      if (this.semver === ANY) {
        this.value = "";
      } else {
        this.value = this.operator + this.semver.version;
      }
      debug("comp", this);
    }
    parse(comp) {
      const r = this.options.loose ? re[t.COMPARATORLOOSE] : re[t.COMPARATOR];
      const m = comp.match(r);
      if (!m) {
        throw new TypeError(`Invalid comparator: ${comp}`);
      }
      this.operator = m[1] !== undefined ? m[1] : "";
      if (this.operator === "=") {
        this.operator = "";
      }
      if (!m[2]) {
        this.semver = ANY;
      } else {
        this.semver = new SemVer(m[2], this.options.loose);
      }
    }
    toString() {
      return this.value;
    }
    test(version) {
      debug("Comparator.test", version, this.options.loose);
      if (this.semver === ANY || version === ANY) {
        return true;
      }
      if (typeof version === "string") {
        try {
          version = new SemVer(version, this.options);
        } catch (er) {
          return false;
        }
      }
      return cmp(version, this.operator, this.semver, this.options);
    }
    intersects(comp, options) {
      if (!(comp instanceof Comparator)) {
        throw new TypeError("a Comparator is required");
      }
      if (this.operator === "") {
        if (this.value === "") {
          return true;
        }
        return new Range(comp.value, options).test(this.value);
      } else if (comp.operator === "") {
        if (comp.value === "") {
          return true;
        }
        return new Range(this.value, options).test(comp.semver);
      }
      options = parseOptions(options);
      if (options.includePrerelease && (this.value === "<0.0.0-0" || comp.value === "<0.0.0-0")) {
        return false;
      }
      if (!options.includePrerelease && (this.value.startsWith("<0.0.0") || comp.value.startsWith("<0.0.0"))) {
        return false;
      }
      if (this.operator.startsWith(">") && comp.operator.startsWith(">")) {
        return true;
      }
      if (this.operator.startsWith("<") && comp.operator.startsWith("<")) {
        return true;
      }
      if (this.semver.version === comp.semver.version && this.operator.includes("=") && comp.operator.includes("=")) {
        return true;
      }
      if (cmp(this.semver, "<", comp.semver, options) && this.operator.startsWith(">") && comp.operator.startsWith("<")) {
        return true;
      }
      if (cmp(this.semver, ">", comp.semver, options) && this.operator.startsWith("<") && comp.operator.startsWith(">")) {
        return true;
      }
      return false;
    }
  }
  module.exports = Comparator;
  var parseOptions = require_parse_options();
  var { safeRe: re, t } = require_re();
  var cmp = require_cmp();
  var debug = require_debug();
  var SemVer = require_semver();
  var Range = require_range();
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/functions/satisfies.js
var require_satisfies = __commonJS(function(exports, module) {
  var Range = require_range();
  var satisfies = (version, range, options) => {
    try {
      range = new Range(range, options);
    } catch (er) {
      return false;
    }
    return range.test(version);
  };
  module.exports = satisfies;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/to-comparators.js
var require_to_comparators = __commonJS(function(exports, module) {
  var Range = require_range();
  var toComparators = (range, options) => new Range(range, options).set.map((comp) => comp.map((c) => c.value).join(" ").trim().split(" "));
  module.exports = toComparators;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/max-satisfying.js
var require_max_satisfying = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var Range = require_range();
  var maxSatisfying = (versions, range, options) => {
    let max = null;
    let maxSV = null;
    let rangeObj = null;
    try {
      rangeObj = new Range(range, options);
    } catch (er) {
      return null;
    }
    versions.forEach((v) => {
      if (rangeObj.test(v)) {
        if (!max || maxSV.compare(v) === -1) {
          max = v;
          maxSV = new SemVer(max, options);
        }
      }
    });
    return max;
  };
  module.exports = maxSatisfying;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/min-satisfying.js
var require_min_satisfying = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var Range = require_range();
  var minSatisfying = (versions, range, options) => {
    let min = null;
    let minSV = null;
    let rangeObj = null;
    try {
      rangeObj = new Range(range, options);
    } catch (er) {
      return null;
    }
    versions.forEach((v) => {
      if (rangeObj.test(v)) {
        if (!min || minSV.compare(v) === 1) {
          min = v;
          minSV = new SemVer(min, options);
        }
      }
    });
    return min;
  };
  module.exports = minSatisfying;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/min-version.js
var require_min_version = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var Range = require_range();
  var gt = require_gt();
  var minVersion = (range, loose) => {
    range = new Range(range, loose);
    let minver = new SemVer("0.0.0");
    if (range.test(minver)) {
      return minver;
    }
    minver = new SemVer("0.0.0-0");
    if (range.test(minver)) {
      return minver;
    }
    minver = null;
    for (let i = 0;i < range.set.length; ++i) {
      const comparators = range.set[i];
      let setMin = null;
      comparators.forEach((comparator) => {
        const compver = new SemVer(comparator.semver.version);
        switch (comparator.operator) {
          case ">":
            if (compver.prerelease.length === 0) {
              compver.patch++;
            } else {
              compver.prerelease.push(0);
            }
            compver.raw = compver.format();
          case "":
          case ">=":
            if (!setMin || gt(compver, setMin)) {
              setMin = compver;
            }
            break;
          case "<":
          case "<=":
            break;
          default:
            throw new Error(`Unexpected operation: ${comparator.operator}`);
        }
      });
      if (setMin && (!minver || gt(minver, setMin))) {
        minver = setMin;
      }
    }
    if (minver && range.test(minver)) {
      return minver;
    }
    return null;
  };
  module.exports = minVersion;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/valid.js
var require_valid2 = __commonJS(function(exports, module) {
  var Range = require_range();
  var validRange = (range, options) => {
    try {
      return new Range(range, options).range || "*";
    } catch (er) {
      return null;
    }
  };
  module.exports = validRange;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/outside.js
var require_outside = __commonJS(function(exports, module) {
  var SemVer = require_semver();
  var Comparator = require_comparator();
  var { ANY } = Comparator;
  var Range = require_range();
  var satisfies = require_satisfies();
  var gt = require_gt();
  var lt = require_lt();
  var lte = require_lte();
  var gte = require_gte();
  var outside = (version, range, hilo, options) => {
    version = new SemVer(version, options);
    range = new Range(range, options);
    let gtfn, ltefn, ltfn, comp, ecomp;
    switch (hilo) {
      case ">":
        gtfn = gt;
        ltefn = lte;
        ltfn = lt;
        comp = ">";
        ecomp = ">=";
        break;
      case "<":
        gtfn = lt;
        ltefn = gte;
        ltfn = gt;
        comp = "<";
        ecomp = "<=";
        break;
      default:
        throw new TypeError('Must provide a hilo val of "<" or ">"');
    }
    if (satisfies(version, range, options)) {
      return false;
    }
    for (let i = 0;i < range.set.length; ++i) {
      const comparators = range.set[i];
      let high = null;
      let low = null;
      comparators.forEach((comparator) => {
        if (comparator.semver === ANY) {
          comparator = new Comparator(">=0.0.0");
        }
        high = high || comparator;
        low = low || comparator;
        if (gtfn(comparator.semver, high.semver, options)) {
          high = comparator;
        } else if (ltfn(comparator.semver, low.semver, options)) {
          low = comparator;
        }
      });
      if (high.operator === comp || high.operator === ecomp) {
        return false;
      }
      if ((!low.operator || low.operator === comp) && ltefn(version, low.semver)) {
        return false;
      } else if (low.operator === ecomp && ltfn(version, low.semver)) {
        return false;
      }
    }
    return true;
  };
  module.exports = outside;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/gtr.js
var require_gtr = __commonJS(function(exports, module) {
  var outside = require_outside();
  var gtr = (version, range, options) => outside(version, range, ">", options);
  module.exports = gtr;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/ltr.js
var require_ltr = __commonJS(function(exports, module) {
  var outside = require_outside();
  var ltr = (version, range, options) => outside(version, range, "<", options);
  module.exports = ltr;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/intersects.js
var require_intersects = __commonJS(function(exports, module) {
  var Range = require_range();
  var intersects = (r1, r2, options) => {
    r1 = new Range(r1, options);
    r2 = new Range(r2, options);
    return r1.intersects(r2, options);
  };
  module.exports = intersects;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/simplify.js
var require_simplify = __commonJS(function(exports, module) {
  var satisfies = require_satisfies();
  var compare = require_compare();
  module.exports = (versions, range, options) => {
    const set = [];
    let first = null;
    let prev = null;
    const v = versions.sort((a, b) => compare(a, b, options));
    for (const version of v) {
      const included = satisfies(version, range, options);
      if (included) {
        prev = version;
        if (!first) {
          first = version;
        }
      } else {
        if (prev) {
          set.push([first, prev]);
        }
        prev = null;
        first = null;
      }
    }
    if (first) {
      set.push([first, null]);
    }
    const ranges = [];
    for (const [min, max] of set) {
      if (min === max) {
        ranges.push(min);
      } else if (!max && min === v[0]) {
        ranges.push("*");
      } else if (!max) {
        ranges.push(`>=${min}`);
      } else if (min === v[0]) {
        ranges.push(`<=${max}`);
      } else {
        ranges.push(`${min} - ${max}`);
      }
    }
    const simplified = ranges.join(" || ");
    const original = typeof range.raw === "string" ? range.raw : String(range);
    return simplified.length < original.length ? simplified : range;
  };
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/ranges/subset.js
var require_subset = __commonJS(function(exports, module) {
  var Range = require_range();
  var Comparator = require_comparator();
  var { ANY } = Comparator;
  var satisfies = require_satisfies();
  var compare = require_compare();
  var subset = (sub, dom, options = {}) => {
    if (sub === dom) {
      return true;
    }
    sub = new Range(sub, options);
    dom = new Range(dom, options);
    let sawNonNull = false;
    OUTER:
      for (const simpleSub of sub.set) {
        for (const simpleDom of dom.set) {
          const isSub = simpleSubset(simpleSub, simpleDom, options);
          sawNonNull = sawNonNull || isSub !== null;
          if (isSub) {
            continue OUTER;
          }
        }
        if (sawNonNull) {
          return false;
        }
      }
    return true;
  };
  var minimumVersionWithPreRelease = [new Comparator(">=0.0.0-0")];
  var minimumVersion = [new Comparator(">=0.0.0")];
  var simpleSubset = (sub, dom, options) => {
    if (sub === dom) {
      return true;
    }
    if (sub.length === 1 && sub[0].semver === ANY) {
      if (dom.length === 1 && dom[0].semver === ANY) {
        return true;
      } else if (options.includePrerelease) {
        sub = minimumVersionWithPreRelease;
      } else {
        sub = minimumVersion;
      }
    }
    if (dom.length === 1 && dom[0].semver === ANY) {
      if (options.includePrerelease) {
        return true;
      } else {
        dom = minimumVersion;
      }
    }
    const eqSet = new Set;
    let gt, lt;
    for (const c of sub) {
      if (c.operator === ">" || c.operator === ">=") {
        gt = higherGT(gt, c, options);
      } else if (c.operator === "<" || c.operator === "<=") {
        lt = lowerLT(lt, c, options);
      } else {
        eqSet.add(c.semver);
      }
    }
    if (eqSet.size > 1) {
      return null;
    }
    let gtltComp;
    if (gt && lt) {
      gtltComp = compare(gt.semver, lt.semver, options);
      if (gtltComp > 0) {
        return null;
      } else if (gtltComp === 0 && (gt.operator !== ">=" || lt.operator !== "<=")) {
        return null;
      }
    }
    for (const eq of eqSet) {
      if (gt && !satisfies(eq, String(gt), options)) {
        return null;
      }
      if (lt && !satisfies(eq, String(lt), options)) {
        return null;
      }
      for (const c of dom) {
        if (!satisfies(eq, String(c), options)) {
          return false;
        }
      }
      return true;
    }
    let higher, lower;
    let hasDomLT, hasDomGT;
    let needDomLTPre = lt && !options.includePrerelease && lt.semver.prerelease.length ? lt.semver : false;
    let needDomGTPre = gt && !options.includePrerelease && gt.semver.prerelease.length ? gt.semver : false;
    if (needDomLTPre && needDomLTPre.prerelease.length === 1 && lt.operator === "<" && needDomLTPre.prerelease[0] === 0) {
      needDomLTPre = false;
    }
    for (const c of dom) {
      hasDomGT = hasDomGT || c.operator === ">" || c.operator === ">=";
      hasDomLT = hasDomLT || c.operator === "<" || c.operator === "<=";
      if (gt) {
        if (needDomGTPre) {
          if (c.semver.prerelease && c.semver.prerelease.length && c.semver.major === needDomGTPre.major && c.semver.minor === needDomGTPre.minor && c.semver.patch === needDomGTPre.patch) {
            needDomGTPre = false;
          }
        }
        if (c.operator === ">" || c.operator === ">=") {
          higher = higherGT(gt, c, options);
          if (higher === c && higher !== gt) {
            return false;
          }
        } else if (gt.operator === ">=" && !c.test(gt.semver)) {
          return false;
        }
      }
      if (lt) {
        if (needDomLTPre) {
          if (c.semver.prerelease && c.semver.prerelease.length && c.semver.major === needDomLTPre.major && c.semver.minor === needDomLTPre.minor && c.semver.patch === needDomLTPre.patch) {
            needDomLTPre = false;
          }
        }
        if (c.operator === "<" || c.operator === "<=") {
          lower = lowerLT(lt, c, options);
          if (lower === c && lower !== lt) {
            return false;
          }
        } else if (lt.operator === "<=" && !c.test(lt.semver)) {
          return false;
        }
      }
      if (!c.operator && (lt || gt) && gtltComp !== 0) {
        return false;
      }
    }
    if (gt && hasDomLT && !lt && gtltComp !== 0) {
      return false;
    }
    if (lt && hasDomGT && !gt && gtltComp !== 0) {
      return false;
    }
    if (needDomGTPre || needDomLTPre) {
      return false;
    }
    return true;
  };
  var higherGT = (a, b, options) => {
    if (!a) {
      return b;
    }
    const comp = compare(a.semver, b.semver, options);
    return comp > 0 ? a : comp < 0 ? b : b.operator === ">" && a.operator === ">=" ? b : a;
  };
  var lowerLT = (a, b, options) => {
    if (!a) {
      return b;
    }
    const comp = compare(a.semver, b.semver, options);
    return comp < 0 ? a : comp > 0 ? b : b.operator === "<" && a.operator === "<=" ? b : a;
  };
  module.exports = subset;
});

// ../../../node_modules/.bun/semver@7.8.6/node_modules/semver/index.js
var require_semver2 = __commonJS(function(exports, module) {
  var internalRe = require_re();
  var constants = require_constants();
  var SemVer = require_semver();
  var identifiers = require_identifiers();
  var parse = require_parse();
  var valid = require_valid();
  var clean = require_clean();
  var inc = require_inc();
  var diff = require_diff();
  var major = require_major();
  var minor = require_minor();
  var patch = require_patch();
  var prerelease = require_prerelease();
  var compare = require_compare();
  var rcompare = require_rcompare();
  var compareLoose = require_compare_loose();
  var compareBuild = require_compare_build();
  var sort = require_sort();
  var rsort = require_rsort();
  var gt = require_gt();
  var lt = require_lt();
  var eq = require_eq();
  var neq = require_neq();
  var gte = require_gte();
  var lte = require_lte();
  var cmp = require_cmp();
  var coerce = require_coerce();
  var truncate = require_truncate();
  var Comparator = require_comparator();
  var Range = require_range();
  var satisfies = require_satisfies();
  var toComparators = require_to_comparators();
  var maxSatisfying = require_max_satisfying();
  var minSatisfying = require_min_satisfying();
  var minVersion = require_min_version();
  var validRange = require_valid2();
  var outside = require_outside();
  var gtr = require_gtr();
  var ltr = require_ltr();
  var intersects = require_intersects();
  var simplifyRange = require_simplify();
  var subset = require_subset();
  module.exports = {
    parse,
    valid,
    clean,
    inc,
    diff,
    major,
    minor,
    patch,
    prerelease,
    compare,
    rcompare,
    compareLoose,
    compareBuild,
    sort,
    rsort,
    gt,
    lt,
    eq,
    neq,
    gte,
    lte,
    cmp,
    coerce,
    truncate,
    Comparator,
    Range,
    satisfies,
    toComparators,
    maxSatisfying,
    minSatisfying,
    minVersion,
    validRange,
    outside,
    gtr,
    ltr,
    intersects,
    simplifyRange,
    subset,
    SemVer,
    re: internalRe.re,
    src: internalRe.src,
    tokens: internalRe.t,
    SEMVER_SPEC_VERSION: constants.SEMVER_SPEC_VERSION,
    RELEASE_TYPES: constants.RELEASE_TYPES,
    compareIdentifiers: identifiers.compareIdentifiers,
    rcompareIdentifiers: identifiers.rcompareIdentifiers
  };
});

// src/git-tree.ts
var exports_git_tree = {};
__export(exports_git_tree, {
  REGISTRY_NOT_INITIALISED: () => REGISTRY_NOT_INITIALISED,
  REGULAR_FILE_MODE: () => REGULAR_FILE_MODE,
  assertSafeTreePath: () => assertSafeTreePath,
  commitOf: () => commitOf,
  commitTime: () => commitTime,
  diffTree: () => diffTree,
  fetchRefs: () => fetchRefs,
  findMergeBase: () => findMergeBase,
  listTreeEntries: () => listTreeEntries,
  readBlob: () => readBlob,
  remoteDefaultBranch: () => remoteDefaultBranch
});

// src/main.ts
import { isAbsolute as isAbsolute2, join as join14 } from "node:path";

// ../shared/gha-io.ts
import { appendFileSync } from "node:fs";
function inputEnvName(name) {
  return `INPUT_${name.replaceAll(" ", "_").toUpperCase()}`;
}
function getInput(name) {
  return process.env[inputEnvName(name)] ?? "";
}
var STEP_SUMMARY_MAX_BYTES = 64 * 1024;
function writeJobSummary(md) {
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (file === undefined)
    return;
  const safe = md.length > STEP_SUMMARY_MAX_BYTES ? md.slice(0, STEP_SUMMARY_MAX_BYTES) : md;
  appendFileSync(file, `${safe}
`);
}
function emitAnnotation(level, message) {
  const safe = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll(`
`, "%0A");
  process.stdout.write(`::${level}::${safe}
`);
}

// src/check.ts
import { mkdtempSync as mkdtempSync6, rmSync as rmSync5 } from "node:fs";
import { tmpdir as osTmpdir3 } from "node:os";
import { join as join8 } from "node:path";

// ../../registry-format/src/errors.ts
class RegistryError extends Error {
  code;
  detail;
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.code = code;
    this.detail = detail;
    this.name = "RegistryError";
  }
}

// ../../registry-format/src/author-metadata.ts
var MAX_FUNDING_ENTRIES = 8;
var MAX_FUNDING_LABEL_CHARS = 64;
var MAX_FUNDING_URL_CHARS = 2048;
var MAX_LICENSE_CHARS = 128;
var isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var invalid = (reason) => ({
  kind: "invalid",
  reason
});
var BIDI_CHARS = new Set([
  1564,
  8206,
  8207,
  8234,
  8235,
  8236,
  8237,
  8238,
  8294,
  8295,
  8296,
  8297
].map((cp) => String.fromCodePoint(cp)));
var CONTROL_RE = /\p{Cc}/u;
function hasBidi(s) {
  for (const ch of s)
    if (BIDI_CHARS.has(ch))
      return true;
  return false;
}
var WHITESPACE_RE = /\s/u;
function fundingUrlProblem(url) {
  if (typeof url !== "string" || url.length === 0)
    return "url must be a non-empty string";
  if (url.length > MAX_FUNDING_URL_CHARS) {
    return `url must be at most ${MAX_FUNDING_URL_CHARS} characters`;
  }
  if (CONTROL_RE.test(url))
    return "url has a control character";
  if (hasBidi(url))
    return "url has a bidi control character";
  if (WHITESPACE_RE.test(url))
    return "url has whitespace";
  if (!URL.canParse(url))
    return "url must be an https URL with a host and no credentials";
  const u = new URL(url);
  if (u.protocol === "https:" && u.hostname !== "" && u.username === "" && u.password === "") {
    return;
  }
  return "url must be an https URL with a host and no credentials";
}
function readEntry(raw, index) {
  const at = `entry ${index}`;
  if (!isObject(raw))
    return `${at} is not an object`;
  for (const k of Object.keys(raw)) {
    if (k !== "url" && k !== "label")
      return `${at} has an unknown key "${k}"`;
  }
  const url = raw["url"];
  const urlProblem = fundingUrlProblem(url);
  if (urlProblem !== undefined || typeof url !== "string") {
    return `${at} ${urlProblem ?? "url must be a string"}`;
  }
  const label = raw["label"];
  if (label === undefined)
    return { url };
  if (typeof label !== "string")
    return `${at} label must be a string`;
  if (label.length < 1 || label.length > MAX_FUNDING_LABEL_CHARS) {
    return `${at} label must be 1 to ${MAX_FUNDING_LABEL_CHARS} characters`;
  }
  if (CONTROL_RE.test(label))
    return `${at} label has a control character`;
  if (hasBidi(label))
    return `${at} label has a bidi control character`;
  return { url, label };
}
function readManifestFunding(raw) {
  if (!isObject(raw) || raw["funding"] === undefined)
    return { kind: "absent" };
  const f = raw["funding"];
  if (!Array.isArray(f))
    return invalid("funding must be an array");
  if (f.length < 1 || f.length > MAX_FUNDING_ENTRIES) {
    return invalid(`funding must have 1 to ${MAX_FUNDING_ENTRIES} entries`);
  }
  const out = [];
  const seen = new Set;
  for (const [i, item] of f.entries()) {
    const e = readEntry(item, i);
    if (typeof e === "string")
      return invalid(e);
    if (seen.has(e.url))
      return invalid(`entry ${i} repeats a url`);
    seen.add(e.url);
    out.push(e);
  }
  return { kind: "ok", value: out };
}
var LICENSE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*\+?$/;
var LICENSE_REF_RE = /^LicenseRef-[A-Za-z0-9.-]+$/;
var isOperator = (t) => t === "AND" || t === "OR" || t === "WITH";
var isLicenseId = (t) => t !== undefined && !isOperator(t) && (LICENSE_ID_RE.test(t) || LICENSE_REF_RE.test(t));
function tokenise(s) {
  return s.replaceAll("(", " ( ").replaceAll(")", " ) ").split(/\s+/).filter((t) => t !== "");
}
function isSpdxExpression(s) {
  const tokens = tokenise(s);
  let pos = 0;
  const term = () => {
    if (tokens[pos] === "(") {
      pos++;
      if (!expr() || tokens[pos] !== ")")
        return false;
      pos++;
      return true;
    }
    if (!isLicenseId(tokens[pos]))
      return false;
    pos++;
    if (tokens[pos] === "WITH") {
      pos++;
      if (!isLicenseId(tokens[pos]))
        return false;
      pos++;
    }
    return true;
  };
  const expr = () => {
    if (!term())
      return false;
    while (tokens[pos] === "AND" || tokens[pos] === "OR") {
      pos++;
      if (!term())
        return false;
    }
    return true;
  };
  return expr() && pos === tokens.length;
}
function readManifestLicense(raw) {
  if (!isObject(raw) || raw["license"] === undefined)
    return { kind: "absent" };
  const l = raw["license"];
  if (typeof l !== "string")
    return invalid("license must be a string");
  if (l.length < 1 || l.length > MAX_LICENSE_CHARS) {
    return invalid(`license must be 1 to ${MAX_LICENSE_CHARS} characters`);
  }
  if (CONTROL_RE.test(l))
    return invalid("license has a control character");
  if (l !== l.trim())
    return invalid("license has leading or trailing whitespace");
  if (/[^\S ]/u.test(l))
    return invalid("license has a whitespace character other than a space");
  if (!isSpdxExpression(l))
    return invalid("license is not an SPDX license expression");
  return { kind: "ok", value: l };
}
function assertAuthorMetadata(raw) {
  const f = readManifestFunding(raw);
  if (f.kind === "invalid") {
    throw new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", `funding: ${f.reason}`);
  }
  const l = readManifestLicense(raw);
  if (l.kind === "invalid") {
    throw new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", `license: ${l.reason}`);
  }
}
// ../../registry-format/src/caps.ts
var MAX_MANIFEST_BYTES = 64 * 1024;
var MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
var MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
var MAX_ENTRY_COUNT = 5000;
var MAX_ROLE_PACK_MANIFEST_BYTES = 128 * 1024;
var MAX_EVAL_CASES = 200;
var MAX_EVAL_INPUT_BYTES = 64 * 1024;
var MAX_EVAL_REPLY_BYTES = 1024 * 1024;
var MAX_EVAL_SUITE_FILE_BYTES = 1024 * 1024;
// ../../registry-format/src/code-unit-compare.ts
function codeUnitCompare(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}
// ../../registry-format/src/contract-versions.ts
var CONTRACT_VERSION_RE = /^[1-9]\d*$/;
function parseContractVersions(value) {
  if (value === undefined)
    return;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("extension manifest contractVersions must be a non-empty array of strings");
  }
  const seen = new Set;
  for (const entry of value) {
    if (typeof entry !== "string" || !CONTRACT_VERSION_RE.test(entry)) {
      throw new Error("extension manifest contractVersions entries must be canonical positive integers (no leading zero)");
    }
    if (seen.has(entry)) {
      throw new Error(`extension manifest contractVersions has duplicate entry: ${entry}`);
    }
    seen.add(entry);
  }
  return [...seen];
}
// ../../registry-format/src/eval-role-envelope.ts
function isObject2(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function parseEvalRoleEnvelope(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject2(raw))
    return null;
  if (raw["ok"] === false) {
    const e = raw["error"];
    if (isObject2(e) && typeof e["code"] === "string" && typeof e["message"] === "string") {
      return { kind: "error", error: { code: e["code"], message: e["message"] } };
    }
    return null;
  }
  if (raw["ok"] !== true)
    return null;
  const { extensionId, version } = raw;
  if (typeof extensionId !== "string" || typeof version !== "string")
    return null;
  return { kind: "ok", extensionId, version, raw };
}

// ../../registry-format/src/eval-baseline.ts
var EVAL_BASELINE_SCORER_VERSION = 1;
var EVAL_BASELINE_FAILURES = ["no-listing", "listing-timeout", "invalid-tool"];
var MAX_EVAL_BASELINE_TOOLS = 1e6;
function bad(why) {
  return new RegistryError("ERR_REGISTRY_EVAL_QUALITY_INVALID", why);
}
function isFailure(v) {
  return EVAL_BASELINE_FAILURES.includes(v);
}
function parseEvalBaseline(raw) {
  if (!isObject2(raw))
    throw bad("baseline must be an object");
  const passed = raw["passed"];
  if (typeof passed !== "boolean")
    throw bad("baseline.passed must be a boolean");
  const want = passed ? ["passed", "scorer", "tools"] : ["failure", "passed", "scorer", "tools"];
  const have = Object.keys(raw).sort(codeUnitCompare);
  if (have.join(",") !== want.join(",")) {
    throw bad(`baseline must have exactly the keys ${want.join(", ")}`);
  }
  if (raw["scorer"] !== EVAL_BASELINE_SCORER_VERSION) {
    throw bad("baseline.scorer is not a known scorer");
  }
  const tools = raw["tools"];
  if (typeof tools !== "number" || !Number.isInteger(tools) || tools < 0 || tools > MAX_EVAL_BASELINE_TOOLS) {
    throw bad(`baseline.tools must be an integer from 0 to ${String(MAX_EVAL_BASELINE_TOOLS)}`);
  }
  if (passed)
    return { scorer: 1, passed: true, tools };
  const failure = raw["failure"];
  if (!isFailure(failure))
    throw bad("baseline.failure is not a known failure code");
  return { scorer: 1, passed: false, tools, failure };
}
function parseEvalBaselineDocument(text) {
  const envelope = parseEvalRoleEnvelope(text);
  if (envelope === null)
    return null;
  if (envelope.kind === "error")
    return { ok: false, error: envelope.error };
  try {
    return {
      ok: true,
      extensionId: envelope.extensionId,
      version: envelope.version,
      baseline: parseEvalBaseline(envelope.raw["baseline"])
    };
  } catch {
    return null;
  }
}
// ../../registry-format/src/eval-suite/package-files.ts
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync
} from "node:fs";

// ../../registry-format/src/package-set.ts
var PACKAGE_MANIFEST_FILE = "nimbus.extension.json";
var EVALS_DIR = "evals";
var DIST_DIR = "dist";
var DOC_FILE_RE = /^(README|LICENSE)(\..+)?$/i;
function isPackageFile(relPath) {
  if (relPath === PACKAGE_MANIFEST_FILE)
    return true;
  if (relPath.startsWith(`${DIST_DIR}/`))
    return relPath.length > DIST_DIR.length + 1;
  if (relPath.startsWith(`${EVALS_DIR}/`))
    return relPath.length > EVALS_DIR.length + 1;
  return !relPath.includes("/") && DOC_FILE_RE.test(relPath);
}

// ../../registry-format/src/eval-suite/suite-schema.ts
var EVAL_RUBRIC_KINDS = ["exact", "json-match", "one-of"];
var SUITE_FILE_RE = /^evals\/[^/]+\.eval\.json$/;
var TYPE_MARKER_VALUES = new Set([
  "string",
  "number",
  "boolean",
  "null",
  "array",
  "object"
]);
function isEvalSuiteFile(relPath) {
  return SUITE_FILE_RE.test(relPath);
}

// ../../registry-format/src/eval-suite/package-files.ts
var NO_FOLLOW_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
var UNSAFE_SEGMENTS = new Set(["", ".", ".."]);
// ../../registry-format/src/eval-score.ts
var EVAL_SCORER_VERSION = 1;

// ../../registry-format/src/eval-quality.ts
function bad2(why) {
  return new RegistryError("ERR_REGISTRY_EVAL_QUALITY_INVALID", why);
}
function plainObject(raw, what) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw bad2(`${what} must be an object`);
  }
  return raw;
}
function exactKeys(o, keys, what) {
  const have = Object.keys(o);
  const extra = have.filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !have.includes(k));
  if (extra.length > 0)
    throw bad2(`${what} has unexpected keys: ${extra.join(", ")}`);
  if (missing.length > 0)
    throw bad2(`${what} is missing keys: ${missing.join(", ")}`);
}
function int(v, min, max, what) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw bad2(`${what} must be an integer from ${min} to ${max}`);
  }
  return v;
}
function parseEvalQuality(raw) {
  const o = plainObject(raw, "quality");
  exactKeys(o, ["scorer", "score", "cases", "passed", "rubrics"], "quality");
  if (o["scorer"] !== EVAL_SCORER_VERSION)
    throw bad2("quality.scorer is not a known scorer");
  const cases = int(o["cases"], 1, MAX_EVAL_CASES, "quality.cases");
  const passed = int(o["passed"], 0, cases, "quality.passed");
  const score = int(o["score"], 0, 100, "quality.score");
  if (score !== Math.floor(passed * 100 / cases)) {
    throw bad2("quality.score does not match passed and cases");
  }
  const rubricsRaw = plainObject(o["rubrics"], "quality.rubrics");
  exactKeys(rubricsRaw, EVAL_RUBRIC_KINDS, "quality.rubrics");
  let sumCases = 0;
  let sumPassed = 0;
  const rubrics = {};
  for (const kind of EVAL_RUBRIC_KINDS) {
    const t = plainObject(rubricsRaw[kind], `quality.rubrics.${kind}`);
    exactKeys(t, ["cases", "passed"], `quality.rubrics.${kind}`);
    const c = int(t["cases"], 0, cases, `quality.rubrics.${kind}.cases`);
    const p = int(t["passed"], 0, c, `quality.rubrics.${kind}.passed`);
    rubrics[kind] = { cases: c, passed: p };
    sumCases += c;
    sumPassed += p;
  }
  if (sumCases !== cases || sumPassed !== passed) {
    throw bad2("quality.rubrics do not sum to the totals");
  }
  return { scorer: 1, score, cases, passed, rubrics };
}
// ../../registry-format/src/eval-record.ts
var MAX_EVAL_RECORD_INPUTS_BYTES = 1024 * 1024;
var SCALAR_TYPES = new Set(["string", "number", "boolean"]);
// ../../registry-format/src/eval-role-document.ts
function isResult(v) {
  return isObject2(v) && typeof v["suite"] === "string" && typeof v["case"] === "string" && typeof v["rubric"] === "string" && typeof v["pass"] === "boolean" && (v["reason"] === null || typeof v["reason"] === "string");
}
function parseEvalReport(raw) {
  if (!isObject2(raw) || !Array.isArray(raw["results"]))
    return null;
  if (!raw["results"].every(isResult))
    return null;
  const { results: _results, ...quality } = raw;
  try {
    parseEvalQuality(quality);
  } catch {
    return null;
  }
  const results = raw["results"];
  if (results.length !== raw["cases"])
    return null;
  if (results.filter((r) => r["pass"] === true).length !== raw["passed"])
    return null;
  return raw;
}
function parseEvalRoleDocument(text) {
  const envelope = parseEvalRoleEnvelope(text);
  if (envelope === null)
    return null;
  if (envelope.kind === "error")
    return { ok: false, error: envelope.error };
  const report = parseEvalReport(envelope.raw["report"]);
  if (report === null)
    return null;
  return { ok: true, extensionId: envelope.extensionId, version: envelope.version, report };
}
// ../../registry-format/src/extension-env.ts
var BASELINE_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "SYSTEMROOT",
  "BUN_INSTALL",
  "LANG",
  "TZ"
];
var BASELINE_KEY_SET = new Set(BASELINE_KEYS);
function isExtensionBaselineEnvKey(name) {
  return BASELINE_KEY_SET.has(name);
}
// ../../registry-format/src/extension-id.ts
var MAX_EXTENSION_ID_LENGTH = 128;
function assertSafeExtensionId(extensionId) {
  if (extensionId.trim() === "" || extensionId.includes("\x00")) {
    throw new Error("invalid extension id");
  }
  if (extensionId.length > MAX_EXTENSION_ID_LENGTH) {
    throw new Error(`extension id too long (max ${String(MAX_EXTENSION_ID_LENGTH)} chars, got ${String(extensionId.length)})`);
  }
  const normalized = extensionId.replaceAll("\\", "/");
  const parts = normalized.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) {
    throw new Error("invalid extension id");
  }
  for (const p of parts) {
    if (p === "..") {
      throw new Error("invalid extension id");
    }
  }
}
function assertCanonicalExtensionId(extensionId) {
  const refuse = (why) => new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", `extension id ${JSON.stringify(extensionId)} is not canonical: ${why}`);
  if (extensionId !== extensionId.trim())
    throw refuse("it has surrounding whitespace");
  if (extensionId.includes("\\"))
    throw refuse("it contains a backslash");
  if (extensionId.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw refuse("it has an empty, '.' or '..' path segment");
  }
}
var PUBLISHABLE_ID_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function assertPublishableExtensionId(extensionId) {
  for (const seg of extensionId.split("/")) {
    let why;
    if (!PUBLISHABLE_ID_SEGMENT_RE.test(seg)) {
      why = "must start with a letter or digit and hold only letters, digits, '.', '_' and '-'";
    } else if (seg.endsWith(".")) {
      why = "must not end in '.'";
    } else if (seg.endsWith(".lock")) {
      why = "must not end in '.lock'";
    }
    if (why !== undefined) {
      throw new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", `extension id ${JSON.stringify(extensionId)} cannot be published: segment ${JSON.stringify(seg)} ${why}`);
    }
  }
}
var EXTENSION_SERVICE_ID_PATTERN = /^ext_[a-z0-9_]{1,62}$/;
function deriveExtensionServiceId(manifestId) {
  const id = `ext_${manifestId.toLowerCase().replaceAll(/[^a-z0-9]/g, "_")}`;
  if (!EXTENSION_SERVICE_ID_PATTERN.test(id)) {
    throw new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", `extension id "${manifestId}" does not yield a service id of 1-62 characters after "ext_"`);
  }
  return id;
}
function findServiceIdPrefixCollision(candidate, existing) {
  return existing.find((id) => id === candidate || id.startsWith(`${candidate}_`) || candidate.startsWith(`${id}_`));
}
// ../../registry-format/src/fingerprint.ts
import { createHash } from "node:crypto";
function publisherKeyFingerprint(base64Key) {
  return createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("hex").slice(0, 32);
}
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/agents/guard-factory.js
function createBriefGuard(kind, extra, opts) {
  const requireQuery = opts?.requireQuery ?? false;
  return (x) => {
    if (x === null || typeof x !== "object") {
      return false;
    }
    const b = x;
    if (b["kind"] !== kind || b["agentVersion"] !== 1 || !Array.isArray(b["gaps"]) || typeof b["generatedAt"] !== "number" || typeof b["latencyMs"] !== "number") {
      return false;
    }
    if (requireQuery && (typeof b["query"] !== "object" || b["query"] === null)) {
      return false;
    }
    return extra(b);
  };
}

// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/agents/brief-guards.js
var STRICT = { requireQuery: true };
var isExpertBrief = createBriefGuard("expert", (b) => Array.isArray(b["ranked"]), STRICT);
var isImpactBrief = createBriefGuard("impact", (b) => Array.isArray(b["affected"]), STRICT);
var isCatchupBrief = createBriefGuard("catchup", (b) => Array.isArray(b["sections"]), STRICT);
var isGhostBrief = createBriefGuard("ghost", (b) => Array.isArray(b["findings"]), STRICT);
var isConflictBrief = createBriefGuard("conflict", (b) => Array.isArray(b["collisions"]), STRICT);
var isHuddleBrief = createBriefGuard("huddle", (b) => Array.isArray(b["contributions"]), STRICT);
var isJanitorBrief = createBriefGuard("janitor", (b) => typeof b["idle"] === "boolean" && Array.isArray(b["peersTouched"]), STRICT);
var isPreflightBrief = createBriefGuard("preflight", (b) => Array.isArray(b["downstreams"]) && typeof b["anyFailed"] === "boolean" && typeof b["anyIncomplete"] === "boolean", STRICT);
var isWhyBrief = createBriefGuard("why", (b) => Array.isArray(b["findings"]), STRICT);
var isGlossaryBrief = createBriefGuard("glossary", (b) => Array.isArray(b["entries"]) && Array.isArray(b["suggestions"]), STRICT);
var isDecisionsBrief = createBriefGuard("decisions", (b) => Array.isArray(b["entries"]), STRICT);
var isOwnershipBrief = createBriefGuard("ownership", (b) => typeof b["coverage"] === "object" && b["coverage"] !== null, STRICT);
var isChangelogBrief = createBriefGuard("changelog", (b) => Array.isArray(b["mergedPrs"]) && Array.isArray(b["deployments"]) && Array.isArray(b["incidentsOpened"]) && Array.isArray(b["incidentsResolved"]), STRICT);
var isStandupBrief = createBriefGuard("standup", (b) => Array.isArray(b["prsActive"]) && Array.isArray(b["prsMerged"]) && Array.isArray(b["reviews"]) && Array.isArray(b["ticketsOpened"]) && Array.isArray(b["incidents"]) && Array.isArray(b["messages"]), STRICT);
var isOncallBrief = createBriefGuard("oncall", (b) => typeof b["incident"] === "object" && b["incident"] !== null && !Array.isArray(b["incident"]) && Array.isArray(b["messages"]) && Array.isArray(b["priorIncidents"]), STRICT);
var isExcellenceBrief = createBriefGuard("excellence", (b) => Array.isArray(b["services"]), STRICT);
var isNegotiateBrief = createBriefGuard("negotiate", (b) => typeof b["subject"] === "object" && b["subject"] !== null && Array.isArray(b["unavailableEvidence"]), STRICT);
var isPremortemBrief = createBriefGuard("premortem", (b) => Array.isArray(b["services"]) && typeof b["cohort"] === "object" && b["cohort"] !== null && Array.isArray(b["risks"]) && Array.isArray(b["themes"]) && Array.isArray(b["watchers"]), STRICT);
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/internal/json-pointer.js
var escapePointerToken = (token) => token.replaceAll("~", "~0").replaceAll("/", "~1");

// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/internal/narrow.js
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/contract-tests/rule-shapes.js
var ALL_BLANK = /^[\p{White_Space}\uFEFF]*$/u;
var BLANK_CHAR = /[\p{White_Space}\uFEFF]/u;
function isNonBlankString(v) {
  return typeof v === "string" && !ALL_BLANK.test(v);
}
function describeEntry(entry) {
  if (typeof entry === "object" && entry !== null) {
    return Array.isArray(entry) ? "an array" : "an object";
  }
  return typeof entry === "function" ? "a function" : String(entry);
}
function appendAll(target, items) {
  for (const item of items) {
    target.push(item);
  }
}
function trimBlank(s) {
  let start = 0;
  let end = s.length;
  while (start < end && BLANK_CHAR.test(s.charAt(start))) {
    start += 1;
  }
  while (end > start && BLANK_CHAR.test(s.charAt(end - 1))) {
    end -= 1;
  }
  return s.slice(start, end);
}
function requiredStringRule(field) {
  const rule = `manifest.${field}.required`;
  return {
    id: rule,
    field,
    check: (manifest) => isNonBlankString(manifest[field]) ? [] : [{ rule, path: `/${field}`, message: `manifest.${field} is required` }]
  };
}
function arrayTypeRule(field) {
  const rule = `manifest.${field}.type`;
  return {
    id: rule,
    field,
    supersedes: [`manifest.${field}.entry`],
    check: (manifest) => Array.isArray(manifest[field]) ? [] : [{ rule, path: `/${field}`, message: `manifest.${field} must be an array` }]
  };
}
function arrayEntryRule(field, allowed) {
  const rule = `manifest.${field}.entry`;
  return {
    id: rule,
    field,
    check: (manifest) => {
      const value = manifest[field];
      if (!Array.isArray(value)) {
        return [];
      }
      const violations = [];
      for (let i = 0;i < value.length; i++) {
        const entry = value[i];
        if (typeof entry === "string" && allowed.has(entry)) {
          continue;
        }
        violations.push({
          rule,
          path: `/${field}/${i}`,
          message: `invalid manifest.${field} entry: ${describeEntry(entry)}`
        });
      }
      return violations;
    }
  };
}

// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/contract-tests/permissions-rules.js
var HOST_LABEL = `[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?`;
var HOST_LENGTH_LOOKAHEAD = `(?=[^:]{1,253}(?::|$))`;
var PORT_SUFFIX = String.raw`(?::(?:6553[0-5]|655[0-2]\d|65[0-4]\d{2}|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3}))?`;
var NETWORK_ENTRY = new RegExp(String.raw`^${HOST_LENGTH_LOOKAHEAD}${HOST_LABEL}(?:\.${HOST_LABEL})*${PORT_SUFFIX}$`);
var NETWORK_ALL_NUMERIC = /^\d+(\.\d+)*(:\d*)?$/;
var PATH_ENTRY = /^(?!(?:[^/\\]*[/\\])*\.\.(?:[/\\]|$))[\s\S]+$/;
var PERMISSION_KEYS = new Set(["network", "filesystem"]);
var PATH_LISTS = ["read", "write"];
var FILESYSTEM_KEYS = new Set(["read", "write"]);
function isNetworkEntry(entry) {
  return typeof entry === "string" && NETWORK_ENTRY.test(entry) && !NETWORK_ALL_NUMERIC.test(entry);
}
function isPathEntry(entry) {
  return typeof entry === "string" && PATH_ENTRY.test(entry);
}
function permissionsObject(manifest) {
  const value = manifest["permissions"];
  return isRecord(value) ? value : undefined;
}
function filesystemObject(manifest) {
  const value = permissionsObject(manifest)?.["filesystem"];
  return isRecord(value) ? value : undefined;
}
function unknownKeyViolations(rule, object, allowed, base, label) {
  return Object.keys(object).filter((key) => !allowed.has(key)).map((key) => ({
    rule,
    path: `${base}/${escapePointerToken(key)}`,
    message: `unknown ${label} key: ${key}`
  }));
}
function entryViolations(rule, list, base, valid, label) {
  const violations = [];
  for (let i = 0;i < list.length; i++) {
    const entry = list[i];
    if (!valid(entry)) {
      violations.push({
        rule,
        path: `${base}/${i}`,
        message: `invalid ${label}: ${describeEntry(entry)}`
      });
    }
  }
  return violations;
}
var PERMISSIONS_TYPE = {
  id: "manifest.permissions.type",
  field: "permissions",
  supersedes: [
    "manifest.permissions.entry",
    "manifest.permissions.key",
    "manifest.permissions.network",
    "manifest.permissions.networkentry",
    "manifest.permissions.filesystem",
    "manifest.permissions.filesystemkey",
    "manifest.permissions.paths",
    "manifest.permissions.pathentry"
  ],
  check: (manifest) => {
    const value = manifest["permissions"];
    return Array.isArray(value) || isRecord(value) ? [] : [
      {
        rule: "manifest.permissions.type",
        path: "/permissions",
        message: "manifest.permissions must be an object or an array"
      }
    ];
  }
};
var PERMISSIONS_KEY = {
  id: "manifest.permissions.key",
  field: "permissions",
  check: (manifest) => {
    const value = permissionsObject(manifest);
    return value === undefined ? [] : unknownKeyViolations("manifest.permissions.key", value, PERMISSION_KEYS, "/permissions", "manifest.permissions");
  }
};
var PERMISSIONS_NETWORK = {
  id: "manifest.permissions.network",
  field: "permissions",
  supersedes: ["manifest.permissions.networkentry"],
  check: (manifest) => {
    const value = permissionsObject(manifest)?.["network"];
    return value === undefined || Array.isArray(value) ? [] : [
      {
        rule: "manifest.permissions.network",
        path: "/permissions/network",
        message: "manifest.permissions.network must be an array"
      }
    ];
  }
};
var PERMISSIONS_NETWORK_ENTRY = {
  id: "manifest.permissions.networkentry",
  field: "permissions",
  check: (manifest) => {
    const value = permissionsObject(manifest)?.["network"];
    return Array.isArray(value) ? entryViolations("manifest.permissions.networkentry", value, "/permissions/network", isNetworkEntry, "manifest.permissions.network entry") : [];
  }
};
var PERMISSIONS_FILESYSTEM = {
  id: "manifest.permissions.filesystem",
  field: "permissions",
  supersedes: [
    "manifest.permissions.filesystemkey",
    "manifest.permissions.paths",
    "manifest.permissions.pathentry"
  ],
  check: (manifest) => {
    const value = permissionsObject(manifest)?.["filesystem"];
    return value === undefined || isRecord(value) ? [] : [
      {
        rule: "manifest.permissions.filesystem",
        path: "/permissions/filesystem",
        message: "manifest.permissions.filesystem must be an object"
      }
    ];
  }
};
var PERMISSIONS_FILESYSTEM_KEY = {
  id: "manifest.permissions.filesystemkey",
  field: "permissions",
  check: (manifest) => {
    const value = filesystemObject(manifest);
    return value === undefined ? [] : unknownKeyViolations("manifest.permissions.filesystemkey", value, FILESYSTEM_KEYS, "/permissions/filesystem", "manifest.permissions.filesystem");
  }
};
var PERMISSIONS_PATHS = {
  id: "manifest.permissions.paths",
  field: "permissions",
  supersedes: ["manifest.permissions.pathentry"],
  check: (manifest) => {
    const value = filesystemObject(manifest);
    if (value === undefined) {
      return [];
    }
    const violations = [];
    for (const key of PATH_LISTS) {
      const list = value[key];
      if (list !== undefined && !Array.isArray(list)) {
        violations.push({
          rule: "manifest.permissions.paths",
          path: `/permissions/filesystem/${key}`,
          message: `manifest.permissions.filesystem.${key} must be an array`
        });
      }
    }
    return violations;
  }
};
var PERMISSIONS_PATH_ENTRY = {
  id: "manifest.permissions.pathentry",
  field: "permissions",
  check: (manifest) => {
    const value = filesystemObject(manifest);
    if (value === undefined) {
      return [];
    }
    if (PATH_LISTS.some((key) => value[key] !== undefined && !Array.isArray(value[key]))) {
      return [];
    }
    const violations = [];
    for (const key of PATH_LISTS) {
      const list = value[key];
      if (Array.isArray(list)) {
        appendAll(violations, entryViolations("manifest.permissions.pathentry", list, `/permissions/filesystem/${key}`, isPathEntry, `manifest.permissions.filesystem.${key} entry`));
      }
    }
    return violations;
  }
};

// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/contract-version.js
var CONTRACT_VERSION_PATTERN = /^[1-9][0-9]*$/;

// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/contract-tests/runtime-rules.js
var SEMVER_PREFIX = /^[0-9]+\.[0-9]+\.[0-9]+/;
var RUNTIME_ENUM = {
  id: "manifest.runtime.enum",
  field: "runtime",
  check: (manifest) => manifest["runtime"] === "bun" || manifest["runtime"] === "node" || manifest["runtime"] === "python" ? [] : [
    {
      rule: "manifest.runtime.enum",
      path: "/runtime",
      message: 'manifest.runtime must be "bun", "node", or "python"'
    }
  ]
};
var MIN_VERSION_REQUIRED = {
  id: "manifest.minNimbusVersion.required",
  field: "minNimbusVersion",
  supersedes: ["manifest.minNimbusVersion.semver"],
  check: (manifest) => isNonBlankString(manifest["minNimbusVersion"]) ? [] : [
    {
      rule: "manifest.minNimbusVersion.required",
      path: "/minNimbusVersion",
      message: "manifest.minNimbusVersion is required"
    }
  ]
};
var MIN_VERSION_SEMVER = {
  id: "manifest.minNimbusVersion.semver",
  field: "minNimbusVersion",
  check: (manifest) => {
    const value = manifest["minNimbusVersion"];
    if (!isNonBlankString(value) || SEMVER_PREFIX.test(trimBlank(value))) {
      return [];
    }
    return [
      {
        rule: "manifest.minNimbusVersion.semver",
        path: "/minNimbusVersion",
        message: "manifest.minNimbusVersion must start with semver x.y.z"
      }
    ];
  }
};
var CONTRACT_VERSIONS_TYPE = {
  id: "manifest.contractVersions.type",
  field: "contractVersions",
  supersedes: ["manifest.contractVersions.nonempty", "manifest.contractVersions.entry"],
  check: (manifest) => {
    const value = manifest["contractVersions"];
    return value === undefined || Array.isArray(value) ? [] : [
      {
        rule: "manifest.contractVersions.type",
        path: "/contractVersions",
        message: "manifest.contractVersions must be an array"
      }
    ];
  }
};
var CONTRACT_VERSIONS_NONEMPTY = {
  id: "manifest.contractVersions.nonempty",
  field: "contractVersions",
  check: (manifest) => {
    const value = manifest["contractVersions"];
    return Array.isArray(value) && value.length === 0 ? [
      {
        rule: "manifest.contractVersions.nonempty",
        path: "/contractVersions",
        message: "manifest.contractVersions must declare at least one version when present"
      }
    ] : [];
  }
};
var CONTRACT_VERSIONS_ENTRY = {
  id: "manifest.contractVersions.entry",
  field: "contractVersions",
  check: (manifest) => {
    const value = manifest["contractVersions"];
    if (!Array.isArray(value)) {
      return [];
    }
    const violations = [];
    const seen = new Set;
    for (let i = 0;i < value.length; i++) {
      const entry = value[i];
      if (typeof entry !== "string" || !CONTRACT_VERSION_PATTERN.test(entry)) {
        violations.push({
          rule: "manifest.contractVersions.entry",
          path: `/contractVersions/${i}`,
          message: `invalid manifest.contractVersions entry: ${describeEntry(entry)}`
        });
        continue;
      }
      if (seen.has(entry)) {
        violations.push({
          rule: "manifest.contractVersions.entry",
          path: `/contractVersions/${i}`,
          message: `duplicate manifest.contractVersions entry: ${entry}`
        });
        continue;
      }
      seen.add(entry);
    }
    return violations;
  }
};

// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/contract-tests/manifest-rules.js
var PERMS = new Set(["read", "write", "delete"]);
var HITL = new Set(["write", "delete"]);
var REQUIRED_STRING_FIELDS = [
  "id",
  "displayName",
  "version",
  "description",
  "author",
  "entrypoint"
];
var MANIFEST_RULES = [
  ...REQUIRED_STRING_FIELDS.map(requiredStringRule),
  RUNTIME_ENUM,
  PERMISSIONS_TYPE,
  arrayEntryRule("permissions", PERMS),
  PERMISSIONS_KEY,
  PERMISSIONS_NETWORK,
  PERMISSIONS_NETWORK_ENTRY,
  PERMISSIONS_FILESYSTEM,
  PERMISSIONS_FILESYSTEM_KEY,
  PERMISSIONS_PATHS,
  PERMISSIONS_PATH_ENTRY,
  arrayTypeRule("hitlRequired"),
  arrayEntryRule("hitlRequired", HITL),
  MIN_VERSION_REQUIRED,
  MIN_VERSION_SEMVER,
  CONTRACT_VERSIONS_TYPE,
  CONTRACT_VERSIONS_NONEMPTY,
  CONTRACT_VERSIONS_ENTRY
];
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/contract-tests/row-data-tools.js
var ROW_DATA_TOOL_SEGMENTS = new Set([
  "query",
  "queries",
  "row",
  "rows",
  "cell",
  "cells",
  "record",
  "records",
  "event",
  "events",
  "result",
  "results",
  "tabledata",
  "scan",
  "sample",
  "samples",
  "select",
  "values",
  "preview",
  "head",
  "dump",
  "export",
  "download"
]);
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/crypto/canonical-json.js
class NonIntegerNumberInManifest extends Error {
  name = "NonIntegerNumberInManifest";
}

class UnsupportedManifestValueType extends Error {
  name = "UnsupportedManifestValueType";
}

class ManifestNestedTooDeep extends Error {
  name = "ManifestNestedTooDeep";
}
var MAX_DEPTH = 32;
function canonicalize(value, depth = 0) {
  if (depth > MAX_DEPTH)
    throw new ManifestNestedTooDeep;
  if (value === null)
    return "null";
  if (value === true)
    return "true";
  if (value === false)
    return "false";
  if (typeof value === "string") {
    return JSON.stringify(value.normalize("NFC"));
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value))
      throw new NonIntegerNumberInManifest;
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v, depth + 1)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value;
    const keys = Object.keys(obj).sort((a, b) => a < b ? -1 : 1);
    return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k], depth + 1)}`).join(",") + "}";
  }
  throw new UnsupportedManifestValueType;
}
function canonicalizeManifest(manifest) {
  const clone = { ...manifest };
  delete clone["signature"];
  return new TextEncoder().encode(canonicalize(clone));
}
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/crypto/verify-signature.js
class PublisherKeyMismatch extends Error {
  name = "PublisherKeyMismatch";
}

class SignatureInvalidFormat extends Error {
  name = "SignatureInvalidFormat";
}

class SignatureInvalid extends Error {
  name = "SignatureInvalid";
}
function decodeBase64(s) {
  return new Uint8Array(Buffer.from(s, "base64"));
}
function constantTimeBytesEqual(a, b) {
  if (a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0;i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}
async function verifyManifestSignature(manifest, resolvedPubkey) {
  if (manifest.publisher === undefined || manifest.signature === undefined) {
    throw new Error("verifyManifestSignature called on unsigned manifest — caller must check first");
  }
  if (resolvedPubkey.length !== 32)
    throw new SignatureInvalidFormat;
  const declaredPubkey = decodeBase64(manifest.publisher.key);
  if (declaredPubkey.length !== 32)
    throw new SignatureInvalidFormat;
  if (!constantTimeBytesEqual(declaredPubkey, resolvedPubkey)) {
    throw new PublisherKeyMismatch;
  }
  const sig = decodeBase64(manifest.signature);
  if (sig.length !== 64)
    throw new SignatureInvalidFormat;
  const canonical = canonicalizeManifest(manifest);
  const cryptoKey = await crypto.subtle.importKey("raw", new Uint8Array(resolvedPubkey), { name: "Ed25519" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("Ed25519", cryptoKey, new Uint8Array(sig), new Uint8Array(canonical));
  if (!ok)
    throw new SignatureInvalid;
}
var ED25519_PKCS8_PREFIX = new Uint8Array([
  48,
  46,
  2,
  1,
  0,
  48,
  5,
  6,
  3,
  43,
  101,
  112,
  4,
  34,
  4,
  32
]);
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/internal/whitespace.js
var NORMATIVE_WHITESPACE = new Set([
  9,
  10,
  11,
  12,
  13,
  32,
  160,
  5760,
  8192,
  8193,
  8194,
  8195,
  8196,
  8197,
  8198,
  8199,
  8200,
  8201,
  8202,
  8232,
  8233,
  8239,
  8287,
  12288,
  65279
]);
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/distribution-channel.js
var KNOWN_CHANNELS = new Set([
  "homebrew",
  "scoop",
  "winget",
  "apt",
  "yum",
  "msi",
  "pkg",
  "desktop"
]);
var BOM = String.fromCodePoint(65279);
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/item-types.js
var KNOWN_ITEM_TYPES = [
  "account",
  "api_endpoint",
  "app",
  "application",
  "board",
  "bookmark",
  "build",
  "ci_run",
  "code_issue",
  "code_symbol",
  "conversation",
  "dag",
  "dashboard",
  "data_model",
  "data_pipeline",
  "data_quality_test",
  "deal",
  "dependency",
  "deployment",
  "design",
  "email",
  "event",
  "feature_flag",
  "file",
  "finding",
  "folder",
  "git_commit",
  "highlight",
  "incident",
  "index",
  "invoice",
  "issue",
  "job",
  "job_posting",
  "k8s_workload",
  "lambda_function",
  "log_group",
  "meeting",
  "message",
  "ml_model",
  "model",
  "monitor",
  "obsidian_note",
  "opportunity",
  "page",
  "photo",
  "posting",
  "pr",
  "project",
  "question",
  "reference",
  "release",
  "report",
  "resource",
  "saved_query",
  "sink",
  "site",
  "story",
  "subscription",
  "sync_heartbeat",
  "table",
  "ticket",
  "time_off",
  "transaction",
  "transcript",
  "vulnerability",
  "web_clip",
  "worker"
];
var KNOWN = new Set(KNOWN_ITEM_TYPES);
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/ipc/ndjson-line-reader.js
var IPC_MAX_LINE_BYTES = 1024 * 1024;
// ../../../node_modules/.bun/@nimbus-dev+sdk@4.2.0/node_modules/@nimbus-dev/sdk/dist/testing/sandbox-protocol.js
var NETWORK_BLOCKED_CODES = new Set([
  "ECONNREFUSED",
  "EPERM",
  "EHOSTUNREACH",
  "ENETUNREACH"
]);
var FS_DENIED_CODES = new Set(["EACCES", "EPERM", "EBUSY"]);
// ../../registry-format/src/index-format.ts
var import_tweetnacl3 = __toESM(require_nacl_fast(), 1);

// ../../registry-format/src/json-file.ts
function decodeJsonFile(bytes, name, maxBytes, invalid) {
  if (bytes.byteLength > maxBytes) {
    throw new RegistryError("ERR_REGISTRY_TOO_LARGE", `${name} exceeds ${String(maxBytes)} bytes`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw invalid(`${name} is not valid UTF-8`);
  }
  if (text.startsWith("\uFEFF"))
    text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch {
    throw invalid(`${name} is not valid JSON`);
  }
}

// ../../registry-format/src/manifest.ts
var import_semver = __toESM(require_semver2(), 1);

// ../../registry-format/src/manifest-credentials.ts
var SYNC_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
var CREDENTIAL_ENV_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
var RESERVED_ENV_PREFIXES = ["NIMBUS_", "BUN_", "NODE_", "LD_", "DYLD_"];
var RESERVED_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT"
]);
function asPlainObject(value, what) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`extension manifest ${what} must be an object`);
  }
  return value;
}
function rejectUnknownKeys(o, allowed, what) {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) {
      throw new Error(`extension manifest ${what} has unknown key: ${k}`);
    }
  }
}
function isReservedEnv(env) {
  return RESERVED_ENV_NAMES.has(env) || isExtensionBaselineEnvKey(env) || RESERVED_ENV_PREFIXES.some((p) => env.startsWith(p));
}
function parseCredentials(value) {
  if (value === undefined)
    return;
  const o = asPlainObject(value, "credentials");
  const out = {};
  const seenEnv = new Set;
  for (const [name, entry] of Object.entries(o)) {
    if (!SYNC_NAME_RE.test(name)) {
      throw new Error(`extension manifest credentials name must match [a-z][a-z0-9_]{0,31}: ${name}`);
    }
    const e = asPlainObject(entry, `credentials.${name}`);
    rejectUnknownKeys(e, ["env"], `credentials.${name}`);
    const env = e["env"];
    if (typeof env !== "string" || !CREDENTIAL_ENV_RE.test(env) || isReservedEnv(env)) {
      throw new Error(`extension manifest credentials.${name}.env must match [A-Z][A-Z0-9_]{0,63} and not be a reserved variable`);
    }
    if (seenEnv.has(env)) {
      throw new Error(`extension manifest credentials has duplicate env var: ${env}`);
    }
    seenEnv.add(env);
    out[name] = { env };
  }
  return out;
}

// ../../registry-format/src/permissions-validator.ts
var HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
var DEFAULT_NETWORK_PORT = 443;
function parseNetworkEntry(entry) {
  const idx = entry.lastIndexOf(":");
  if (idx === -1) {
    return { host: entry, port: DEFAULT_NETWORK_PORT };
  }
  return { host: entry.slice(0, idx), port: Number(entry.slice(idx + 1)) };
}
function validateAndNormalizePermissions(input) {
  if (Array.isArray(input)) {
    return { network: [], filesystem: { read: [], write: [] } };
  }
  if (typeof input !== "object" || input === null) {
    throw new TypeError("permissions must be an object or legacy string[]");
  }
  const obj = input;
  for (const key of Object.keys(obj)) {
    if (key !== "network" && key !== "filesystem") {
      throw new Error(`unknown permission key: ${key}`);
    }
  }
  const network = validateNetwork(obj["network"]);
  const filesystem = validateFilesystem(obj["filesystem"]);
  return { network, filesystem };
}
function validateNetworkPort(portStr, entry) {
  if (!/^\d{1,5}$/.test(portStr)) {
    throw new Error(`permissions.network: ${entry} has a non-numeric port`);
  }
  const port = Number(portStr);
  if (port < 1 || port > 65535) {
    throw new Error(`permissions.network: ${entry} port must be in 1..65535`);
  }
}
function validateNetworkEntry(entry) {
  if (typeof entry !== "string") {
    throw new TypeError("permissions.network entries must be strings");
  }
  const colon = entry.lastIndexOf(":");
  const host = colon === -1 ? entry : entry.slice(0, colon);
  if (!HOSTNAME_RE.test(host)) {
    throw new Error(`permissions.network: ${entry} is not a valid RFC 1123 hostname`);
  }
  if (colon !== -1) {
    validateNetworkPort(entry.slice(colon + 1), entry);
  }
  return entry;
}
function validateNetwork(input) {
  if (input === undefined)
    return [];
  if (!Array.isArray(input))
    throw new TypeError("permissions.network must be an array");
  return input.map(validateNetworkEntry);
}
function validateFilesystem(input) {
  if (input === undefined)
    return { read: [], write: [] };
  if (typeof input !== "object" || input === null) {
    throw new TypeError("permissions.filesystem must be an object");
  }
  const obj = input;
  for (const key of Object.keys(obj)) {
    if (key !== "read" && key !== "write") {
      throw new Error(`unknown permissions.filesystem key: ${key}`);
    }
  }
  return {
    read: validatePathList(obj["read"], "permissions.filesystem.read"),
    write: validatePathList(obj["write"], "permissions.filesystem.write")
  };
}
function validatePathList(input, label) {
  if (input === undefined)
    return [];
  if (!Array.isArray(input))
    throw new TypeError(`${label} must be an array`);
  const out = [];
  for (const entry of input) {
    if (typeof entry !== "string") {
      throw new TypeError(`${label} entries must be strings`);
    }
    if (entry.split("/").includes("..") || entry.split("\\").includes("..")) {
      throw new Error(`${label}: ${entry} contains '..'`);
    }
    out.push(entry);
  }
  return out;
}

// ../../registry-format/src/manifest.ts
var DEFAULT_EXTENSION_ENTRY = "dist/index.js";
function isStarterPack(m) {
  return m.kind === "starter-pack";
}
function extensionEntryRelPath(manifest) {
  if (isStarterPack(manifest))
    return PACKAGE_MANIFEST_FILE;
  return manifest.entry !== undefined && manifest.entry !== "" ? manifest.entry : DEFAULT_EXTENSION_ENTRY;
}
var OFFICIAL_REGISTRY_NAME = "nimbus-official";
var CONNECTOR_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
var PUBLISHER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
var PUBLISHER_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
var SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/;
function parsePublisher(value) {
  if (value === undefined)
    return;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("extension manifest publisher must be an object");
  }
  const o = value;
  const allowed = new Set(["id", "key"]);
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) {
      throw new Error(`extension manifest publisher has unknown key: ${k}`);
    }
  }
  const id = typeof o["id"] === "string" ? o["id"].trim() : "";
  if (id === "" || id.length > 64 || !PUBLISHER_ID_RE.test(id)) {
    throw new Error("extension manifest publisher.id is required and must match [a-z0-9][a-z0-9._-]* (max 64 chars)");
  }
  const key = typeof o["key"] === "string" ? o["key"].trim() : "";
  if (!PUBLISHER_KEY_RE.test(key)) {
    throw new Error("extension manifest publisher.key must be 44-char base64 of a 32-byte Ed25519 public key");
  }
  return { id, key };
}
function parseSignature(value) {
  if (value === undefined)
    return;
  if (typeof value !== "string")
    throw new Error("extension manifest signature must be a string");
  if (!SIGNATURE_RE.test(value)) {
    throw new Error("extension manifest signature must be 88-char base64 of a 64-byte Ed25519 signature");
  }
  return value;
}
var CHANGELOG_MAX_BYTES = 4096;
function parseUpdateChannel(value) {
  if (value === undefined)
    return "stable";
  if (value !== "stable" && value !== "beta") {
    throw new Error(`extension manifest updateChannel must be "stable" or "beta" (got: ${JSON.stringify(value)})`);
  }
  return value;
}
function parseChangelog(value) {
  if (value === undefined)
    return;
  if (typeof value !== "string") {
    throw new TypeError("extension manifest changelog must be a string");
  }
  const normalized = value.normalize("NFC");
  const bytes = Buffer.byteLength(normalized, "utf8");
  if (bytes > CHANGELOG_MAX_BYTES) {
    throw new Error(`extension manifest changelog must be ≤ 4 KiB after NFC normalization (got ${bytes} bytes)`);
  }
  return normalized;
}
var ROOT_KEY_FINGERPRINT_RE = /^[0-9a-f]{32}$/;
function parseDependencyRange(depId, range, what) {
  if (typeof range !== "string" || range.trim() === "") {
    throw new Error(`extension manifest ${what} must be a non-empty string`);
  }
  if (import_semver.default.validRange(range) === null) {
    throw new Error(`extension manifest dependsOn.${depId} is not a valid semver range: ${range}`);
  }
  return range;
}
function isHttpsUrl(v) {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
}
function parseDependencyObject(depId, o) {
  const what = `dependsOn.${depId}`;
  rejectUnknownKeys(o, ["range", "registry", "rootKeyFingerprint"], what);
  const range = parseDependencyRange(depId, o["range"], `${what}.range`);
  const registry = o["registry"];
  if (registry !== undefined && (typeof registry !== "string" || registry !== OFFICIAL_REGISTRY_NAME && !isHttpsUrl(registry))) {
    throw new Error(`extension manifest ${what}.registry must be an https URL or "${OFFICIAL_REGISTRY_NAME}"`);
  }
  const fp = o["rootKeyFingerprint"];
  if (fp !== undefined) {
    if (registry === undefined) {
      throw new Error(`extension manifest ${what}.rootKeyFingerprint requires registry`);
    }
    if (typeof fp !== "string" || !ROOT_KEY_FINGERPRINT_RE.test(fp.toLowerCase())) {
      throw new Error(`extension manifest ${what}.rootKeyFingerprint must be 32 hex characters`);
    }
  }
  return {
    range,
    ...registry === undefined ? {} : { registry },
    ...typeof fp === "string" ? { rootKeyFingerprint: fp.toLowerCase() } : {}
  };
}
function isPlainObject2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseDependsOn(value) {
  if (value === undefined)
    return;
  if (!isPlainObject2(value)) {
    throw new Error("extension manifest dependsOn must be an object");
  }
  const out = {};
  for (const [depId, spec] of Object.entries(value)) {
    if (depId.trim() === "") {
      throw new Error("extension manifest dependsOn keys must be non-empty strings");
    }
    out[depId] = isPlainObject2(spec) ? parseDependencyObject(depId, spec) : { range: parseDependencyRange(depId, spec, `dependsOn.${depId}`) };
  }
  return Object.keys(out).length === 0 ? undefined : out;
}
var MIN_SYNC_INTERVAL_SECONDS = 60;
function parseSync(value) {
  if (value === undefined)
    return;
  const o = asPlainObject(value, "sync");
  rejectUnknownKeys(o, ["contract", "intervalSeconds", "itemTypes"], "sync");
  if (o["contract"] !== "1") {
    throw new Error('extension manifest sync.contract must be exactly "1"');
  }
  const interval = o["intervalSeconds"];
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < MIN_SYNC_INTERVAL_SECONDS) {
    throw new Error(`extension manifest sync.intervalSeconds must be an integer >= ${MIN_SYNC_INTERVAL_SECONDS}`);
  }
  const types = o["itemTypes"];
  if (!Array.isArray(types) || types.length === 0 || !types.every((t) => typeof t === "string" && SYNC_NAME_RE.test(t))) {
    throw new Error("extension manifest sync.itemTypes must be a non-empty array of [a-z][a-z0-9_]{0,31} names");
  }
  return { contract: "1", intervalSeconds: interval, itemTypes: [...types] };
}
function parseKind(value) {
  if (value === undefined)
    return "extension";
  if (value !== "extension" && value !== "starter-pack") {
    throw new Error(`extension manifest kind must be "extension" or "starter-pack" (got: ${JSON.stringify(value)})`);
  }
  return value;
}
function parseRequires(value) {
  if (value === undefined)
    return;
  const o = asPlainObject(value, "requires");
  rejectUnknownKeys(o, ["connectors"], "requires");
  const connectors = o["connectors"];
  if (!Array.isArray(connectors) || connectors.length === 0) {
    throw new Error("extension manifest requires.connectors must be non-empty array");
  }
  const ids = [];
  for (const [i, c] of connectors.entries()) {
    if (typeof c !== "string" || !CONNECTOR_ID_RE.test(c)) {
      throw new Error(`extension manifest requires.connectors[${i}] must match [a-z][a-z0-9_-]{0,63}`);
    }
    ids.push(c);
  }
  return { connectors: [...new Set(ids)].sort(codeUnitCompare) };
}
function grantsAnyPermission(raw) {
  if (raw === undefined)
    return false;
  if (!isPlainObject2(raw))
    return true;
  const isEmptyList = (v) => v === undefined || Array.isArray(v) && v.length === 0;
  if (!isEmptyList(raw["network"]))
    return true;
  const fs = raw["filesystem"];
  if (fs === undefined)
    return false;
  return !isPlainObject2(fs) || !isEmptyList(fs["read"]) || !isEmptyList(fs["write"]);
}
function assertStarterPackShape(o, blocks) {
  if (o["entry"] !== undefined || o["entrypoint"] !== undefined) {
    throw new Error("extension manifest: a starter pack must not declare entry or entrypoint");
  }
  if (grantsAnyPermission(o["permissions"])) {
    throw new Error("extension manifest: a starter pack must not declare permissions");
  }
  for (const key of ["sync", "credentials", "contractVersions"]) {
    if (o[key] !== undefined) {
      throw new Error(`extension manifest: a starter pack must not declare ${key}`);
    }
  }
  if (blocks.dependsOn === undefined && blocks.requires === undefined) {
    throw new Error("extension manifest: a starter pack must declare dependsOn or requires");
  }
}
function parseEntry(o) {
  const raw = typeof o["entry"] === "string" ? o["entry"] : o["entrypoint"];
  return typeof raw === "string" ? raw.trim().replaceAll("\\", "/") : undefined;
}
function rawManifestEntryRelPath(raw) {
  if (raw["kind"] === "starter-pack")
    return PACKAGE_MANIFEST_FILE;
  const entry = parseEntry(raw);
  return extensionEntryRelPath(entry === undefined ? {} : { entry });
}
function parseManifestObject(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("extension manifest is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("extension manifest must be a JSON object");
  }
  return parsed;
}
function parseOptionalBlocks(o) {
  const changelog = parseChangelog(o["changelog"]);
  const dependsOn = parseDependsOn(o["dependsOn"]);
  const sync = parseSync(o["sync"]);
  const credentials = parseCredentials(o["credentials"]);
  const requires = parseRequires(o["requires"]);
  const contractVersions = parseContractVersions(o["contractVersions"]);
  return {
    ...changelog === undefined ? {} : { changelog },
    ...dependsOn === undefined ? {} : { dependsOn },
    ...sync === undefined ? {} : { sync },
    ...credentials === undefined ? {} : { credentials },
    ...requires === undefined ? {} : { requires },
    ...contractVersions === undefined ? {} : { contractVersions }
  };
}
function parseExtensionManifestForRegistry(text) {
  const o = parseManifestObject(text);
  const id = typeof o["id"] === "string" ? o["id"].trim() : "";
  const version = typeof o["version"] === "string" ? o["version"].trim() : "";
  if (id === "" || version === "") {
    throw new Error("extension manifest requires non-empty id and version");
  }
  const name = typeof o["name"] === "string" ? o["name"].trim() : undefined;
  const entry = parseEntry(o);
  const publisher = parsePublisher(o["publisher"]);
  const signature = parseSignature(o["signature"]);
  if (publisher === undefined !== (signature === undefined)) {
    throw new Error("extension manifest must have publisher and signature together, or neither");
  }
  const updateChannel = parseUpdateChannel(o["updateChannel"]);
  const kind = parseKind(o["kind"]);
  const blocks = parseOptionalBlocks(o);
  if (kind === "starter-pack")
    assertStarterPackShape(o, blocks);
  const isPreT2Legacy = Array.isArray(o["permissions"]);
  const permissions = validateAndNormalizePermissions(o["permissions"] === undefined ? {} : o["permissions"]);
  return {
    manifest: {
      id,
      version,
      ...name !== undefined && name !== "" ? { name } : {},
      ...entry !== undefined && entry !== "" ? { entry } : {},
      permissions,
      ...publisher === undefined ? {} : { publisher },
      ...signature === undefined ? {} : { signature },
      updateChannel,
      ...blocks,
      kind
    },
    isPreT2Legacy
  };
}

// ../../registry-format/src/semver.ts
var import_semver2 = __toESM(require_semver2(), 1);
var NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;
var ID_CHARS_RE = /^[0-9A-Za-z-]+$/;
var ALL_DIGITS_RE = /^\d+$/;
function isPrereleaseId(id) {
  return ID_CHARS_RE.test(id) && (NUMERIC_ID_RE.test(id) || !ALL_DIGITS_RE.test(id));
}
function isBuildId(id) {
  return ID_CHARS_RE.test(id);
}
function splitFirst(s, sep) {
  const at = s.indexOf(sep);
  return at === -1 ? [s, undefined] : [s.slice(0, at), s.slice(at + 1)];
}
function isValidSemver(v) {
  const [head, build] = splitFirst(v, "+");
  if (build !== undefined && !build.split(".").every(isBuildId))
    return false;
  const [core, pre] = splitFirst(head, "-");
  if (pre !== undefined && !pre.split(".").every(isPrereleaseId))
    return false;
  const parts = core.split(".");
  return parts.length === 3 && parts.every((p) => NUMERIC_ID_RE.test(p));
}
function compareVersionsDesc(a, b) {
  return import_semver2.default.rcompare(a, b);
}

// ../../registry-format/src/role-pack.ts
var ALLOWED_KEYS = new Set([
  "schema",
  "id",
  "name",
  "version",
  "description",
  "roles",
  "suggestedConnectors",
  "members",
  "defaults"
]);

// ../../registry-format/src/trust-feed.ts
import { createHash as createHash3, sign as sign2 } from "node:crypto";
var import_tweetnacl2 = __toESM(require_nacl_fast(), 1);

// ../../registry-format/src/ed25519-seed.ts
import { createPrivateKey } from "node:crypto";
var PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
function privateKeyFromSeed(seed) {
  if (seed.byteLength !== 32)
    throw new Error("Ed25519 seed must be 32 bytes");
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8"
  });
}

// ../../registry-format/src/trust-statement.ts
import { createHash as createHash2, sign } from "node:crypto";
var import_tweetnacl = __toESM(require_nacl_fast(), 1);
var TRUST_STATEMENT_KINDS = [
  "key.revoke",
  "extension.takedown",
  "key.rotate",
  "publisher.verified"
];
var MAX_STATEMENT_REASON_CHARS = 500;
var MAX_TAKEDOWN_VERSIONS = 100;
var MAX_VERIFIED_KEYS = 10;
var KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
var SIGNATURE_RE2 = /^[A-Za-z0-9+/]{86}==$/;
var FINGERPRINT_RE = /^[0-9a-f]{32}$/;
var GITHUB_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
function invalid2(detail) {
  return new RegistryError("ERR_TRUST_STATEMENT_INVALID", detail);
}
function asObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid2("a statement must be an object");
  }
  return value;
}
function str(o, key) {
  const v = o[key];
  if (typeof v !== "string" || v === "")
    throw invalid2(`${key} must be a non-empty string`);
  return v;
}
function matching(o, key, re) {
  const v = str(o, key);
  if (!re.test(v))
    throw invalid2(`${key} is malformed`);
  return v;
}
function timestamp(o, key) {
  const v = str(o, key);
  if (Number.isNaN(Date.parse(v)))
    throw invalid2(`${key} is not a timestamp`);
  return v;
}
function publisherId(o) {
  const v = str(o, "publisherId");
  if (v.length > 64 || !PUBLISHER_ID_RE.test(v))
    throw invalid2("publisherId is malformed");
  return v;
}
function reason(o) {
  const v = str(o, "reason");
  if ([...v].length > MAX_STATEMENT_REASON_CHARS) {
    throw invalid2(`reason exceeds ${String(MAX_STATEMENT_REASON_CHARS)} characters`);
  }
  return v;
}
function versions(o) {
  const v = o["versions"];
  if (v === "*")
    return v;
  if (!Array.isArray(v) || v.length === 0) {
    throw invalid2('versions must be "*" or a non-empty list');
  }
  if (v.length > MAX_TAKEDOWN_VERSIONS) {
    throw invalid2(`versions lists more than ${String(MAX_TAKEDOWN_VERSIONS)} entries`);
  }
  const seen = new Set;
  for (const item of v) {
    if (typeof item !== "string" || !isValidSemver(item))
      throw invalid2("versions has a non-semver entry");
    if (seen.has(item))
      throw invalid2("versions has a duplicate entry");
    seen.add(item);
  }
  return v;
}
function verifiedKeys(o) {
  const v = o["keys"];
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_VERIFIED_KEYS) {
    throw invalid2(`keys must list 1 to ${String(MAX_VERIFIED_KEYS)} keys`);
  }
  const seen = new Set;
  for (const k of v) {
    if (typeof k !== "string" || !KEY_RE.test(k))
      throw invalid2("keys has a malformed key");
    if (seen.has(k))
      throw invalid2("keys has a duplicate key");
    seen.add(k);
  }
  return v;
}
function isKnownStatementKind(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return false;
  const kind = raw["kind"];
  return typeof kind === "string" && TRUST_STATEMENT_KINDS.includes(kind);
}
function parseTrustStatement(raw) {
  const o = asObject(raw);
  if (!isKnownStatementKind(o))
    throw invalid2("kind is not known");
  const base = {
    ...o,
    issuedAt: timestamp(o, "issuedAt"),
    signerKey: matching(o, "signerKey", KEY_RE),
    signature: matching(o, "signature", SIGNATURE_RE2)
  };
  switch (o["kind"]) {
    case "key.revoke":
      return {
        ...base,
        kind: "key.revoke",
        publisherId: publisherId(o),
        keyFingerprint: matching(o, "keyFingerprint", FINGERPRINT_RE),
        reason: reason(o)
      };
    case "extension.takedown": {
      const extensionId = str(o, "extensionId");
      try {
        assertSafeExtensionId(extensionId);
      } catch (e) {
        throw invalid2(`extensionId is not safe: ${e.message}`);
      }
      return {
        ...base,
        kind: "extension.takedown",
        extensionId,
        publisherId: publisherId(o),
        versions: versions(o),
        reason: reason(o)
      };
    }
    case "key.rotate": {
      const fromKey = matching(o, "fromKey", KEY_RE);
      const toKey = matching(o, "toKey", KEY_RE);
      if (fromKey === toKey)
        throw invalid2("fromKey and toKey are the same key");
      return { ...base, kind: "key.rotate", publisherId: publisherId(o), fromKey, toKey };
    }
    case "publisher.verified":
      return {
        ...base,
        kind: "publisher.verified",
        publisherId: publisherId(o),
        keys: verifiedKeys(o),
        github: matching(o, "github", GITHUB_HANDLE_RE),
        verifiedAt: timestamp(o, "verifiedAt")
      };
  }
}
function trustStatementSigningBytes(s) {
  const { signature: _omitted, ...rest } = s;
  return new TextEncoder().encode(canonicalize(rest));
}
function trustStatementId(s) {
  return createHash2("sha256").update(canonicalize(s)).digest("hex");
}
function signTrustStatement(s, seed) {
  return new Promise((resolve) => {
    const { signature: _omitted, ...rest } = s;
    const sig = sign(null, trustStatementSigningBytes(rest), privateKeyFromSeed(seed));
    resolve({ ...rest, signature: sig.toString("base64") });
  });
}
function signatureVerifies(s) {
  try {
    return import_tweetnacl.default.sign.detached.verify(trustStatementSigningBytes(s), new Uint8Array(Buffer.from(s.signature, "base64")), new Uint8Array(Buffer.from(s.signerKey, "base64")));
  } catch {
    return false;
  }
}
function verifyTrustStatement(s, opts) {
  if (!signatureVerifies(s))
    return null;
  let root = null;
  if (opts.nimbusRootKey !== undefined && s.signerKey === opts.nimbusRootKey)
    root = "nimbus";
  else if (opts.registryRootKey !== undefined && s.signerKey === opts.registryRootKey) {
    root = "registry";
  }
  switch (s.kind) {
    case "key.revoke":
      if (publisherKeyFingerprint(s.signerKey) === s.keyFingerprint)
        return "publisher";
      return root;
    case "extension.takedown":
      return root;
    case "publisher.verified":
      return root === "nimbus" ? "nimbus" : null;
    case "key.rotate":
      return s.signerKey === s.fromKey ? "publisher" : null;
  }
}

// ../../registry-format/src/trust-feed.ts
var MAX_TRUST_FEED_BYTES = 8 * 1024 * 1024;
var MAX_STATEMENTS_PER_DOCUMENT = 1e4;
var KEY_RE2 = /^[A-Za-z0-9+/]{43}=$/;
var SIGNATURE_RE3 = /^[A-Za-z0-9+/]{86}==$/;
function invalid3(detail) {
  return new RegistryError("ERR_TRUST_FEED_INVALID", detail);
}
function hasStringKind(entry) {
  return entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry["kind"] === "string";
}
function readStatementList(raw) {
  if (raw === undefined)
    return { statements: [], dropped: 0, unknownKinds: 0 };
  if (!Array.isArray(raw))
    return { statements: [], dropped: 1, unknownKinds: 0 };
  const statements = [];
  let dropped = Math.max(0, raw.length - MAX_STATEMENTS_PER_DOCUMENT);
  let unknownKinds = 0;
  for (const entry of raw.slice(0, MAX_STATEMENTS_PER_DOCUMENT)) {
    if (!hasStringKind(entry)) {
      dropped++;
      continue;
    }
    if (!isKnownStatementKind(entry)) {
      unknownKinds++;
      continue;
    }
    try {
      statements.push(parseTrustStatement(entry));
    } catch (err) {
      if (!(err instanceof RegistryError))
        throw err;
      dropped++;
    }
  }
  return { statements, dropped, unknownKinds };
}
function parseTrustFeed(bytes) {
  const raw = decodeJsonFile(bytes, "trust.json", MAX_TRUST_FEED_BYTES, invalid3);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid3("trust.json must be an object");
  }
  const o = raw;
  for (const k of ["format", "rootKey", "sequence", "generatedAt", "statements", "signature"]) {
    if (!(k in o))
      throw invalid3(`trust.json is missing key: ${k}`);
  }
  if (o["format"] !== 1)
    throw invalid3("unsupported trust feed format");
  const sequence = o["sequence"];
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) {
    throw invalid3("sequence must be a positive integer");
  }
  const rootKey = o["rootKey"];
  if (typeof rootKey !== "string" || !KEY_RE2.test(rootKey))
    throw invalid3("rootKey is malformed");
  const signature = o["signature"];
  if (typeof signature !== "string" || !SIGNATURE_RE3.test(signature)) {
    throw invalid3("signature is malformed");
  }
  const generatedAt = o["generatedAt"];
  if (typeof generatedAt !== "string" || Number.isNaN(Date.parse(generatedAt))) {
    throw invalid3("generatedAt is not a timestamp");
  }
  return {
    ...o,
    format: 1,
    rootKey,
    sequence,
    generatedAt,
    statements: o["statements"],
    signature
  };
}
function readTrustFeedStatements(feed) {
  const read = readStatementList(feed.statements);
  const verified = new Set;
  for (const s of read.statements) {
    if (s.kind !== "publisher.verified")
      continue;
    if (verified.has(s.publisherId)) {
      throw invalid3(`two publisher.verified entries for "${s.publisherId}"`);
    }
    verified.add(s.publisherId);
  }
  return read;
}
function trustFeedSigningBytes(feed) {
  const { signature: _omitted, ...rest } = feed;
  return new TextEncoder().encode(canonicalize(rest));
}
function verifyTrustFeedPinned(feed, pinnedRootKey) {
  return new Promise((resolve) => {
    if (feed.rootKey !== pinnedRootKey) {
      throw new RegistryError("ERR_TRUST_FEED_ROOT_KEY_CHANGED", "trust feed root key differs from the pinned key");
    }
    let ok;
    try {
      ok = import_tweetnacl2.default.sign.detached.verify(trustFeedSigningBytes(feed), new Uint8Array(Buffer.from(feed.signature, "base64")), new Uint8Array(Buffer.from(feed.rootKey, "base64")));
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new RegistryError("ERR_TRUST_FEED_SIGNATURE_INVALID", "trust feed signature does not verify");
    }
    resolve();
  });
}
function signTrustFeed(unsigned, seed) {
  return new Promise((resolve) => {
    const { signature: _omitted, ...rest } = unsigned;
    const sig = sign2(null, trustFeedSigningBytes(rest), privateKeyFromSeed(seed));
    resolve({ ...rest, signature: sig.toString("base64") });
  });
}

// ../../registry-format/src/index-format.ts
function decodeBase642(s) {
  return new Uint8Array(Buffer.from(s, "base64"));
}
var MAX_INDEX_BYTES = 8 * 1024 * 1024;
var HEX64_RE = /^[0-9a-f]{64}$/;
var KEY_RE3 = /^[A-Za-z0-9+/]{43}=$/;
var SIGNATURE_RE4 = /^[A-Za-z0-9+/]{86}==$/;
function invalid4(detail) {
  return new RegistryError("ERR_REGISTRY_INDEX_INVALID", detail);
}
function asObject2(value, what) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid4(`${what} must be an object`);
  }
  return value;
}
function requireKeys(o, keys, what) {
  for (const k of keys) {
    if (!(k in o))
      throw invalid4(`${what} is missing key: ${k}`);
  }
}
function str2(o, key, what) {
  const v = o[key];
  if (typeof v !== "string" || v === "")
    throw invalid4(`${what}.${key} must be a non-empty string`);
  return v;
}
function matching2(o, key, re, what) {
  const v = str2(o, key, what);
  if (!re.test(v))
    throw invalid4(`${what}.${key} is malformed`);
  return v;
}
function isoTimestamp(o, key, what) {
  const v = str2(o, key, what);
  if (Number.isNaN(Date.parse(v)))
    throw invalid4(`${what}.${key} is not a timestamp`);
  return v;
}
function parseVersionEntry(raw, id, version) {
  const what = `extensions.${id}.versions.${version}`;
  const o = asObject2(raw, what);
  requireKeys(o, [
    "channel",
    "name",
    "manifest",
    "manifestSha256",
    "package",
    "packageSha256",
    "packageSizeBytes",
    "entryHash",
    "publishedAt"
  ], what);
  const channel = o["channel"];
  if (channel !== "stable" && channel !== "beta")
    throw invalid4(`${what}.channel is not known`);
  const base = `extensions/${id}/${version}`;
  const manifest = str2(o, "manifest", what);
  if (manifest !== `${base}/manifest.json`)
    throw invalid4(`${what}.manifest is not canonical`);
  const pkg = str2(o, "package", what);
  if (pkg !== `${base}/package.tgz`)
    throw invalid4(`${what}.package is not canonical`);
  const size = o["packageSizeBytes"];
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
    throw invalid4(`${what}.packageSizeBytes must be a positive integer`);
  }
  return {
    ...o,
    channel,
    name: str2(o, "name", what),
    manifest,
    manifestSha256: matching2(o, "manifestSha256", HEX64_RE, what),
    package: pkg,
    packageSha256: matching2(o, "packageSha256", HEX64_RE, what),
    packageSizeBytes: size,
    entryHash: matching2(o, "entryHash", HEX64_RE, what),
    publishedAt: isoTimestamp(o, "publishedAt", what)
  };
}
function parseExtensionEntry(raw, id) {
  try {
    assertSafeExtensionId(id);
  } catch (e) {
    throw invalid4(`extension id ${JSON.stringify(id)} is not safe: ${e.message}`);
  }
  const what = `extensions.${id}`;
  const o = asObject2(raw, what);
  requireKeys(o, ["publisher", "versions"], what);
  const p = asObject2(o["publisher"], `${what}.publisher`);
  requireKeys(p, ["id", "key"], `${what}.publisher`);
  const pid = str2(p, "id", `${what}.publisher`);
  if (pid.length > 64 || !PUBLISHER_ID_RE.test(pid)) {
    throw invalid4(`${what}.publisher.id is malformed`);
  }
  const key = matching2(p, "key", KEY_RE3, `${what}.publisher`);
  const versionsRaw = asObject2(o["versions"], `${what}.versions`);
  const versions = {};
  for (const [version, entry] of Object.entries(versionsRaw)) {
    if (!isValidSemver(version))
      throw invalid4(`${what} has a non-semver version: ${version}`);
    versions[version] = parseVersionEntry(entry, id, version);
  }
  if (Object.keys(versions).length === 0)
    throw invalid4(`${what} has no versions`);
  return { ...o, publisher: { ...p, id: pid, key }, versions };
}
function parseRegistryIndex(bytes) {
  const raw = decodeJsonFile(bytes, "index.json", MAX_INDEX_BYTES, invalid4);
  const o = asObject2(raw, "index");
  requireKeys(o, ["format", "rootKey", "sequence", "generatedAt", "extensions", "signature"], "index");
  if (o["format"] !== 1)
    throw invalid4("unsupported index format");
  const sequence = o["sequence"];
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) {
    throw invalid4("index.sequence must be a positive integer");
  }
  const extensionsRaw = asObject2(o["extensions"], "index.extensions");
  const extensions = {};
  for (const [id, entry] of Object.entries(extensionsRaw)) {
    extensions[id] = parseExtensionEntry(entry, id);
  }
  return {
    ...o,
    format: 1,
    rootKey: matching2(o, "rootKey", KEY_RE3, "index"),
    sequence,
    generatedAt: isoTimestamp(o, "generatedAt", "index"),
    extensions,
    signature: matching2(o, "signature", SIGNATURE_RE4, "index")
  };
}
function readRegistryReportUrl(index) {
  const v = index.reportUrl;
  if (typeof v !== "string")
    return;
  try {
    const url = new URL(v);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return;
  }
}
function canonicalKeyBytes(b64) {
  if (typeof b64 !== "string" || !KEY_RE3.test(b64))
    return;
  const bytes = new Uint8Array(Buffer.from(b64, "base64"));
  if (bytes.length !== 32)
    return;
  return Buffer.from(bytes).toString("base64") === b64 ? bytes : undefined;
}
function sameKeyBytes(a, b) {
  const x = canonicalKeyBytes(a);
  const y = canonicalKeyBytes(b);
  return x !== undefined && y !== undefined && Buffer.from(x).equals(y);
}
function readRegistryLivenessKey(index) {
  const v = index.livenessKey;
  if (v === undefined)
    return;
  return typeof v === "string" && canonicalKeyBytes(v) !== undefined ? v : "invalid";
}
function registryIndexSigningBytes(index) {
  const { signature: _omitted, ...rest } = index;
  return new TextEncoder().encode(canonicalize(rest));
}
function verifyRegistryIndexSelf(index) {
  return new Promise((resolve) => {
    assertRegistryIndexSelf(index);
    resolve();
  });
}
function assertRegistryIndexSelf(index) {
  let ok;
  try {
    ok = import_tweetnacl3.default.sign.detached.verify(registryIndexSigningBytes(index), decodeBase642(index.signature), decodeBase642(index.rootKey));
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new RegistryError("ERR_REGISTRY_SIGNATURE_INVALID", "index signature does not verify");
  }
}
async function verifyRegistryIndexPinned(index, pinnedRootKey) {
  if (index.rootKey !== pinnedRootKey) {
    throw new RegistryError("ERR_REGISTRY_ROOT_KEY_CHANGED", "index root key differs from the pinned key");
  }
  await verifyRegistryIndexSelf(index);
}
// ../../registry-format/src/inspect.ts
import { createHash as createHash4 } from "node:crypto";
import { closeSync as closeSync2, fstatSync as fstatSync2, mkdirSync, openSync as openSync2, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

// ../../../node_modules/.bun/tar@8.0.5/node_modules/tar/dist/esm/server/index.min.js
import * as Us from "node:fs/promises";
import { resolve as Ls } from "node:path";
import { constants as Os } from "node:buffer";
import * as Ps from "node:zlib";
var Ti = Object.defineProperty;
var zi = (i, e) => {
  for (var t in e)
    Ti(i, t, { get: e[t], enumerable: true });
};
var E = (i) => ArrayBuffer.isView(i) && i[Symbol.toStringTag] === "Uint8Array";
var it = (i) => Object.prototype.toString.call(i) === "[object ArrayBuffer]";
var L = (i) => typeof i?.size == "number" && typeof i.stream == "function";
var Pe = (i) => typeof i?.getReader == "function";
var Oi = new TextDecoder("utf-8", { ignoreBOM: true });
var Pi = new TextEncoder;
var A = (i) => {
  let e = i.length;
  for (let t = 0;t < i.length; t++) {
    let s = i.charCodeAt(t);
    s < 128 || (s < 2048 ? e += 1 : s >= 55296 && s <= 56319 && (i.charCodeAt(t + 1) & 64512) === 56320 ? (e += 2, t++) : e += 2);
  }
  return e;
};
var O = (i, e = 0, t = i.length) => {
  let s = "";
  for (let n = e;n < t; n++) {
    let r = i[n];
    if (r >= 128)
      return Oi.decode(i.subarray(e, t));
    s += String.fromCharCode(r);
  }
  return s;
};
var Fe = (i, e, t, s) => {
  let { written: n } = Pi.encodeInto(i, e.subarray(t, t + s));
  e.fill(0, t + n, t + s);
};
var st = (i, e, t) => {
  for (let s = 0;s < i.length; s++)
    e[t + s] = i.charCodeAt(s);
};
var vt = (i, e) => {
  if (Number.isSafeInteger(i))
    i < 0 ? Ni(i, e) : Fi(i, e);
  else
    throw Error("cannot encode number outside of javascript safe integer range");
  return e;
};
var Fi = (i, e) => {
  e[0] = 128;
  for (var t = e.length;t > 1; t--)
    e[t - 1] = i & 255, i = Math.floor(i / 256);
};
var Ni = (i, e) => {
  e[0] = 255;
  var t = false;
  i = i * -1;
  for (var s = e.length;s > 1; s--) {
    var n = i & 255;
    i = Math.floor(i / 256), t ? e[s - 1] = Rt(n) : n === 0 ? e[s - 1] = 0 : (t = true, e[s - 1] = At(n));
  }
};
var Et = (i) => {
  let e = i[0], t = e === 128 ? Li(i.subarray(1, i.length)) : e === 255 ? Ui(i) : null;
  if (t === null)
    throw Error("invalid base256 encoding");
  if (!Number.isSafeInteger(t))
    throw Error("parsed number outside of javascript safe integer range");
  return t;
};
var Ui = (i) => {
  for (var e = i.length, t = 0, s = false, n = e - 1;n > -1; n--) {
    var r = Number(i[n]), o;
    s ? o = Rt(r) : r === 0 ? o = r : (s = true, o = At(r)), o !== 0 && (t -= o * Math.pow(256, e - n - 1));
  }
  return t;
};
var Li = (i) => {
  for (var e = i.length, t = 0, s = e - 1;s > -1; s--) {
    var n = Number(i[s]);
    n !== 0 && (t += n * Math.pow(256, e - s - 1));
  }
  return t;
};
var Rt = (i) => (255 ^ i) & 255;
var At = (i) => (255 ^ i) + 1 & 255;
var he = (i) => {
  let e = i.charCodeAt(0) === 47, t = [];
  for (let r of i.split("/"))
    r === "" || r === "." || (r !== ".." ? t.push(r) : t.length && t[t.length - 1] !== ".." ? t.pop() : e || t.push(r));
  let s = t.length && i.charCodeAt(i.length - 1) === 47, n = t.join("/") + (s ? "/" : "");
  return e ? "/" + n : n || (i.endsWith("/") ? "./" : ".");
};
var j = (...i) => he(i.filter((e) => e).join("/"));
var P = (i) => {
  let e = i.length;
  for (;e > 1 && i.charCodeAt(e - 1) === 47; )
    e--;
  let t = i.lastIndexOf("/", e - 1);
  return t === -1 ? "." : t === 0 ? "/" : t === 1 && i.charCodeAt(0) === 47 ? "//" : i.slice(0, t);
};
var le = (i) => {
  let e = i.length;
  for (;e > 0 && i.charCodeAt(e - 1) === 47; )
    e--;
  return i.slice(i.lastIndexOf("/", e - 1) + 1, e);
};
var ie = (i) => i.charCodeAt(0) === 47;
var C = (...i) => {
  let e = "";
  for (let s = i.length - 1;s >= 0 && !ie(e); s--) {
    let n = i[s];
    n && (e = e ? n + "/" + e : n);
  }
  let t = he(e);
  return t.length > 1 && t.endsWith("/") ? t.slice(0, -1) : t;
};
var D = (i, e) => {
  let t = C(i).split("/"), s = C(e).split("/");
  t[t.length - 1] || t.pop(), s[s.length - 1] || s.pop();
  let n = 0;
  for (;n < t.length && n < s.length && t[n] === s[n]; )
    n++;
  return [...Array.from({ length: t.length - n }, () => ".."), ...s.slice(n)].join("/");
};
var nt = {};
zi(nt, { code: () => Ne, isCode: () => de, isName: () => Di, name: () => pe, normalFsTypes: () => Mi });
var de = (i) => pe.has(i);
var Di = (i) => Ne.has(i);
var Mi = new Set(["0", "", "1", "2", "3", "4", "5", "6", "7", "D"]);
var pe = new Map([["0", "File"], ["", "OldFile"], ["1", "Link"], ["2", "SymbolicLink"], ["3", "CharacterDevice"], ["4", "BlockDevice"], ["5", "Directory"], ["6", "FIFO"], ["7", "ContiguousFile"], ["g", "GlobalExtendedHeader"], ["x", "ExtendedHeader"], ["A", "SolarisACL"], ["D", "GNUDumpDir"], ["I", "Inode"], ["K", "NextFileHasLongLinkpath"], ["L", "NextFileHasLongPath"], ["M", "ContinuationFile"], ["N", "OldGnuLongPath"], ["S", "SparseFile"], ["V", "TapeVolumeHeader"], ["X", "OldExtendedHeader"]]);
var Ne = new Map(Array.from(pe).map((i) => [i[1], i[0]]));
var _i = (i) => i === undefined || i < 0 ? undefined : i;
var R = class {
  cksumValid = false;
  needPax = false;
  nullBlock = false;
  block;
  path;
  mode;
  uid;
  gid;
  size;
  cksum;
  #e = "Unsupported";
  linkpath;
  uname;
  gname;
  devmaj = 0;
  devmin = 0;
  atime;
  ctime;
  mtime;
  charset;
  comment;
  constructor(e, t = 0, s, n) {
    E(e) ? this.decode(e, t || 0, s, n) : e && this.#t(e);
  }
  decode(e, t, s, n) {
    if (t || (t = 0), !e || !(e.length >= t + 512))
      throw new Error("need 512 bytes for header");
    let r = F(e, t + 156, 1), o = /^[xgXLK]$/.test(r), a = o ? undefined : s, c = o ? undefined : n;
    if (this.path = a?.path ?? F(e, t, 100), this.mode = a?.mode ?? c?.mode ?? _(e, t + 100, 8), this.uid = a?.uid ?? c?.uid ?? _(e, t + 108, 8), this.gid = a?.gid ?? c?.gid ?? _(e, t + 116, 8), this.size = _i(a?.size ?? $i(e, t + 124)), this.mtime = a?.mtime ?? c?.mtime ?? rt(e, t + 136, 12), this.cksum = _(e, t + 148, 12), c && this.#t(c, true), a && this.#t(a), de(r) && (this.#e = r || "0"), this.#e === "5" && (this.size = 0), this.#e === "0" && this.path.slice(-1) === "/" && (this.#e = "5"), this.linkpath = F(e, t + 157, 100), O(e, t + 257, t + 263) === "ustar\x00")
      if (this.uname = a?.uname ?? c?.uname ?? F(e, t + 265, 32), this.gname = a?.gname ?? c?.gname ?? F(e, t + 297, 32), this.devmaj = a?.devmaj ?? c?.devmaj ?? _(e, t + 329, 8) ?? 0, this.devmin = a?.devmin ?? c?.devmin ?? _(e, t + 337, 8) ?? 0, e[t + 475] !== 0) {
        let l = F(e, t + 345, 155);
        this.path = l + "/" + this.path;
      } else {
        let l = F(e, t + 345, 130);
        l && (this.path = l + "/" + this.path), this.atime = s?.atime ?? n?.atime ?? rt(e, t + 476, 12), this.ctime = s?.ctime ?? n?.ctime ?? rt(e, t + 488, 12);
      }
    let h = 256;
    for (let l = t;l < t + 148; l++)
      h += e[l];
    for (let l = t + 156;l < t + 512; l++)
      h += e[l];
    this.cksumValid = h === this.cksum, this.cksum === undefined && h === 256 && (this.nullBlock = true);
  }
  #t(e, t = false) {
    Object.assign(this, Object.fromEntries(Object.entries(e).filter(([s, n]) => !(n == null || s === "size" && (t || Number(n) < 0) || s === "path" && t || s === "linkpath" && t || s === "global"))));
  }
  encode(e, t = 0) {
    if (e || (e = this.block = new Uint8Array(512)), this.#e === "Unsupported" && (this.#e = "0"), !(e.length >= t + 512))
      throw new Error("need 512 bytes for header");
    let s = this.ctime || this.atime ? 130 : 155, n = Ii(this.path || "", s), r = n[0], o = n[1];
    this.needPax = !!n[2], this.needPax = G(e, t, 100, r) || this.needPax, this.needPax = M(e, t + 100, 8, this.mode) || this.needPax, this.needPax = M(e, t + 108, 8, this.uid) || this.needPax, this.needPax = M(e, t + 116, 8, this.gid) || this.needPax, this.needPax = M(e, t + 124, 12, this.size) || this.needPax, this.needPax = ot(e, t + 136, 12, this.mtime) || this.needPax, e[t + 156] = Number(this.#e.codePointAt(0)), this.needPax = G(e, t + 157, 100, this.linkpath) || this.needPax, st("ustar\x0000", e, t + 257), this.needPax = G(e, t + 265, 32, this.uname) || this.needPax, this.needPax = G(e, t + 297, 32, this.gname) || this.needPax, this.needPax = M(e, t + 329, 8, this.devmaj) || this.needPax, this.needPax = M(e, t + 337, 8, this.devmin) || this.needPax, this.needPax = G(e, t + 345, s, o) || this.needPax, e[t + 475] !== 0 ? this.needPax = G(e, t + 345, 155, o) || this.needPax : (this.needPax = G(e, t + 345, 130, o) || this.needPax, this.needPax = ot(e, t + 476, 12, this.atime) || this.needPax, this.needPax = ot(e, t + 488, 12, this.ctime) || this.needPax);
    let a = 256;
    for (let c = t;c < t + 148; c++)
      a += e[c];
    for (let c = t + 156;c < t + 512; c++)
      a += e[c];
    return this.cksum = a, M(e, t + 148, 8, this.cksum), this.cksumValid = true, this.needPax;
  }
  get type() {
    return this.#e === "Unsupported" ? this.#e : pe.get(this.#e);
  }
  get typeKey() {
    return this.#e;
  }
  set type(e) {
    let t = String(Ne.get(e));
    if (de(t) || t === "Unsupported")
      this.#e = t;
    else if (de(e))
      this.#e = e;
    else
      throw new TypeError("invalid entry type: " + e);
  }
};
var Ii = (i, e) => {
  let s = i, n = "", r, o = i.charAt(0) === "/" ? "/" : ".";
  if (A(s) < 100)
    r = [s, n, false];
  else {
    n = P(s), s = le(s);
    do
      A(s) <= 100 && A(n) <= e ? r = [s, n, false] : A(s) > 100 && A(n) <= e ? r = [s.slice(0, 99), n, true] : (s = j(le(n), s), n = P(n));
    while (n !== o && r === undefined);
    r || (r = [i.slice(0, 99), "", true]);
  }
  return r;
};
var F = (i, e, t) => {
  let s = e, n = Math.min(e + t, i.length);
  for (;s < n && i[s] !== 0; )
    s++;
  return O(i, e, s);
};
var rt = (i, e, t) => Bi(_(i, e, t));
var Bi = (i) => i === undefined ? undefined : new Date(i * 1000);
var _ = (i, e, t) => Number(i[e]) & 128 ? Hi(i.subarray(e, e + t)) : ji(i, e, t);
var Hi = (i) => {
  try {
    return Et(i);
  } catch {
    return;
  }
};
var $i = (i, e) => {
  if (Number(i[e]) & 128)
    return _(i, e, 12);
  let t = F(i, e, 12);
  return /^ *[0-7]* *$/.test(t) && i.subarray(e + t.length, e + 12).every((s) => s === 0) ? parseInt(t, 8) || 0 : undefined;
};
var Wi = (i) => isNaN(i) ? undefined : i;
var ji = (i, e, t) => Wi(parseInt(F(i, e, t).trim(), 8));
var Gi = { 12: 8589934591, 8: 2097151 };
var M = (i, e, t, s) => s === undefined ? false : s > Gi[t] || s < 0 ? (vt(s, i.subarray(e, e + t)), true) : (Yi(i, e, t, s), false);
var Yi = (i, e, t, s) => st(qi(s, t), i, e);
var qi = (i, e) => Vi(Math.floor(i).toString(8), e);
var Vi = (i, e) => (i.length === e - 1 ? i : "0".repeat(e - i.length - 2) + i + " ") + "\x00";
var ot = (i, e, t, s) => s === undefined ? false : M(i, e, t, s.getTime() / 1000);
var G = (i, e, t, s) => s === undefined ? false : (Fe(s, i, e, t), s.length !== A(s) || s.length > t);
var Tt = /^\d+$/;
var Y = class i {
  atime;
  mtime;
  ctime;
  charset;
  comment;
  gid;
  uid;
  gname;
  uname;
  linkpath;
  dev;
  ino;
  nlink;
  path;
  size;
  mode;
  global;
  constructor(e, t = false) {
    this.atime = e.atime, this.charset = e.charset, this.comment = e.comment, this.ctime = e.ctime, this.dev = e.dev, this.gid = e.gid, this.global = t, this.gname = e.gname, this.ino = e.ino, this.linkpath = e.linkpath, this.mtime = e.mtime, this.nlink = e.nlink, this.path = e.path, this.size = e.size, this.uid = e.uid, this.uname = e.uname;
  }
  encode() {
    let e = this.encodeBody();
    if (e === "")
      return new Uint8Array(0);
    let t = A(e), s = 512 * Math.ceil(1 + t / 512), n = new Uint8Array(s);
    return new R({ path: ("PaxHeader/" + le(this.path ?? "")).slice(0, 99), mode: this.mode || 420, uid: this.uid, gid: this.gid, size: t, mtime: this.mtime, type: this.global ? "GlobalExtendedHeader" : "ExtendedHeader", linkpath: "", uname: this.uname || "", gname: this.gname || "", devmaj: 0, devmin: 0, atime: this.atime, ctime: this.ctime }).encode(n), Fe(e, n, 512, t), n;
  }
  encodeBody() {
    return this.encodeField("path") + this.encodeField("ctime") + this.encodeField("atime") + this.encodeField("dev") + this.encodeField("ino") + this.encodeField("nlink") + this.encodeField("charset") + this.encodeField("comment") + this.encodeField("gid") + this.encodeField("gname") + this.encodeField("linkpath") + this.encodeField("mtime") + this.encodeField("size") + this.encodeField("uid") + this.encodeField("uname");
  }
  encodeField(e) {
    if (this[e] === undefined)
      return "";
    let t = this[e], s = typeof t == "object" ? t.getTime() / 1000 : t, n = " " + (e === "dev" || e === "ino" || e === "nlink" ? "SCHILY." : "") + e + "=" + s + `
`, r = A(n), o = Math.floor(Math.log(r) / Math.log(10)) + 1;
    return r + o >= Math.pow(10, o) && (o += 1), o + r + n;
  }
  static parse(e, t, s = false) {
    return i.parseBytes(new TextEncoder().encode(e), t, s);
  }
  static parseBytes(e, t, s = false) {
    return new i(Xi(Ki(e), t), s);
  }
};
var Xi = (i, e) => e ? Object.assign({}, e, i) : i;
var Ki = (i) => {
  let e = Object.create(null), t = 0;
  for (;t < i.length && i[t] !== 0; ) {
    let s = t;
    for (;s < i.length && i[s] >= 48 && i[s] <= 57; )
      s++;
    let n = t + Number(O(i, t, s));
    if (s === t || i[s] !== 32 || n <= s + 1 || n > i.length || i[n - 1] !== 10)
      throw new Error("invalid PAX record");
    Zi(e, O(i, s + 1, n - 1)), t = n;
  }
  return e;
};
var Zi = (i, e) => {
  let t = e.split("=");
  if (t.length === 1)
    throw new Error("invalid PAX record");
  let s = t.shift();
  if (!s)
    return i;
  let n = s.replace(/^SCHILY\.(dev|ino|nlink)/, "$1"), r = t.join("="), o = r.indexOf("\x00"), a = o === -1 ? r : r.slice(0, o);
  switch (n) {
    case "path":
    case "linkpath":
    case "type":
    case "charset":
    case "comment":
    case "gname":
    case "uname":
      i[n] = a;
      break;
    case "ctime":
    case "atime":
    case "mtime":
      let c = new Date(Number(a) * 1000);
      isNaN(c.getTime()) || (i[n] = c);
      break;
    case "size":
      if (!Tt.test(r) || !Number.isSafeInteger(+r))
        throw new Error("invalid PAX size");
      i[n] = +r;
      break;
    case "gid":
    case "uid":
    case "dev":
    case "ino":
    case "nlink":
    case "mode":
      if (!Tt.test(a.trim()))
        break;
      let h = +a;
      if (!Number.isSafeInteger(h))
        break;
      i[n] = h;
      break;
  }
  return i;
};
var T = { name: "gzip", headLength: 2, detect: (i) => i[0] === 31 && i[1] === 139, decompress: () => new DecompressionStream("gzip"), compress: (i) => {
  let e = new CompressionStream("gzip");
  if (!i?.portable)
    return e;
  let t = 0;
  return { writable: e.writable, readable: e.readable.pipeThrough(new TransformStream({ transform: (s, n) => {
    t <= 9 && t + s.length > 9 && (s[9 - t] = 255), t += s.length, n.enqueue(s);
  } })) };
} };
var zt = { C: "cwd", f: "file", z: "gzip", P: "preservePaths", U: "unlink", "strip-components": "strip", stripComponents: "strip", "keep-newer": "newer", keepNewer: "newer", "keep-newer-files": "newer", keepNewerFiles: "newer", k: "keep", "keep-existing": "keep", keepExisting: "keep", m: "noMtime", "no-mtime": "noMtime", p: "preserveOwner", L: "follow", h: "follow", onentry: "onEntry", onReadEntry: "onEntry" };
var y = (i) => {
  let e = Object.assign(Object.create(null), i);
  for (let [t, s] of Object.entries(zt))
    e[t] !== undefined && (e[s] ??= e[t]), delete e[t];
  return e.noChmod === false && (e.chmod ??= true), delete e.noChmod, e;
};
var N = (i) => {
  if (i.length === 1)
    return i[0].slice();
  let e = 0;
  for (let n of i)
    e += n.length;
  let t = new Uint8Array(e), s = 0;
  for (let n of i)
    t.set(n, s), s += n.length;
  return t;
};
var k = (i, e) => Object.assign(Object.create(null), i, e);
var q = (i, e, t) => {
  if (e == null || e === 0)
    return t;
  if (e === 1 / 0 || Number.isInteger(e) && Number(e) > 0)
    return e;
  throw new TypeError(`${i} must be a positive integer`);
};
var Ji = new Set(["File", "OldFile", "Link", "SymbolicLink", "CharacterDevice", "BlockDevice", "Directory", "FIFO", "ContiguousFile", "GNUDumpDir"]);
var Ue = (i) => i.replaceAll("\\", "/");
var V = class {
  header;
  extended;
  globalExtended;
  type;
  path;
  mode;
  uid;
  gid;
  uname;
  gname;
  size;
  mtime;
  atime;
  ctime;
  linkpath;
  devmaj;
  devmin;
  dev;
  ino;
  nlink;
  absolute;
  ignore;
  invalid = false;
  unsupported = false;
  constructor(e, t, s, n = false) {
    if (!e.path)
      throw new Error("no path provided for tar.ReadEntry");
    this.header = e, this.extended = t, this.globalExtended = s, this.type = e.type, this.ignore = !Ji.has(this.type), this.path = n ? Ue(e.path) : e.path, this.mode = e.mode && e.mode & 4095, this.uid = e.uid, this.gid = e.gid, this.uname = e.uname, this.gname = e.gname, this.size = e.size ?? 0, this.mtime = e.mtime, this.atime = e.atime, this.ctime = e.ctime;
    let r = this.type === "Link" || this.type === "SymbolicLink";
    this.linkpath = r && e.linkpath ? n ? Ue(e.linkpath) : e.linkpath : undefined, this.devmaj = e.devmaj, this.devmin = e.devmin, s && this.#e(s), t && (this.#e(t), t.path != null && (this.path = n ? Ue(t.path) : t.path), r && t.linkpath != null && (this.linkpath = n ? Ue(t.linkpath) : t.linkpath));
  }
  #e(e) {
    e.uid != null && (this.uid = e.uid), e.gid != null && (this.gid = e.gid), e.uname != null && (this.uname = e.uname), e.gname != null && (this.gname = e.gname), e.mtime != null && (this.mtime = e.mtime), e.atime != null && (this.atime = e.atime), e.ctime != null && (this.ctime = e.ctime), e.dev != null && (this.dev = e.dev), e.ino != null && (this.ino = e.ino), e.nlink != null && (this.nlink = e.nlink);
  }
};
var Ot = new TextDecoder;
var Pt = (i) => {
  let e = "";
  for (let t of i)
    e += Ot.decode(t, { stream: true });
  return e + Ot.decode();
};
var Ft = () => new TypeError("Body has already been consumed");
var fe = class extends V {
  #e;
  #t = false;
  #i;
  constructor(e, t, s, n, r) {
    super(e, t, s, n), this.#e = r;
  }
  get bodyUsed() {
    return this.#t;
  }
  get body() {
    if (this.#i)
      return this.#i;
    let e = false;
    return this.#i = new ReadableStream({ pull: async (t) => {
      e || (this.#s(), e = true);
      let [s] = await this.#n(1);
      s ? t.enqueue(s) : t.close();
    } }, { highWaterMark: 0 });
  }
  #s() {
    if (this.#t)
      throw Ft();
    this.#t = true;
  }
  #r(e, t = 1 / 0) {
    let s = this.#e;
    for (;s && e.length < t; ) {
      let n = s.readBody(this);
      if (n === null)
        break;
      if (n === undefined)
        return false;
      e.push(n);
    }
    return true;
  }
  async#n(e) {
    let t = [];
    for (;!this.#r(t, e); )
      await this.#e?.fill();
    return t;
  }
  async bytes() {
    this.#s();
    let e = [];
    for (;!this.#r(e); )
      await this.#e?.fill();
    return N(e);
  }
  async arrayBuffer() {
    return (await this.bytes()).buffer;
  }
  async text() {
    return this.#s(), Pt(await this.#n());
  }
  async blob() {
    return this.#s(), new Blob(await this.#n());
  }
};
var Nt = (i, e, t, s) => (i.file && (s.file = i.file), s.code = typeof t == "object" && t.code || e, s.tarCode = e, s);
var me = (i, e, t, s = {}) => Object.assign(typeof t == "object" ? t : new Error(`${e}: ${t}`), Nt(i, e, t, s));
var S = (i, e, t, s = {}) => {
  let n = Object.hasOwn(s, "recoverable") && s.recoverable === false;
  if (i.strict || n)
    throw me(i, e, t, s);
  Nt(i, e, t, s), typeof t == "object" && (s = Object.assign(t, s), t = t.message), i.onwarn?.(e, t, s);
};
var Ut = 0;
var X = 1;
var Le = 2;
var Ce = 3;
var Lt = 4;
var at = { type: "entryEnd" };
var Qi = { type: "end" };
var es = new Set(["ExtendedHeader", "OldExtendedHeader", "GlobalExtendedHeader", "NextFileHasLongPath", "NextFileHasLongLinkpath"]);
var ts = new Set(["Link", "SymbolicLink", "CharacterDevice", "BlockDevice", "FIFO", "TapeVolumeHeader"]);
var Ct = (i) => {
  let e = i.indexOf(0);
  return O(i, 0, e === -1 ? i.length : e);
};
var I = class {
  maxMetaEntrySize;
  position = 0;
  offset = 0;
  #e;
  #t;
  #i;
  #s = [];
  #r;
  #n = 0;
  #a;
  #o = 0;
  #c = Ut;
  #h;
  #p;
  #y;
  #x = 0;
  #f = 0;
  #l = 0;
  #u;
  #w;
  #k;
  #E;
  #S = false;
  #g;
  #b = false;
  #m = false;
  #v = 0;
  constructor(e = {}, t) {
    e = this.#e = k(e), this.maxMetaEntrySize = e.maxMetaEntrySize || 1024 * 1024, this.#t = e.filter;
    let s = e.platform === "win32";
    this.#i = t ?? ((n, r, o) => new V(n, r, o, s));
  }
  warn(e, t, s) {
    S(this.#e, e, t, s);
  }
  push(e) {
    this.#S || this.#s.push(e);
  }
  end() {
    this.#S = true;
  }
  get bodyRemain() {
    let e = this.#r, t = this.#c;
    return t !== Le && t !== Ce || this.#s.length || e && this.#n < e.length ? 0 : this.#l;
  }
  skipBody() {
    this.#m = this.#c === Le, this.offset += this.#l, this.#f = this.#l = 0, this.#R();
  }
  next() {
    if (this.#m)
      return this.#m = false, at;
    for (;; ) {
      let e = this.#r, t = this.#n;
      if (!e || t === e.length) {
        if (e = this.#r = this.#s.shift(), t = this.#n = 0, !e) {
          if (!this.#S || this.#v === 2)
            return;
          let l = this.#z();
          if (l)
            return l;
        }
        continue;
      }
      let s = e.length - t, n = this.#c;
      if (n <= X) {
        let l;
        if (this.#o === 0 && s >= 512)
          this.#n = t + 512, l = this.#T(e, t);
        else {
          let d = this.#a ??= new Uint8Array(512), p = Math.min(512 - this.#o, s);
          if (d.set(e.subarray(t, t + p), this.#o), this.#n = t + p, this.#o += p, this.#o < 512)
            continue;
          this.#o = 0, l = this.#T(d, 0);
        }
        if (l)
          return l;
        continue;
      }
      let r = this.#l, o = s < r ? s : r, a = this.#f, c = o < a ? o : a;
      this.#n = t + o, this.offset += o, this.#l = r - o, this.#f = a - c;
      let h = o === r;
      if (n === Lt) {
        let l = this.#y;
        l.set(e.subarray(t, t + c), this.#x), this.#x += c, h && (this.#R(), this.#O(l));
        continue;
      }
      if (h && this.#R(), n !== Ce) {
        if (c === 0) {
          if (h)
            return at;
          continue;
        }
        return this.#m = h, { type: "body", data: c === e.length ? e : e.subarray(t, t + c) };
      }
    }
  }
  #R() {
    let e = this.#h;
    e && (this.position = this.offset, this.#h = undefined), !e?.invalid && !this.#b && (this.#g = true), this.#b = false, this.#c = X;
  }
  #z() {
    let e = this.#c;
    if (e > X) {
      let t = this.#h, s = (512 - this.#l % 512) % 512, n = this.#l + s;
      this.#h = undefined, this.#y = undefined, this.#c = X, !t?.invalid && !this.#b && (this.#g = true), this.#b = false, this.#m = e === Le, this.warn("TAR_BAD_ARCHIVE", `Truncated input (needed ${n} more bytes, only ${s} available)`, { entry: t, header: this.#p });
      return;
    }
    return this.#m ? (this.#m = false, at) : (this.#v === 0 && (this.#v = 1, (e === Ut || this.#g === false) && this.warn("TAR_BAD_ARCHIVE", "Unrecognized archive format")), this.#v = 2, Qi);
  }
  #T(e, t) {
    this.offset += 512, this.#g === undefined && (this.#g = false);
    let s = this.#u, n = this.#w, r = this.#k;
    (n !== undefined || r !== undefined) && (s = Object.assign(Object.create(null), s), s.path ??= n, s.linkpath ??= r);
    let o = new R(e, t, s, this.#E);
    if (o.nullBlock) {
      this.#S = true, this.#r = undefined, this.#s.length = 0, this.#o = 0, this.#c = X;
      return;
    }
    let a = o.type, c = es.has(a);
    if (!o.cksumValid) {
      this.#A(o, "checksum failure", false);
      return;
    }
    let h = O(e, t + 257, t + 265);
    e[t + 345] && h.startsWith("ustar") && h[5] !== "\x00" && h !== "ustar  \x00" && this.#d("prefix with an unknown ustar magic", o);
    let l = o.size;
    if (l === undefined && this.#d("invalid size", o), (l && ts.has(a) || a === "Directory" && s?.size) && this.#d(`${a} entry with a body`, o), l && !c && a !== "GNUDumpDir" && o.path?.endsWith("/") && this.#d("entry with a body and a directory name", o), !o.path && !c) {
      this.#A(o, "path is required", true);
      return;
    }
    if ((a === "Link" || a === "SymbolicLink") && !(s?.linkpath ?? o.linkpath)) {
      this.#A(o, "linkpath required", true);
      return;
    }
    if (this.#p = o, this.#f = l, this.#l = 512 * Math.ceil(l / 512), l || (this.#g = true), c) {
      l > this.maxMetaEntrySize && this.#d(`${a} entry larger than maxMetaEntrySize`, o), (a === "NextFileHasLongPath" ? n !== undefined : a === "NextFileHasLongLinkpath" ? r !== undefined : a !== "GlobalExtendedHeader" && this.#u) && this.#d(`two ${a} entries for one entry`, o), this.#u && a.startsWith("NextFile") && this.#d(`${a} entry after a PAX header`, o), l > 0 && (this.#y = new Uint8Array(l), this.#x = 0, this.#c = Lt);
      return;
    }
    this.#u = this.#w = this.#k = undefined;
    let d = this.#i(o, s, this.#E);
    return !d.ignore && this.#t && !this.#t(d.path, d) && (d.ignore = true), l ? (this.#h = d, this.#c = d.ignore ? Ce : Le) : (this.#c = X, this.position = this.offset, this.#m = !d.ignore), { type: "entry", entry: d };
  }
  #A(e, t, s) {
    this.#u = this.#w = this.#k = undefined;
    let n = s ? e.size : 0;
    n && (this.#p = e, this.#f = n, this.#l = 512 * Math.ceil(n / 512), this.#c = Ce, this.#b = true), this.warn("TAR_ENTRY_INVALID", t, { header: e });
  }
  #d(e, t) {
    throw this.#S = true, this.#r = this.#y = undefined, this.#s.length = 0, this.#o = 0, this.#c = X, this.#v = 2, me(this.#e, "TAR_BAD_ARCHIVE", e, { header: t, recoverable: false });
  }
  #O(e) {
    let t = this.#p, s = t.type;
    if (s === "NextFileHasLongPath") {
      this.#w = Ct(e);
      return;
    }
    if (s === "NextFileHasLongLinkpath") {
      this.#k = Ct(e);
      return;
    }
    let n = s === "GlobalExtendedHeader", r;
    try {
      r = Y.parseBytes(e, n ? this.#E : undefined, n);
    } catch (o) {
      this.#d(o.message, t);
    }
    if (!n) {
      (r.path !== undefined && this.#w !== undefined || r.linkpath !== undefined && this.#k !== undefined) && this.#d("PAX name after a GNU long name", t), this.#u = r;
      return;
    }
    (r.size !== undefined || r.path !== undefined || r.linkpath !== undefined) && this.#d("size or path in a global PAX header", t), this.#E = r;
  }
};
var is = 16 * 1024 * 1024;
var Dt = 64 * 1024;
var ss = 1024 * 1024;
var Me = Symbol.for("tar.readFile.skip");
var De = class {
  pos = 0;
  size = 0;
  #e;
  #t = Dt;
  constructor(e) {
    this.#e = q("maxReadSize", e, is);
  }
  next() {
    let e = Math.min(this.#t, this.#e, this.size - this.pos);
    return this.#t *= 2, e;
  }
  skip(e) {
    return e < ss || this.pos + e > this.size ? false : (this.pos += e, this.#t = Dt, true);
  }
};
async function* ns(i, e, t) {
  let s = await i.open(e, "r");
  try {
    t.size = (await s.stat()).size;
    for (let n;n = t.next(); ) {
      let r = new Uint8Array(n), { bytesRead: o } = await s.read(r, 0, n, t.pos);
      if (!o)
        break;
      t.pos += o, yield o < n ? r.subarray(0, o) : r;
    }
  } finally {
    await s.close().catch(() => {});
  }
}
var B = (i, e, t) => {
  let s = new De(t);
  return Object.assign(ns(i, e, s), { [Me]: (n) => s.skip(n) });
};
var ct = () => {};
var ye = (i) => Math.max(512, ...i.map((e) => e.headLength));
var os = (i) => {
  try {
    let e = new R(i);
    return e.cksumValid || e.nullBlock;
  } catch {
    return false;
  }
};
var ge = (i, e, t = "") => i.find((s) => s.detect(e)) ?? (os(e) ? undefined : i.find((s) => s.extensions?.some((n) => t.endsWith(n))));
var Mt = (i) => typeof i.maxDecompressionRatio == "number" ? i.maxDecompressionRatio : 1000;
var _e = (i, e) => me(i, "TAR_ABORT", e, { recoverable: false });
var _t = (i, e, t) => _e(i, new Error(`max decompression ratio exceeded: ${e.toFixed(2)} > ${t}`));
var as = () => new TypeError("The body of an entry cannot be read after a later entry");
var we = class {
  parser;
  current;
  ended = false;
  constructor(e) {
    this.parser = e;
  }
  entry() {
    if (this.current = undefined, this.ended)
      return null;
    for (let e;e = this.parser.next(); ) {
      if (e.type === "end")
        return this.ended = true, null;
      if (e.type === "entry" && !e.entry.ignore)
        return this.current = e.entry;
    }
  }
  body(e) {
    if (e !== this.current)
      throw as();
    let t = this.parser.next();
    if (t)
      return t.type === "body" ? t.data : (this.current = undefined, null);
  }
};
var It = (i, e) => {
  if (i.current)
    return;
  let t = i.parser.bodyRemain;
  t && e[Me]?.(t) && i.parser.skipBody();
};
var cs = (i) => {
  if (E(i))
    return [i].values();
  if (it(i))
    return [new Uint8Array(i)].values();
  if (L(i) && (i = i.stream()), Pe(i)) {
    let e = i.getReader();
    return { next: () => e.read(), return: () => e.cancel() };
  }
  return Symbol.asyncIterator in i ? i[Symbol.asyncIterator]() : i[Symbol.iterator]();
};
var b = class {
  parser;
  #e;
  #t;
  #i;
  #s;
  #r;
  #n;
  #a = false;
  constructor(e, t = {}) {
    t = k(t);
    let s = t.platform === "win32";
    this.parser = new I(t, (n, r, o) => new fe(n, r, o, s, this)), this.#e = new we(this.parser), this.#t = t, this.#i = cs(e);
  }
  poll() {
    return this.#a ? null : this.#e.entry();
  }
  readBody(e) {
    return this.#e.body(e);
  }
  fill() {
    return this.#n ??= this.#o();
  }
  async#o() {
    try {
      let e = this.#s ??= await this.#c(this.#i), t = this.#r;
      this.#r = undefined, e === this.#i && It(this.#e, e);
      let s = t ? { value: t, done: false } : await e.next();
      s.done ? this.parser.end() : this.parser.push(s.value);
    } finally {
      this.#n = undefined;
    }
  }
  async#c(e) {
    let t = this.#t, s = [...t.codecs ?? [], T], n = ye(s), r;
    for (;!r || r.length < n; ) {
      let m = await e.next();
      if (m.done)
        break;
      r = r ? N([r, m.value]) : m.value;
    }
    let o = r && ge(s, r, t.file);
    if (!o)
      return this.#r = r, e;
    let a = 0, c = 0, { readable: h, writable: l } = o.decompress(), d = l.getWriter(), p = h.getReader(), f = false;
    (async () => {
      try {
        for (;; ) {
          if (await d.ready, f)
            return;
          let m = r ? { value: r, done: false } : await e.next();
          if (r = undefined, f)
            return;
          if (m.done)
            return await d.close();
          a += m.value.length, await d.write(m.value);
        }
      } catch (m) {
        f || await d.abort(m).catch(ct);
      }
    })();
    let u = Mt(t);
    return { next: async () => {
      let m = await p.read().catch((g) => {
        throw _e(t, g);
      });
      if (!m.done) {
        c += m.value.length;
        let g = c / a;
        if (g > u)
          throw _t(t, g, u);
      }
      return m;
    }, return: async () => (f = true, await p.cancel().catch(ct), await d.abort().catch(ct), await e.return?.(), { value: undefined, done: true }) };
  }
  async next() {
    try {
      for (;; ) {
        let e = this.poll();
        if (e)
          return { value: e, done: false };
        if (e === null)
          break;
        await this.fill();
      }
    } catch (e) {
      throw await this.return(), e;
    }
    return this.return();
  }
  async return() {
    return this.#a || (this.#a = true, this.#e.current = undefined, await (this.#s ?? this.#i).return?.()), { value: undefined, done: true };
  }
  [Symbol.asyncIterator]() {
    return this;
  }
};
var Ie = ["|", "<", ">", "?", ":"];
var lt = Ie.map((i) => String.fromCodePoint(61440 + Number(i.codePointAt(0))));
var hs = new Map(Ie.map((i, e) => [i, lt[e]]));
var ls = new Map(lt.map((i, e) => [i, Ie[e]]));
var dt = (i) => Ie.reduce((e, t) => e.split(t).join(hs.get(t)), i);
var K = (i) => i === 47 || i === 92;
var ds = (i) => i >= 65 && i <= 90 || i >= 97 && i <= 122;
var $ = (i) => {
  let e = i.length, t = 0;
  if (K(i.charCodeAt(0))) {
    if (t = 1, K(i.charCodeAt(1))) {
      let s = 2, n = s;
      for (;s < e && !K(i.charCodeAt(s)); )
        s++;
      if (s < e && s !== n) {
        for (n = s;s < e && K(i.charCodeAt(s)); )
          s++;
        if (s < e && s !== n) {
          for (n = s;s < e && !K(i.charCodeAt(s)); )
            s++;
          s === e ? t = s : s !== n && (t = s + 1);
        }
      }
    }
  } else
    ds(i.charCodeAt(0)) && i.charCodeAt(1) === 58 && (t = K(i.charCodeAt(2)) ? 3 : 2);
  return i.slice(0, t);
};
var xe = (i) => K(i.charCodeAt(0)) || $(i).length === 3;
var Be = (i, e) => {
  let t = xe(e) ? e : i + "/" + e, s = $(t);
  return s + C("/", t.slice(s.length)).slice(1);
};
var jt = (i) => {
  let e = $(i), t = P(i.slice(e.length));
  return t === "." ? e : e + t;
};
var He = (i) => {
  let e = "";
  for (let t;t = $(i); )
    i.charAt(0) === "/" && i.slice(0, 4) !== "//?/" && (t = "/"), i = i.slice(t.length), e += t;
  return [e, i];
};
var Z = (i) => {
  let e = i.length - 1, t = -1;
  for (;e > -1 && i.charAt(e) === "/"; )
    t = e, e--;
  return t === -1 ? i : i.slice(0, t);
};
var ps = new TextEncoder;
var fs = 16 * 1024 * 1024;
var Ee = 64 * 1024;
var Ge = 4 * Ee;
var Q = (i, e) => {
  let t = new Set(i.map((o) => Z(o))), s = new Set(t), n = 0;
  for (let o of t)
    n = Math.max(n, o.length);
  let r = (o) => {
    let a = Z(o), c = a.charAt(0) === "/" ? "/" : ".", h = false;
    for (let l = a.length;l > 0; l = a.lastIndexOf("/", l - 1)) {
      if (l > n)
        continue;
      let d = a.slice(0, l);
      if (!(d === c || !t.has(d)) && (h = true, s.delete(d), !s.size))
        break;
    }
    return h;
  };
  return [(o, a) => {
    let c = !e || e(o, a);
    return r(o) && c;
  }, (o) => {
    for (let a of s)
      S(o, "TAR_ENTRY_ERROR", `${a}: not found in archive`, { path: a });
  }];
};
var si = () => new TypeError("list needs input, or file and fs");
var Ve = async (i, e) => {
  let t = y(i), { input: s, file: n, fs: r, onEntry: o } = t, a = s ?? (n && r ? B(r, n, t.maxReadSize) : undefined);
  if (!a)
    throw si();
  let [c, h] = e?.length ? Q(e, t.filter) : [];
  c && (t.filter = c);
  let l = new b(a, t);
  try {
    for (;; ) {
      let d = l.poll();
      if (d === null)
        break;
      d === undefined ? await l.fill() : o && await o(d);
    }
  } finally {
    await l.return();
  }
  h?.(t);
};
var re = class extends Error {
  path;
  code;
  syscall = "chdir";
  constructor(e, t) {
    super(`${t}: Cannot cd into '${e}'`), this.path = e, this.code = t;
  }
  get name() {
    return "CwdError";
  }
};
var W = class extends Error {
  path;
  symlink;
  syscall = "symlink";
  code = "TAR_SYMLINK_ERROR";
  constructor(e, t) {
    super("TAR_SYMLINK_ERROR: Cannot extract through symbolic link"), this.symlink = e, this.path = t;
  }
  get name() {
    return "SymlinkError";
  }
};
var ci = (i) => {
  let e = i.mode | 448, { uid: t, gid: s } = i;
  return { mode: e, needChmod: (e & i.umask) !== 0, owner: typeof t == "number" && typeof s == "number" && (t !== i.processUid || s !== i.processGid) ? { uid: t, gid: s } : undefined };
};
var hi = (i, e) => i.endsWith("/") ? i + e : i + "/" + e;
var li = (i, e) => {
  let t = i.replaceAll("\\", "/"), s = [e];
  for (let n = e.length;!t.endsWith(e.slice(0, n)); ) {
    if (n = e.lastIndexOf("/", n - 1), n <= 0)
      return [e];
    s.push(e.slice(0, n));
  }
  return s;
};
var di = async (i, e, t) => {
  let { mode: s, needChmod: n, owner: r } = ci(t), { cwd: o } = t, a = [];
  if (e === o) {
    let c = "ENOTDIR";
    if (!await i.stat(e).then((l) => l.isDirectory(), (l) => (c = l?.code || c, false)))
      throw new re(e, c);
  } else if (t.preserve) {
    let c = await i.mkdir(e, { mode: s, recursive: true });
    c && (a = li(c, e));
  } else {
    let c = D(o, e).split("/"), h = o;
    for (let l = 0;l < c.length; l++) {
      h = hi(h, c[l]);
      try {
        await i.mkdir(h, { mode: s });
      } catch (d) {
        let p = await i.lstat(h);
        if (p.isDirectory())
          continue;
        if (!t.unlink)
          throw p.isSymbolicLink() ? new W(h, h + "/" + c.slice(l + 1).join("/")) : d;
        await i.unlink(h), await i.mkdir(h, { mode: s });
      }
      a.push(h);
    }
  }
  if (r)
    for (let c of a)
      await i.lchown(c, r.uid, r.gid);
  n && await i.chmod(e, s);
};
var xt = Object.create(null);
var fi = 1e4;
var oe = new Set;
var bs = 256;
var ui = (i) => {
  if (i.length > bs)
    return i.normalize("NFD").toLocaleLowerCase("en").toLocaleUpperCase("en");
  oe.has(i) ? oe.delete(i) : xt[i] = i.normalize("NFD").toLocaleLowerCase("en").toLocaleUpperCase("en"), oe.add(i);
  let e = xt[i], t = oe.size - fi;
  if (t > fi / 10) {
    for (let s of oe)
      if (oe.delete(s), delete xt[s], --t <= 0)
        break;
  }
  return e;
};
var Re = class {
  #e = { queue: [], name: "" };
  #t = new Map;
  #i = new Set;
  #s;
  constructor(e = false) {
    this.#s = e;
  }
  reserve(e, t) {
    return new Promise((s, n) => {
      let r = () => {
        t().then(() => {
          this.#a(r), s();
        }, (o) => {
          this.#a(r), n(o);
        });
      };
      this.#r(e, r);
    });
  }
  #r(e, t) {
    let s = this.#e, n = new Set, r = new Set;
    for (let o of this.#s ? ["win32 parallelization disabled"] : e) {
      let a = this.#s ? o : Z(j(ui(o))), c = s;
      for (let h of a.split("/")) {
        c !== s && r.add(c);
        let l = c.kids ??= new Map, d = l.get(h);
        d || l.set(h, d = { queue: [], name: h, up: c }), c = d;
      }
      n.add(c);
    }
    for (let o of n)
      r.delete(o);
    this.#t.set(t, { dirs: r, paths: n });
    for (let o of n)
      o.queue.push(t);
    for (let { queue: o } of r) {
      let a = o[o.length - 1];
      a instanceof Set ? a.add(t) : o.push(new Set([t]));
    }
    this.#n(t);
  }
  #n(e) {
    let { paths: t, dirs: s } = this.#t.get(e);
    for (let n of t)
      if (n.queue[0] !== e)
        return;
    for (let { queue: n } of s) {
      let r = n[0];
      if (!(r instanceof Set) || !r.has(e))
        return;
    }
    this.#i.add(e), e();
  }
  #a(e) {
    let { paths: t, dirs: s } = this.#t.get(e), n = new Set;
    for (let { queue: r } of t) {
      r.shift();
      let o = r[0];
      if (typeof o == "function")
        n.add(o);
      else if (o)
        for (let a of o)
          n.add(a);
    }
    for (let { queue: r } of s) {
      let o = r[0];
      o.size > 1 ? o.delete(e) : (r.shift(), r.length && n.add(r[0]));
    }
    for (let r of t)
      for (;r.up && !r.queue.length && !r.kids?.size; )
        r.up.kids?.delete(r.name), r = r.up;
    this.#i.delete(e), this.#t.delete(e);
    for (let r of n)
      this.#n(r);
  }
};
var mi = (i, e) => {
  if (!i)
    return () => "w";
  let { O_CREAT: t, O_TRUNC: s, O_WRONLY: n, O_NOFOLLOW: r, UV_FS_O_FILEMAP: o } = i, a = s | t | n;
  if (!e) {
    let h = typeof r == "number" ? r | a : "w";
    return () => h;
  }
  if (!o)
    return () => "w";
  let c = o | a;
  return (h) => h < 524288 ? c : "w";
};
var vs = 1024;
var wi = 32768;
var Es = 16;
var Xe = new Set(["File", "OldFile", "ContiguousFile"]);
var ae = new Set(["Directory", "GNUDumpDir"]);
var Rs = new Set(["Link", "SymbolicLink"]);
var yi = (i, e, t) => i !== undefined ? i : e !== undefined && e === e >>> 0 ? e : t;
var Ae = class {
  opt;
  cwd;
  win32;
  strip;
  maxDepth;
  preservePaths;
  unlink;
  keep;
  newer;
  noMtime;
  chmod;
  uid;
  gid;
  preserveOwner;
  forceChown;
  processUid;
  processGid;
  processUmask;
  umask;
  dmode;
  fmode;
  writeFlag;
  resolve;
  dirname;
  fatal;
  constructor(e) {
    let t = this.opt = k(e), s = this.win32 = t.platform === "win32";
    if (this.resolve = s ? Be : C, this.dirname = s ? jt : P, typeof t.cwd != "string")
      throw new TypeError("cwd is required");
    let n = s ? t.cwd.replaceAll("\\", "/") : t.cwd;
    if (!(s ? xe : ie)(n))
      throw new TypeError("cwd must be an absolute path");
    if (this.cwd = this.resolve(n, ""), typeof t.uid == "number" || typeof t.gid == "number") {
      if (typeof t.uid != "number" || typeof t.gid != "number")
        throw new TypeError("cannot set owner without number uid and gid");
      if (t.uid !== t.uid >>> 0 || t.gid !== t.gid >>> 0)
        throw new TypeError("uid and gid must be unsigned 32-bit integers");
      if (t.preserveOwner)
        throw new TypeError("cannot preserve owner in archive and also set owner explicitly");
      this.uid = t.uid, this.gid = t.gid;
    }
    this.processUid = t.processUid, this.processGid = t.processGid, this.preserveOwner = t.preserveOwner === undefined && typeof t.uid != "number" ? t.processUid === 0 : !!t.preserveOwner, this.forceChown = t.forceChown === true, this.maxDepth = typeof t.maxDepth == "number" ? t.maxDepth : vs, this.strip = Number(t.strip) || 0, this.preservePaths = !!t.preservePaths, this.unlink = !!t.unlink, this.keep = !!t.keep, this.newer = !!t.newer, this.noMtime = !!t.noMtime, this.chmod = !!t.chmod, this.processUmask = this.chmod ? typeof t.processUmask == "number" ? t.processUmask : 18 : 0, this.umask = typeof t.umask == "number" ? t.umask : this.processUmask, this.dmode = t.dmode || 511 & ~this.umask, this.fmode = t.fmode || 438 & ~this.umask, this.writeFlag = mi(t.fs.constants, s);
  }
  warn(e, t, s = {}) {
    (e === "TAR_BAD_ARCHIVE" || e === "TAR_ABORT") && (s.recoverable = false), s.cwd = this.cwd, S(this.opt, e, t, s);
  }
  readerOptions() {
    return k(this.opt, { strict: false, onwarn: (e, t, s) => this.warn(e, t, s) });
  }
  entryError(e, t) {
    if (this.fatal?.error === e || e?.name === "CwdError")
      throw e;
    this.warn("TAR_ENTRY_ERROR", e, { entry: t });
  }
  fail(e) {
    return this.fatal ??= { error: e }, e;
  }
  #e(e, t) {
    let s = e[t];
    if (!s || this.preservePaths)
      return true;
    let [n, r] = He(s), o = r.replaceAll("\\", "/").split("/");
    if (o.includes("..")) {
      if (t === "path" || e.type === "Link")
        return this.warn("TAR_ENTRY_ERROR", `${t} contains '..'`, { entry: e, [t]: s }), false;
      let a = o.findIndex((l) => l !== ".." && l !== "." && l !== "");
      if (a !== -1 && o.includes("..", a))
        return this.warn("TAR_ENTRY_ERROR", `${t} contains '..' after a path portion`, { entry: e, [t]: s }), false;
      let c = P(he(e.path)), h = he(j(c, o.join("/")));
      if (h.startsWith("../") || h === "..")
        return this.warn("TAR_ENTRY_ERROR", `${t} escapes extraction directory`, { entry: e, [t]: s }), false;
    }
    return n && (e[t] = r, this.warn("TAR_ENTRY_INFO", `stripping ${n} from absolute ${t}`, { entry: e, [t]: s })), true;
  }
  check(e) {
    let t = e.path, s = t.split("/");
    if (this.strip) {
      if (s.length < this.strip)
        return false;
      if (e.type === "Link") {
        let c = String(e.linkpath).split("/");
        if (c.length < this.strip)
          return false;
        e.linkpath = c.slice(this.strip).join("/");
      }
      if (s.splice(0, this.strip), s.every((c) => c === ""))
        return false;
      e.path = s.join("/");
    }
    let { maxDepth: n } = this;
    if (isFinite(n) && s.length > n)
      return this.warn("TAR_ENTRY_ERROR", "path excessively deep", { entry: e, path: t, depth: s.length, maxDepth: n }), false;
    let { linkpath: r } = e;
    if (r && isFinite(n) && r.split("/").length > n)
      return this.warn("TAR_ENTRY_ERROR", "linkpath excessively deep", { entry: e, path: t, linkpath: r, maxDepth: n }), false;
    for (let c of ["path", "linkpath"]) {
      let { length: h } = e[c] ?? "";
      if (h > wi)
        return this.warn("TAR_ENTRY_ERROR", `${c} excessively long`, { entry: e, path: t, length: h, maxLength: wi }), false;
    }
    if (!this.#e(e, "path") || !this.#e(e, "linkpath"))
      return false;
    let { cwd: o } = this, a = this.resolve(o, e.path);
    if (!this.preservePaths && a !== o && !a.startsWith(o.endsWith("/") ? o : o + "/"))
      return this.warn("TAR_ENTRY_ERROR", "path escaped extraction target", { entry: e, path: e.path, resolvedPath: a, cwd: o }), false;
    if (a === o && !ae.has(e.type))
      return false;
    if (this.win32) {
      let c = $(a);
      a = c + dt(a.slice(c.length));
      let h = $(e.path);
      e.path = h + dt(e.path.slice(h.length));
    }
    if (e.absolute = a, typeof e.mode == "number" && (e.mode &= 511), ae.has(e.type))
      e.mode && (e.mode |= 448);
    else if (!Xe.has(e.type) && !Rs.has(e.type))
      return e.unsupported = true, this.warn("TAR_ENTRY_UNSUPPORTED", `unsupported entry type: ${e.type}`, { entry: e }), false;
    return true;
  }
  reservedPaths(e) {
    let { path: t, linkpath: s } = e;
    return s ? [t, e.type === "SymbolicLink" && !ie(s) ? j(P(t), s) : s] : [t];
  }
  mkdirOptions(e) {
    return { uid: this.uid, gid: this.gid, processUid: this.processUid, processGid: this.processGid, umask: this.processUmask, preserve: this.preservePaths, unlink: this.unlink, cwd: this.cwd, mode: e };
  }
  owner(e) {
    let t = this.forceChown || this.preserveOwner && (typeof e.uid == "number" && e.uid !== this.processUid || typeof e.gid == "number" && e.gid !== this.processGid) || typeof this.uid == "number" && this.uid !== this.processUid || typeof this.gid == "number" && this.gid !== this.processGid, s = yi(this.uid, e.uid, this.processUid), n = yi(this.gid, e.gid, this.processGid);
    return t && typeof s == "number" && typeof n == "number" ? { uid: s, gid: n } : undefined;
  }
  times(e) {
    return e.mtime && !this.noMtime ? { atime: e.atime || new Date, mtime: e.mtime } : undefined;
  }
  skip(e, t) {
    return this.keep || this.newer && t.mtime > (e.mtime ?? t.mtime);
  }
  isReusable(e, t) {
    return e.type === "File" && !this.unlink && t.isFile() && t.nlink <= 1 && !this.win32;
  }
  linkParts(e, t) {
    let s = String(e.linkpath);
    return e.type === "Link" ? s.split("/") : D(this.cwd, this.resolve(this.dirname(t), s)).split("/");
  }
  parentParts(e) {
    let { cwd: t } = this, s = e === t ? t : this.dirname(e);
    return s === t ? [] : D(t, s).split("/");
  }
  symlinkError(e, t) {
    return new W(e, this.resolve(this.cwd, t.join("/")));
  }
};
var gi = (i) => i + ".DELETE." + Array.from(crypto.getRandomValues(new Uint8Array(16)), (e) => e.toString(16).padStart(2, "0")).join("");
var Te = class extends Ae {
  #e;
  #t;
  #i;
  #s = 0;
  #r;
  #n = false;
  #a;
  constructor(e) {
    super(e), this.#e = this.opt.fs, this.#t = new Re(this.win32), this.#i = q("jobs", this.opt.jobs, Es);
  }
  async extract(e) {
    let t = new b(e, this.readerOptions()), { onEntry: s } = this.opt, n = !!this.opt.transform;
    try {
      for (;!this.fatal; ) {
        let r = t.poll();
        if (r === null)
          break;
        if (r === undefined) {
          await t.fill();
          continue;
        }
        if (s && await s(r), r.bodyUsed || !this.check(r))
          continue;
        let o = [], a = !n;
        if (a && Xe.has(r.type))
          for (;; ) {
            let h = t.readBody(r);
            if (h === null)
              break;
            if (h === undefined) {
              a = false;
              break;
            }
            o.push(h);
          }
        let c = this.#c(r, o, a ? undefined : t);
        for (a || await c;this.#s >= this.#i; )
          await this.#o();
      }
    } catch (r) {
      this.fail(r);
    }
    for (await t.return().catch((r) => this.fail(r));this.#s > 0; )
      await this.#o();
    if (this.fatal) {
      let { error: r } = this.fatal;
      throw r && typeof r == "object" && "tarCode" in r && Object.assign(r, { cwd: this.cwd }), r;
    }
  }
  #o() {
    return new Promise((e) => {
      this.#r = e;
    });
  }
  #c(e, t, s) {
    return this.#s++, this.#t.reserve(this.reservedPaths(e), async () => {
      try {
        this.fatal || await this.#y(e, t, s);
      } catch (n) {
        try {
          this.entryError(n, e);
        } catch (r) {
          this.fail(r);
        }
      }
      this.#s--, this.#r?.();
    });
  }
  #h(e, t) {
    return di(this.#e, e, this.mkdirOptions(t));
  }
  #p() {
    return this.#a ??= this.#h(this.cwd, this.dmode).then(() => {
      this.#n = true;
    }, (e) => {
      throw this.#a = undefined, e;
    });
  }
  async#y(e, t, s) {
    let n = this.#e, r = e.absolute, { cwd: o } = this;
    if (this.#n || await this.#p(), r !== o) {
      let c = this.dirname(r);
      c !== o && await this.#h(c, this.dmode);
    }
    let a = await n.lstat(r).catch(() => {});
    if (!(a && this.skip(e, a))) {
      if (a && !this.isReusable(e, a) && (a.isDirectory() && ae.has(e.type) ? this.chmod && e.mode && (a.mode & 4095) !== e.mode && await n.chmod(r, e.mode) : r !== o && (a.isDirectory() ? await n.rmdir(r) : await this.#x(r))), Xe.has(e.type))
        return this.#u(e, r, t, s);
      if (ae.has(e.type))
        await this.#l(e, r);
      else {
        await this.#f(this.linkParts(e, r));
        let c = String(e.linkpath);
        e.type === "Link" ? await n.link(this.resolve(o, c), r) : await n.symlink(c, r);
      }
      await this.#f(this.parentParts(r));
    }
  }
  async#x(e) {
    let t = this.#e;
    if (!this.win32)
      return t.unlink(e);
    let s = gi(e);
    await t.rename(e, s), await t.unlink(s);
  }
  async#f(e) {
    if (this.preservePaths)
      return;
    let t = this.cwd;
    for (let s of e) {
      t = this.resolve(t, s);
      let n = await this.#e.lstat(t).catch(() => {});
      if (!n)
        return;
      if (n.isSymbolicLink())
        throw this.symlinkError(t, e);
    }
  }
  async#l(e, t) {
    let s = this.#e;
    await this.#h(t, e.mode ?? this.dmode);
    let n = this.times(e);
    n && await s.lutimes(t, n.atime, n.mtime).catch(() => {});
    let r = this.owner(e);
    r && await s.lchown(t, r.uid, r.gid).catch(() => {});
  }
  async#u(e, t, s, n) {
    let r = this.#e, o = await r.open(t, this.writeFlag(e.size), e.mode ?? this.fmode);
    try {
      if (await this.#f(this.parentParts(t)), n)
        await this.#w(e, s, n, o);
      else
        for (let h of s)
          await o.write(h);
      let a = this.times(e);
      if (a) {
        let { atime: h, mtime: l } = a;
        await o.utimes(h, l).catch(async (d) => {
          await r.utimes(t, h, l).catch(() => {
            throw d;
          });
        });
      }
      let c = this.owner(e);
      if (c) {
        let { uid: h, gid: l } = c;
        await o.chown(h, l).catch(async (d) => {
          await r.chown(t, h, l).catch(() => {
            throw d;
          });
        });
      }
    } catch (a) {
      throw await o.close().catch(() => {}), a;
    }
    await o.close();
  }
  async#w(e, t, s, n) {
    let r = 0, o = async () => {
      if (r < t.length)
        return t[r++];
      try {
        for (;; ) {
          let f = s.readBody(e);
          if (f !== undefined)
            return f;
          await s.fill();
        }
      } catch (f) {
        throw this.fail(f);
      }
    }, a = this.opt.transform?.(e);
    if (!a) {
      let f, w;
      try {
        for (let u;(u = await o()) && (await f, !w); )
          f = n.write(u).then(() => {}, (m) => {
            w = { error: m };
          });
      } finally {
        await f;
      }
      if (w)
        throw w.error;
      return;
    }
    let c = a.writable.getWriter(), h = a.readable.getReader(), l, d = async (f) => {
      l ??= { error: f }, await h.cancel(f).catch(() => {}), await c.abort(f).catch(() => {});
    }, p = (async () => {
      try {
        for (let f;f = await o(); )
          await c.write(f);
        await c.close();
      } catch (f) {
        await d(f);
      }
    })();
    try {
      for (;; ) {
        let { done: f, value: w } = await h.read();
        if (f)
          break;
        await n.write(w);
      }
    } catch (f) {
      await d(f);
    }
    if (await p, l)
      throw l.error;
  }
};
var xi = () => new TypeError("extract needs input or file");
var Ke = async (i, e) => {
  let t = y(i), s = t.input ?? (t.file ? B(t.fs, t.file, t.maxReadSize) : undefined);
  if (!s)
    throw xi();
  let [n, r] = e?.length ? Q(e, t.filter) : [];
  n && (t.filter = n), await new Te(t).extract(s), r?.(t);
};
var Si = 64 * 1024;
var et = 64 * 1024;
var tt = (i, e = false, t) => {
  let s, n, r = false, o = false, a, c, h = e ? new Uint8Array(et) : undefined, l = 0, d = (u) => new Promise((m) => {
    a = m, i.write(u, () => m());
  }), p = async (u) => {
    l && await d(u.subarray(0, l)), l = 0;
  }, f = () => {
    o = true, a?.(), c?.();
  }, w = () => {
    f(), i.destroy();
  };
  return i.pause(), i.on("data", (u) => {
    t?.(u), t = undefined, r = false, i.pause(), s.enqueue(u);
  }), i.on("end", () => {
    o || s.close();
  }), i.on("error", (u) => {
    s.error(u), n.error(u), f();
  }), i.on("close", f), { readable: new ReadableStream({ start: (u) => {
    s = u;
  }, pull: () => {
    r = true, c?.(), i.resume();
  }, cancel: (u) => {
    n.error(u), w();
  } }, { highWaterMark: 0 }), writable: new WritableStream({ start: (u) => {
    n = u;
    let { signal: m } = u;
    m.addEventListener("abort", () => {
      s.error(m.reason), w();
    });
  }, write: async (u) => {
    h ? (l + u.length > et && await p(h), u.length > et ? await d(u) : (h.set(u, l), l += u.length)) : await d(u), !r && !o && await new Promise((m) => c = m);
  }, close: async () => {
    h && await p(h), await new Promise((u) => {
      a = u, i.end();
    });
  } }) };
};
var Fs = (i) => i >= Os.MAX_LENGTH ? {} : { maxOutputLength: Math.max(1, Math.floor(i)) };
var kt = (i, e, t, s, n) => ({ ...i, decompress: () => tt(t({ chunkSize: et })), compress: (r) => tt(e(r), true), decompressSync: (r, { maxOutputLength: o }) => {
  try {
    return n(r, Fs(o));
  } catch (a) {
    throw a?.code !== "ERR_BUFFER_TOO_LARGE" ? a : new Error(`max decompression ratio exceeded: the output is larger than ${o} bytes`);
  }
}, compressSync: s });
var Ai = (i) => {
  i[9] = 255;
};
var St = (i = Ps) => {
  let { createBrotliCompress: e, createBrotliDecompress: t, brotliCompressSync: s, brotliDecompressSync: n, createZstdCompress: r, createZstdDecompress: o, zstdCompressSync: a, zstdDecompressSync: c } = i, l = [{ ...kt({ name: "gzip", headLength: 2, detect: (d) => d[0] === 31 && d[1] === 139 }, i.createGzip, i.createGunzip, i.gzipSync, i.gunzipSync), compress: ({ portable: d, ...p } = {}) => tt(i.createGzip(p), true, d ? Ai : undefined), compressSync: (d, { portable: p, ...f } = {}) => {
    let w = i.gzipSync(d, f);
    return p && Ai(w), w;
  } }];
  return e && t && s && n && l.push(kt({ name: "brotli", headLength: 0, detect: () => false, extensions: [".tar.br", ".tbr"] }, e, t, s, n)), r && o && a && c && l.push(kt({ name: "zstd", headLength: 4, detect: (d) => d[0] === 40 && d[1] === 181 && d[2] === 47 && d[3] === 253 }, r, o, a, c)), l;
};
var ee = Us;
var Cs = process.platform === "win32" ? "win32" : "posix";
var Ds = St();
var x = (i, e, t) => {
  let s = y(i);
  return s.fs ??= e, s.platform ??= Cs, s.codecs = [...s.codecs ?? [], ...Ds], t && (s.cwd = Ls(s.cwd ?? ""), s.processUid ??= process.getuid?.(), s.processGid ??= process.getgid?.(), s.processUname ??= process.env.USER, s.chmod && (s.processUmask ??= process.umask())), s;
};
var Ro = (i, e) => Ve(x(i, ee, false), e);
var To = (i, e) => Ke(x(i, ee, true), e);

// ../../registry-format/src/inspect.ts
function describeEntryType(type) {
  if (type === "SymbolicLink")
    return "symlink";
  if (type === "Link")
    return "hardlink";
  return `${type} entry`;
}
var extractFailed = (detail) => new RegistryError("ERR_REGISTRY_EXTRACT_FAILED", detail);
var manifestInvalid = (detail) => new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", detail);
function readRegularFile(path, missing, maxBytes) {
  let fd;
  try {
    fd = openSync2(path, "r");
  } catch {
    throw missing();
  }
  try {
    const st = fstatSync2(fd);
    if (!st.isFile())
      throw missing();
    if (maxBytes !== undefined && st.size > maxBytes)
      throw manifestInvalid("manifest is too large");
    return readFileSync(fd);
  } finally {
    closeSync2(fd);
  }
}
async function inspectPackage(tgz, work) {
  let entries = 0;
  let declaredBytes = 0;
  let badEntry;
  const files = [];
  await Ro({
    file: tgz,
    onReadEntry: (entry) => {
      entries++;
      if (badEntry === undefined && entry.type !== "File" && entry.type !== "Directory") {
        badEntry = `package entry ${entry.path} is a ${describeEntryType(entry.type)}; only files and directories are allowed`;
      }
      if (entry.type === "File")
        files.push(entry.path.replaceAll("\\", "/"));
      declaredBytes += entry.size ?? 0;
    }
  });
  if (badEntry !== undefined)
    throw extractFailed(badEntry);
  if (entries > MAX_ENTRY_COUNT) {
    throw extractFailed(`package has more than ${String(MAX_ENTRY_COUNT)} entries`);
  }
  if (declaredBytes > MAX_UNPACKED_BYTES) {
    throw extractFailed("package unpacked size exceeds 200 MiB");
  }
  const out = join(work, "x");
  mkdirSync(out);
  await To({
    file: tgz,
    cwd: out,
    strict: true,
    filter: (_path, entry) => {
      const type = "type" in entry ? entry.type : "File";
      return type === "File" || type === "Directory";
    }
  });
  const manifestBytes = readRegularFile(join(out, PACKAGE_MANIFEST_FILE), () => manifestInvalid(`package has no ${PACKAGE_MANIFEST_FILE} at its root`), MAX_MANIFEST_BYTES);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw manifestInvalid("manifest is not valid JSON");
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw manifestInvalid("manifest is not a JSON object");
  }
  const m = manifest;
  const entryRel = rawManifestEntryRelPath(m);
  const entryPath = resolve(out, entryRel);
  const missing = () => manifestInvalid(`extension entry ${entryRel} is missing or outside the package`);
  if (!entryPath.startsWith(resolve(out) + sep))
    throw missing();
  const entryBytes = readRegularFile(entryPath, missing);
  return {
    manifestBytes,
    manifest: m,
    entryHash: createHash4("sha256").update(entryBytes).digest("hex"),
    files: files.toSorted(codeUnitCompare)
  };
}
// ../../registry-format/src/liveness-file.ts
import { createHash as createHash5, sign as sign3 } from "node:crypto";
var import_tweetnacl4 = __toESM(require_nacl_fast(), 1);
var LIVENESS_FILE = "liveness.json";
var MAX_LIVENESS_BYTES = 4 * 1024 * 1024;
var LIVENESS_TEST_FAILURES = ["run-failed", "run-timeout", "sandbox-unavailable"];
var KEY_RE4 = /^[A-Za-z0-9+/]{43}=$/;
var SIGNATURE_RE5 = /^[A-Za-z0-9+/]{86}==$/;
var NIMBUS_VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,64})?$/;
var MAX_HOSTS = 1000;
function invalid5(detail) {
  return new RegistryError("ERR_LIVENESS_INVALID", detail);
}
function parseLivenessFile(bytes) {
  const raw = decodeJsonFile(bytes, "liveness.json", MAX_LIVENESS_BYTES, invalid5);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid5("liveness.json must be an object");
  }
  return readEnvelope(raw);
}
var REQUIRED_KEYS = [
  "format",
  "livenessKey",
  "sequence",
  "generatedAt",
  "nimbusVersion",
  "extensions",
  "signature"
];
var ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function isIsoUtc(v) {
  if (typeof v !== "string" || !ISO_UTC_RE.test(v))
    return false;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms))
    return false;
  return new Date(ms).toISOString().slice(0, 10) === v.slice(0, 10);
}
function readSequence(v) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
    throw invalid5("sequence must be a positive integer");
  }
  return v;
}
function readPatterned(v, re, detail) {
  if (typeof v !== "string" || !re.test(v))
    throw invalid5(detail);
  return v;
}
function readEnvelope(o) {
  for (const k of REQUIRED_KEYS) {
    if (!Object.hasOwn(o, k))
      throw invalid5(`liveness.json is missing key: ${k}`);
  }
  if (o["format"] !== 1)
    throw invalid5("unsupported liveness format");
  const sequence = readSequence(o["sequence"]);
  const livenessKey = readPatterned(o["livenessKey"], KEY_RE4, "livenessKey is malformed");
  const signature = readPatterned(o["signature"], SIGNATURE_RE5, "signature is malformed");
  const generatedAt = o["generatedAt"];
  if (!isIsoUtc(generatedAt))
    throw invalid5("generatedAt is not a timestamp");
  const nimbusVersion = readPatterned(o["nimbusVersion"], NIMBUS_VERSION_RE, "nimbusVersion is malformed");
  return {
    ...o,
    format: 1,
    livenessKey,
    sequence,
    generatedAt,
    nimbusVersion,
    extensions: o["extensions"],
    signature
  };
}
function livenessSigningBytes(doc) {
  const { signature: _omitted, ...rest } = doc;
  return new TextEncoder().encode(canonicalize(rest));
}
function verifyLivenessFile(doc, indexLivenessKey) {
  return new Promise((resolve) => {
    if (doc.livenessKey !== indexLivenessKey) {
      throw new RegistryError("ERR_LIVENESS_KEY_MISMATCH", "liveness key differs from the key the index names");
    }
    let ok;
    try {
      ok = import_tweetnacl4.default.sign.detached.verify(livenessSigningBytes(doc), new Uint8Array(Buffer.from(doc.signature, "base64")), new Uint8Array(Buffer.from(doc.livenessKey, "base64")));
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new RegistryError("ERR_LIVENESS_SIGNATURE_INVALID", "liveness signature does not verify");
    }
    resolve();
  });
}
function signLivenessFile(unsigned, seed) {
  return new Promise((resolve) => {
    const { signature: _omitted, ...rest } = unsigned;
    const sig = sign3(null, livenessSigningBytes(rest), privateKeyFromSeed(seed));
    resolve({ ...rest, signature: sig.toString("base64") });
  });
}
function isObject3(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function onlyKeys(o, allowed) {
  return Object.keys(o).every((k) => allowed.includes(k));
}
function isCount(v, min, max) {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}
function readHosts(raw) {
  if (!isObject3(raw) || !onlyKeys(raw, ["declared", "answered"]))
    throw invalid5("hosts");
  const declared = raw["declared"];
  if (!isCount(declared, 1, MAX_HOSTS))
    throw invalid5("hosts.declared");
  const answered = raw["answered"];
  if (!isCount(answered, 0, declared))
    throw invalid5("hosts.answered");
  return { declared, answered };
}
function readTests(raw) {
  if (!isObject3(raw))
    throw invalid5("tests");
  if (Object.hasOwn(raw, "failure")) {
    const failure = raw["failure"];
    if (!onlyKeys(raw, ["failure"]))
      throw invalid5("tests");
    if (!LIVENESS_TEST_FAILURES.includes(failure)) {
      throw invalid5("tests.failure");
    }
    return { failure };
  }
  if (!onlyKeys(raw, ["cases", "passed"]))
    throw invalid5("tests");
  const cases = raw["cases"];
  if (!isCount(cases, 1, MAX_EVAL_CASES))
    throw invalid5("tests.cases");
  const passed = raw["passed"];
  if (!isCount(passed, 0, cases))
    throw invalid5("tests.passed");
  return { cases, passed };
}
function readBaseline(raw) {
  try {
    return parseEvalBaseline(raw);
  } catch (e) {
    if (e instanceof RegistryError && e.code === "ERR_REGISTRY_EVAL_QUALITY_INVALID") {
      throw invalid5("baseline");
    }
    throw e;
  }
}
function parseLivenessEntry(raw) {
  if (!isObject3(raw) || !onlyKeys(raw, ["checkedAt", "hosts", "tests", "baseline"])) {
    throw invalid5("entry");
  }
  const checkedAt = raw["checkedAt"];
  if (!isIsoUtc(checkedAt))
    throw invalid5("checkedAt");
  const hosts = Object.hasOwn(raw, "hosts") ? readHosts(raw["hosts"]) : undefined;
  const tests = Object.hasOwn(raw, "tests") ? readTests(raw["tests"]) : undefined;
  const baseline = Object.hasOwn(raw, "baseline") ? readBaseline(raw["baseline"]) : undefined;
  if (hosts === undefined && tests === undefined && baseline === undefined) {
    throw invalid5("entry carries no result");
  }
  return {
    checkedAt,
    ...hosts === undefined ? {} : { hosts },
    ...tests === undefined ? {} : { tests },
    ...baseline === undefined ? {} : { baseline }
  };
}
// ../../registry-format/src/osi-licenses.ts
var OSI_LICENSE_IDS = new Set(("0BSD AFL-3.0 AGPL-3.0 AGPL-3.0-only AGPL-3.0-or-later Apache-2.0 Artistic-2.0 BlueOak-1.0.0 " + "BSD-2-Clause BSD-3-Clause BSL-1.0 CDDL-1.0 CECILL-2.1 ECL-2.0 EPL-1.0 EPL-2.0 EUPL-1.2 " + "GPL-2.0 GPL-2.0-only GPL-2.0-or-later GPL-3.0 GPL-3.0-only GPL-3.0-or-later ISC LGPL-2.1 " + "LGPL-2.1-only LGPL-2.1-or-later LGPL-3.0 LGPL-3.0-only LGPL-3.0-or-later MIT MIT-0 MPL-2.0 " + "MS-PL MS-RL NCSA OFL-1.1 OSL-3.0 PostgreSQL Python-2.0 UPL-1.0 Unlicense Zlib").split(" "));
// ../../registry-format/src/provenance.ts
var REPOSITORY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
var COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
var WORKFLOW_RE = /^[A-Za-z0-9._/@+-]{1,200}$/;
var SLSA_V1 = "https://slsa.dev/provenance/v1";
var MAX_PROVENANCE_BUNDLE_BYTES = 64 * 1024;
var BUNDLE_MEDIA_TYPES = new Set([
  "application/vnd.dev.sigstore.bundle+json;version=0.2",
  "application/vnd.dev.sigstore.bundle.v0.3+json"
]);
var isObject4 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function readManifestRepository(rawManifest) {
  if (!isObject4(rawManifest))
    return;
  const v = rawManifest["repository"];
  return typeof v === "string" && REPOSITORY_RE.test(v) ? v : undefined;
}
var sameRepository = (a, b) => a.toLowerCase() === b.toLowerCase();
function provenanceBundlePath(id, version) {
  return `extensions/${id}/${version}/provenance.json`;
}
function githubPath(uri) {
  if (typeof uri !== "string")
    return;
  let url;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.search !== "") {
    return;
  }
  const segments = url.pathname.split("/").slice(1);
  const [owner, repo, ...rest] = segments;
  if (owner === undefined || repo === undefined)
    return;
  const repository = `${owner}/${repo}`;
  if (!REPOSITORY_RE.test(repository))
    return;
  return { repository, rest: rest.join("/") };
}
function bundleOf(entry) {
  const attestation = entry["attestation"];
  const bundle = isObject4(attestation) ? attestation["bundle"] : undefined;
  if (!isObject4(bundle))
    return;
  const mediaType = bundle["mediaType"];
  if (typeof mediaType !== "string" || !BUNDLE_MEDIA_TYPES.has(mediaType))
    return;
  const text = JSON.stringify(bundle);
  return new TextEncoder().encode(text).length <= MAX_PROVENANCE_BUNDLE_BYTES ? text : undefined;
}
function fromEntry(entry, repository, verifiedAt) {
  if (!isObject4(entry))
    return { ok: false, reason: "an attestation entry is not an object" };
  const result = entry["verificationResult"];
  const statement = isObject4(result) ? result["statement"] : undefined;
  if (!isObject4(statement) || statement["predicateType"] !== SLSA_V1) {
    return { ok: false, reason: "not a SLSA v1 build provenance attestation" };
  }
  const signature = isObject4(result) ? result["signature"] : undefined;
  const cert = isObject4(signature) ? signature["certificate"] : undefined;
  if (!isObject4(cert))
    return { ok: false, reason: "the attestation carries no certificate" };
  const source = githubPath(cert["sourceRepositoryURI"]);
  if (source?.rest !== "" || !sameRepository(source.repository, repository)) {
    return { ok: false, reason: `the attestation was not built from ${repository}` };
  }
  const commit = cert["sourceRepositoryDigest"];
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) {
    return { ok: false, reason: "the attestation names no source commit" };
  }
  const config = githubPath(cert["buildConfigURI"]);
  if (config === undefined || !sameRepository(config.repository, repository)) {
    return { ok: false, reason: `the attestation's workflow is not in ${repository}` };
  }
  const workflow = config.rest;
  if (!WORKFLOW_RE.test(workflow)) {
    return { ok: false, reason: "the attestation's workflow path is not recognisable" };
  }
  const runner = cert["runnerEnvironment"] === "github-hosted" ? "github-hosted" : "self-hosted";
  const bundle = bundleOf(entry);
  return {
    ok: true,
    provenance: {
      sourceRepository: source.repository,
      commit,
      workflow,
      runner,
      verifiedAt
    },
    ...bundle !== undefined && { bundle }
  };
}
function provenanceFromGhVerify(output, repository, verifiedAt) {
  if (!REPOSITORY_RE.test(repository))
    return { ok: false, reason: "malformed repository" };
  if (!Array.isArray(output) || output.length === 0) {
    return { ok: false, reason: "gh returned no attestations" };
  }
  let last = { ok: false, reason: "no attestation qualified" };
  for (const entry of output) {
    const r = fromEntry(entry, repository, verifiedAt);
    if (r.ok)
      return r;
    last = r;
  }
  return last;
}
// ../../registry-format/src/rotation-graph.ts
function walk(start, next, allow) {
  const seen = new Set;
  const queue = [start];
  while (queue.length > 0) {
    const node = queue.shift();
    for (const n of next(node)) {
      if (seen.has(n) || n === start || !allow(n))
        continue;
      seen.add(n);
      queue.push(n);
    }
  }
  return seen;
}
function adjacency(edges, reverse) {
  const out = new Map;
  for (const e of edges) {
    const [a, b] = reverse ? [e.to, e.from] : [e.from, e.to];
    const list = out.get(a) ?? [];
    list.push(b);
    out.set(a, list);
  }
  return out;
}
function ancestorsOf(edges, fp) {
  const back = adjacency(edges, true);
  return walk(fp, (n) => back.get(n) ?? [], () => true);
}
function successorsOf(edges, fp, usable) {
  if (!usable(fp))
    return { reachable: new Set, terminal: new Set };
  const fwd = adjacency(edges, false);
  const reachable = walk(fp, (n) => fwd.get(n) ?? [], usable);
  const terminal = new Set;
  for (const n of reachable) {
    const onward = (fwd.get(n) ?? []).filter((m) => usable(m) && m !== n);
    if (onward.length === 0)
      terminal.add(n);
  }
  return { reachable, terminal };
}

// ../../registry-format/src/publisher-statements/key-graph.ts
function indexedPublisherStatements(index) {
  return readStatementList(index.statements).statements.filter((s) => (s.kind === "key.rotate" || s.kind === "key.revoke") && verifyTrustStatement(s, {}) === "publisher");
}
function boundKeys(index, publisherId) {
  const out = new Set;
  for (const e of Object.values(index.extensions)) {
    if (e.publisher.id === publisherId)
      out.add(e.publisher.key);
  }
  return out;
}
var rotationsOf = (list) => list.filter((s) => s.kind === "key.rotate");
var edgesOf = (rotations) => rotations.map((r) => ({
  from: publisherKeyFingerprint(r.fromKey),
  to: publisherKeyFingerprint(r.toKey)
}));
var signingKey = (s) => s.kind === "key.rotate" ? s.fromKey : s.signerKey;
function stateOf(index, publisherId, list = indexedPublisherStatements(index), bound = boundKeys(index, publisherId)) {
  const mine = list.filter((s) => s.publisherId === publisherId);
  return {
    bound: new Set(bound),
    rotations: rotationsOf(mine),
    revokedFps: new Set(mine.filter((s) => s.kind === "key.revoke").map((s) => s.keyFingerprint))
  };
}
function revokedIn(state, fp) {
  if (state.revokedFps.has(fp))
    return true;
  for (const a of ancestorsOf(edgesOf(state.rotations), fp)) {
    if (state.revokedFps.has(a))
      return true;
  }
  return false;
}
function currentOf(state) {
  const keyByFp = new Map;
  for (const k of state.bound)
    keyByFp.set(publisherKeyFingerprint(k), k);
  for (const r of state.rotations) {
    keyByFp.set(publisherKeyFingerprint(r.fromKey), r.fromKey);
    keyByFp.set(publisherKeyFingerprint(r.toKey), r.toKey);
  }
  const edges = edgesOf(state.rotations);
  const usable = (fp) => !state.revokedFps.has(fp);
  const rotatedAway = new Set(edges.map((e) => e.from));
  const current = new Set;
  for (const k of state.bound) {
    const fp = publisherKeyFingerprint(k);
    if (!usable(fp))
      continue;
    const { reachable } = successorsOf(edges, fp, usable);
    for (const n of [fp, ...reachable]) {
      if (!rotatedAway.has(n))
        current.add(keyByFp.get(n));
    }
  }
  return current;
}
function publisherKeyStanding(index, publisherId, key) {
  const state = stateOf(index, publisherId);
  const current = [...currentOf(state)].sort(codeUnitCompare);
  const refuse = (reason) => ({
    ok: false,
    reason,
    current
  });
  if (revokedIn(state, publisherKeyFingerprint(key)))
    return refuse("revoked");
  if (state.bound.size === 0)
    return { ok: true };
  if (current.length === 1 && current[0] === key)
    return { ok: true };
  if (current.length > 1)
    return refuse("fork");
  const known = new Set([...state.bound, ...state.rotations.map((r) => r.fromKey)]);
  if (known.has(key))
    return refuse("superseded");
  const looped = current.length === 0 && [...state.bound].some((k) => !state.revokedFps.has(publisherKeyFingerprint(k)));
  return refuse(looped ? "fork" : "unrelated");
}

// ../../registry-format/src/publisher-statements/limits.ts
var MAX_REGISTRY_STATEMENTS = 1000;
var MAX_ROTATIONS_PER_PUBLISHER = 20;
var MAX_STATEMENTS_PER_PUBLISHER = 50;

// ../../registry-format/src/publisher-statements/admission-rounds.ts
function reachOf(bound, rotations) {
  const reach = new Set(bound);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rotations) {
      if (reach.has(r.fromKey) && !reach.has(r.toKey)) {
        reach.add(r.toKey);
        grew = true;
      }
    }
  }
  return reach;
}
function hasRoom(budget, id, publisherId, skip) {
  if (budget.total >= budget.cap) {
    skip(id, `${budget.where} is at its statement cap (${String(budget.cap)})`);
    return false;
  }
  if (budget.publisher >= MAX_STATEMENTS_PER_PUBLISHER) {
    skip(id, `publisher ${publisherId} is at its statement cap (${String(MAX_STATEMENTS_PER_PUBLISHER)})`);
    return false;
  }
  return true;
}
function spend(budget) {
  budget.total++;
  budget.publisher++;
}
function forks(pending, admitted) {
  const targets = new Map;
  const add = (from, to) => {
    const set = targets.get(from) ?? new Set;
    set.add(to);
    targets.set(from, set);
  };
  for (const r of admitted)
    add(r.fromKey, r.toKey);
  for (const p of pending)
    if (p.s.kind === "key.rotate")
      add(p.s.fromKey, p.s.toKey);
  const out = new Set;
  for (const p of pending) {
    if (p.s.kind === "key.rotate" && (targets.get(p.s.fromKey)?.size ?? 0) > 1)
      out.add(p.id);
  }
  return out;
}
var fromRevoked = (run, r) => revokedIn(run.state, publisherKeyFingerprint(r.fromKey));
function admitRevocationRound(run, reach) {
  let progressed = false;
  for (const [id, p] of run.revocations) {
    const r = p.s;
    if (!reach.has(r.signerKey))
      continue;
    run.revocations.delete(id);
    if (run.state.revokedFps.has(r.keyFingerprint)) {
      run.skip(id, `redundant: key ${r.keyFingerprint} is already revoked`);
      continue;
    }
    if (!hasRoom(run.budget, id, r.publisherId, run.skip))
      continue;
    run.state.revokedFps.add(r.keyFingerprint);
    spend(run.budget);
    run.admitted.push(p);
    progressed = true;
  }
  return progressed;
}
function admitRotationRound(run, reach) {
  let progressed = false;
  const reachedNow = new Set;
  for (const [id, p] of run.rotations) {
    const r = p.s;
    if (!reach.has(r.fromKey) || fromRevoked(run, r))
      continue;
    run.rotations.delete(id);
    if (reach.has(r.toKey) || reachedNow.has(r.toKey)) {
      run.skip(id, `key ${publisherKeyFingerprint(r.toKey)} is already reached: a loop or a repeat`);
      continue;
    }
    if (run.state.rotations.length >= MAX_ROTATIONS_PER_PUBLISHER) {
      run.skip(id, `publisher ${r.publisherId} is at its rotation cap (${String(MAX_ROTATIONS_PER_PUBLISHER)})`);
      continue;
    }
    if (!hasRoom(run.budget, id, r.publisherId, run.skip))
      continue;
    run.state.rotations.push(r);
    reachedNow.add(r.toKey);
    spend(run.budget);
    run.admitted.push(p);
    progressed = true;
  }
  return progressed;
}
function leftoverReason(run, p, publisherId) {
  if (p.s.kind === "key.rotate" && fromRevoked(run, p.s)) {
    return `from revoked key ${publisherKeyFingerprint(p.s.fromKey)}`;
  }
  return `signing key ${publisherKeyFingerprint(signingKey(p.s))} is not bound to publisher ${publisherId} in ${run.budget.where} (directly or through an admitted rotation)`;
}
function admitForPublisher(publisherId, mine, state, budget, skip) {
  const pendingRotations = mine.filter((p) => p.s.kind === "key.rotate");
  const forked = forks(pendingRotations, state.rotations);
  for (const p of pendingRotations) {
    if (!forked.has(p.id))
      continue;
    const from = publisherKeyFingerprint(p.s.fromKey);
    skip(p.id, `fork: key ${from} already rotates, or is asked to rotate, to a different key`);
  }
  const run = {
    state,
    budget,
    skip,
    revocations: new Map(mine.filter((p) => p.s.kind === "key.revoke").map((p) => [p.id, p])),
    rotations: new Map(pendingRotations.filter((p) => !forked.has(p.id)).map((p) => [p.id, p])),
    admitted: []
  };
  let progressed = true;
  while (progressed) {
    const reach = reachOf(state.bound, state.rotations);
    const revoked = admitRevocationRound(run, reach);
    const rotated = admitRotationRound(run, reach);
    progressed = revoked || rotated;
  }
  for (const p of [...run.revocations.values(), ...run.rotations.values()]) {
    skip(p.id, leftoverReason(run, p, publisherId));
  }
  return run.admitted;
}

// ../../registry-format/src/publisher-statements.ts
function publisherAfterPublish(existing, signer) {
  return existing?.publisher.key === signer.key ? existing.publisher : signer;
}
function admitterOf(index, opts) {
  return {
    bound: opts.boundKeys ?? ((publisherId) => boundKeys(index, publisherId)),
    cap: opts.maxStatements ?? MAX_REGISTRY_STATEMENTS,
    where: opts.where ?? "this index",
    unbound: opts.unbound ?? ((publisherId) => `publisher ${publisherId} has no extension in this index`)
  };
}
function structural(at, raw, skip) {
  let s;
  try {
    s = parseTrustStatement(raw);
  } catch (e) {
    skip(undefined, `not a valid statement: ${e.message}`);
    return;
  }
  const id = trustStatementId(s);
  if (s.kind !== "key.rotate" && s.kind !== "key.revoke") {
    skip(id, `${s.kind} is signed by a root key, not a publisher; a registry admits only key.rotate and key.revoke here`);
    return;
  }
  if (verifyTrustStatement(s, {}) !== "publisher") {
    skip(id, `${s.kind} is not signed by the key it concerns`);
    return;
  }
  if (at.bound(s.publisherId).size === 0) {
    skip(id, at.unbound(s.publisherId));
    return;
  }
  return { id, s };
}
function newCandidates(at, raws, existingIds, skip) {
  const byId = new Map;
  for (const raw of raws) {
    const p = structural(at, raw, skip);
    if (p !== undefined && !existingIds.has(p.id))
      byId.set(p.id, p);
  }
  return [...byId.values()].sort((a, b) => codeUnitCompare(a.id, b.id));
}
function admitPublisherStatements(index, candidates, opts = {}) {
  const at = admitterOf(index, opts);
  const existingRaw = Array.isArray(index.statements) ? [...index.statements] : [];
  const indexed = indexedPublisherStatements(index);
  const existingIds = new Set(readStatementList(index.statements).statements.map(trustStatementId));
  const skippedAll = [];
  const skip = (id, reason) => {
    skippedAll.push({ id, reason });
  };
  const fresh = newCandidates(at, candidates, existingIds, skip);
  const total = { value: existingRaw.length };
  const admitted = [];
  const publishers = [...new Set(fresh.map((p) => p.s.publisherId))].sort(codeUnitCompare);
  for (const publisherId of publishers) {
    const state = stateOf(index, publisherId, indexed, new Set(at.bound(publisherId)));
    const mine = fresh.filter((p) => p.s.publisherId === publisherId);
    const already = indexed.filter((x) => x.publisherId === publisherId).length;
    const budget = {
      total: total.value,
      publisher: already,
      cap: at.cap,
      where: at.where
    };
    admitted.push(...admitForPublisher(publisherId, mine, state, budget, skip));
    total.value = budget.total;
  }
  return {
    index: admitted.length === 0 ? index : { ...index, statements: [...existingRaw, ...admitted.map((p) => p.s)] },
    admitted: admitted.map((p) => p.s),
    skipped: skippedAll
  };
}
// ../../registry-format/src/read-at-most.ts
import { closeSync as closeSync3, openSync as openSync3, readSync as readSync2 } from "node:fs";
var READ_CHUNK_BYTES = 64 * 1024;
function readAtMost(path, max) {
  const fd = openSync3(path, "r");
  try {
    const chunks = [];
    let total = 0;
    while (total < max) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, max - total));
      const got = readSync2(fd, chunk, 0, chunk.length, null);
      if (got === 0)
        break;
      chunks.push(chunk.subarray(0, got));
      total += got;
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  } finally {
    closeSync3(fd);
  }
}
// ../../registry-format/src/sign.ts
import { createPublicKey, sign as sign4, verify } from "node:crypto";
function publicKeyFromSeed(seed) {
  const jwk = createPublicKey(privateKeyFromSeed(seed)).export({ format: "jwk" });
  return new Uint8Array(Buffer.from(jwk.x, "base64url"));
}
var SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
function signIndex(unsigned, privkey) {
  return new Promise((resolve) => {
    const { signature: _omitted, ...rest } = unsigned;
    const sig = sign4(null, registryIndexSigningBytes(rest), privateKeyFromSeed(privkey));
    resolve({ ...rest, signature: sig.toString("base64") });
  });
}

// ../../registry-format/src/registry-requests.ts
var REQUEST_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
var REVOKE_KEYS = ["kind", "publisherId", "keyFingerprint", "reason"];
var TAKEDOWN_KEYS = ["kind", "extensionId", "publisherId", "versions", "reason"];
var TAKEDOWN_REQUIRED = ["kind", "extensionId", "versions", "reason"];
var PLACEHOLDER_KEY = `${"A".repeat(43)}=`;
var PLACEHOLDER_SIGNATURE = `${"A".repeat(86)}==`;
var PLACEHOLDER_PUBLISHER = "placeholder";
function invalid6(detail) {
  return new RegistryError("ERR_TRUST_STATEMENT_INVALID", detail);
}
function exactKeys2(o, allowed, required) {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k))
      throw invalid6(`a request has an unknown key: ${k}`);
  }
  for (const k of required) {
    if (!Object.hasOwn(o, k))
      throw invalid6(`a request is missing key: ${k}`);
  }
}
function parseRegistryRequest(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid6("a request must be an object");
  }
  const o = raw;
  const signer = {
    issuedAt: "2026-01-01T00:00:00Z",
    signerKey: PLACEHOLDER_KEY,
    signature: PLACEHOLDER_SIGNATURE
  };
  if (o["kind"] === "key.revoke") {
    exactKeys2(o, REVOKE_KEYS, REVOKE_KEYS);
    const s = parseTrustStatement({ ...o, ...signer });
    return {
      kind: "key.revoke",
      publisherId: s.publisherId,
      keyFingerprint: s.keyFingerprint,
      reason: s.reason
    };
  }
  if (o["kind"] === "extension.takedown") {
    exactKeys2(o, TAKEDOWN_KEYS, TAKEDOWN_REQUIRED);
    const explicit = o["publisherId"];
    const s = parseTrustStatement({
      ...o,
      publisherId: explicit === undefined ? PLACEHOLDER_PUBLISHER : explicit,
      ...signer
    });
    return {
      kind: "extension.takedown",
      extensionId: s.extensionId,
      ...explicit === undefined ? {} : { publisherId: s.publisherId },
      versions: s.versions,
      reason: s.reason
    };
  }
  throw invalid6("a request's kind must be key.revoke or extension.takedown");
}
function takedownPublisher(req, index) {
  const entry = Object.hasOwn(index.extensions, req.extensionId) ? index.extensions[req.extensionId] : undefined;
  if (entry !== undefined) {
    if (req.publisherId !== undefined && req.publisherId !== entry.publisher.id) {
      throw invalid6(`${req.extensionId} is bound to publisher ${entry.publisher.id} in this registry, not ${req.publisherId}`);
    }
    return entry.publisher.id;
  }
  if (req.publisherId === undefined) {
    throw invalid6(`${req.extensionId} is not in this registry's index; name its publisher with --publisher to take down copies already installed`);
  }
  return req.publisherId;
}
function assertRequestSignable(req, index) {
  if (req.kind === "extension.takedown") {
    takedownPublisher(req, index);
    return;
  }
  if (req.keyFingerprint === publisherKeyFingerprint(index.rootKey)) {
    throw invalid6("a registry cannot revoke its own root key this way; re-initialise the registry instead");
  }
}
async function signRegistryRequest(req, index, rootSeed, issuedAt) {
  const signerKey = Buffer.from(publicKeyFromSeed(rootSeed)).toString("base64");
  if (signerKey !== index.rootKey) {
    throw invalid6(`the key given (fingerprint ${publisherKeyFingerprint(signerKey)}) is not this registry's root key (${publisherKeyFingerprint(index.rootKey)})`);
  }
  assertRequestSignable(req, index);
  if (req.kind === "key.revoke") {
    return signTrustStatement({ ...req, issuedAt, signerKey }, rootSeed);
  }
  const { publisherId: _explicit, ...rest } = req;
  return signTrustStatement({ ...rest, publisherId: takedownPublisher(req, index), issuedAt, signerKey }, rootSeed);
}
function covers(have, want) {
  if (have === "*")
    return true;
  if (want === "*")
    return false;
  return want.every((v) => have.includes(v));
}
function sameBlock(s, req, index) {
  if (req.kind === "key.revoke") {
    return s.kind === "key.revoke" && s.publisherId === req.publisherId && s.keyFingerprint === req.keyFingerprint;
  }
  if (s.kind !== "extension.takedown" || s.extensionId !== req.extensionId)
    return false;
  let publisher;
  try {
    publisher = takedownPublisher(req, index);
  } catch {
    return false;
  }
  return s.publisherId === publisher && covers(s.versions, req.versions);
}
function alreadyCarried(index, req, role = "registry") {
  const roots = role === "nimbus" ? { nimbusRootKey: index.rootKey } : { registryRootKey: index.rootKey };
  return readStatementList(index.statements).statements.some((s) => verifyTrustStatement(s, roots) === role && s.signerKey === index.rootKey && sameBlock(s, req, index));
}
async function signFeedRequest(req, feedRootKey, rootSeed, issuedAt) {
  const signerKey = Buffer.from(publicKeyFromSeed(rootSeed)).toString("base64");
  if (signerKey !== feedRootKey) {
    throw invalid6(`the key given (fingerprint ${publisherKeyFingerprint(signerKey)}) is not the trust feed's root key (${publisherKeyFingerprint(feedRootKey)})`);
  }
  assertFeedRequestSignable(req, feedRootKey);
  return signTrustStatement({ ...req, issuedAt, signerKey }, rootSeed);
}
function assertFeedRequestSignable(req, feedRootKey) {
  if (req.kind === "extension.takedown") {
    if (req.publisherId === undefined) {
      throw invalid6(`a trust feed takedown of ${req.extensionId} must name its publisher (the feed binds no extensions)`);
    }
    return;
  }
  if (req.keyFingerprint === publisherKeyFingerprint(feedRootKey)) {
    throw invalid6("the trust feed cannot revoke its own root key");
  }
}
// ../../registry-format/src/scores-file.ts
var MAX_SCORES_BYTES = 4 * 1024 * 1024;
var errorText = (e) => e instanceof Error ? e.message : String(e);
function refuseScores(path, why) {
  return new Error(`refusing to sign: the scores input (${path}) ${why}`);
}
function isPlainObject3(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function readScores(path) {
  let bytes;
  try {
    bytes = readAtMost(path, MAX_SCORES_BYTES + 1);
  } catch (e) {
    throw refuseScores(path, `could not be read: ${errorText(e)}`);
  }
  if (bytes.byteLength > MAX_SCORES_BYTES) {
    throw refuseScores(path, `is larger than ${String(MAX_SCORES_BYTES)} bytes`);
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw refuseScores(path, "is not valid JSON");
  }
  if (!isPlainObject3(parsed))
    throw refuseScores(path, "is not a JSON object");
  return new Map(Object.entries(parsed));
}
var MAX_REASON_DETAIL_CHARS = 300;
var MALFORMED = "its scores.json entry is malformed (want exactly packageSha256 and one of quality or error); not signed without a score";
var BASELINE_UNBOUND = "its scores.json entry is not a baseline entry for this package (want exactly packageSha256 and baseline); ignored";
var BASELINE_INVALID = "its scores.json baseline is invalid; signed without a baseline";
function failedCode(error) {
  const c = isPlainObject3(error) ? error["code"] : undefined;
  return typeof c === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(c) ? c : "ERR_EVAL_FAILED";
}
var sortedKeys = (o) => Object.keys(o).sort(codeUnitCompare).join(",");
function baselineOf(raw) {
  try {
    return { baseline: parseEvalBaseline(raw["baseline"]) };
  } catch {
    return { baselineIgnored: BASELINE_INVALID };
  }
}
function judgeBaselineOnly(scores, v) {
  const raw = scores.get(`${v.id}@${v.version}`);
  if (raw === undefined)
    return { ok: true };
  if (!isPlainObject3(raw) || sortedKeys(raw) !== "baseline,packageSha256" || raw["packageSha256"] !== v.packageSha256) {
    return { ok: true, baselineIgnored: BASELINE_UNBOUND };
  }
  return { ok: true, ...baselineOf(raw) };
}
function judgeSuite(scores, v) {
  const raw = scores.get(`${v.id}@${v.version}`);
  if (raw === undefined) {
    return {
      ok: false,
      reason: "it has eval suites and scores.json has no score for it; not signed without a score"
    };
  }
  if (!isPlainObject3(raw))
    return { ok: false, reason: MALFORMED };
  const keys = sortedKeys(raw);
  const withBaseline = keys.startsWith("baseline,");
  const core = withBaseline ? keys.slice("baseline,".length) : keys;
  if (core !== "packageSha256,quality" && core !== "error,packageSha256") {
    return { ok: false, reason: MALFORMED };
  }
  if (raw["packageSha256"] !== v.packageSha256) {
    return {
      ok: false,
      reason: "its scores.json entry is for another package (packageSha256 differs); not signed"
    };
  }
  if (Object.hasOwn(raw, "error")) {
    return {
      ok: false,
      reason: `its eval failed (${failedCode(raw["error"])}); not signed without a score`
    };
  }
  let quality;
  try {
    quality = parseEvalQuality(raw["quality"]);
  } catch (e) {
    const detail = errorText(e).slice(0, MAX_REASON_DETAIL_CHARS);
    return { ok: false, reason: `its score is invalid: ${detail}; not signed` };
  }
  if (!withBaseline || v.starterPack)
    return { ok: true, quality };
  return { ok: true, quality, ...baselineOf(raw) };
}
function judgeScoreEntry(scores, v) {
  if (scores === undefined)
    return { ok: true };
  if (v.hasEvals)
    return judgeSuite(scores, v);
  if (v.starterPack)
    return { ok: true };
  return judgeBaselineOnly(scores, v);
}
// ../../registry-format/src/trust-feed-build.ts
var TRUST_FEED_FILE = "trust.json";
var FEED_CONFIG_FILE = "nimbus-trust.json";
var FEED_PUBLISHERS_DIR = "publishers/";
var FEED_REQUESTS_DIR = "requests/";
var FEED_STATEMENTS_DIR = "statements/";
var PLACEHOLDER_KEY2 = `${"A".repeat(43)}=`;
var PLACEHOLDER_SIGNATURE2 = `${"A".repeat(86)}==`;
var PUBLISHER_FILE_KEYS = ["publisherId", "keys", "github"];
function invalid7(detail) {
  return new RegistryError("ERR_TRUST_STATEMENT_INVALID", detail);
}
var isObject5 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function baseName(path, dir) {
  if (!path.startsWith(dir) || !path.endsWith(".json"))
    return;
  const name = path.slice(dir.length, -".json".length);
  return name === "" || name.includes("/") ? undefined : name;
}
function parseFeedConfig(raw) {
  if (!isObject5(raw) || Object.keys(raw).length !== 1 || raw["format"] !== 1) {
    throw new RegistryError("ERR_TRUST_FEED_INVALID", `${FEED_CONFIG_FILE} must be exactly { "format": 1 }`);
  }
  return { format: 1 };
}
function parsePublisherFile(path, raw) {
  if (!isObject5(raw))
    throw invalid7("a publisher file must be an object");
  for (const k of Object.keys(raw)) {
    if (!PUBLISHER_FILE_KEYS.includes(k)) {
      throw invalid7(`a publisher file has an unknown key: ${k}`);
    }
  }
  const s = parseTrustStatement({
    kind: "publisher.verified",
    ...raw,
    verifiedAt: "2026-01-01T00:00:00Z",
    issuedAt: "2026-01-01T00:00:00Z",
    signerKey: PLACEHOLDER_KEY2,
    signature: PLACEHOLDER_SIGNATURE2
  });
  if (baseName(path, FEED_PUBLISHERS_DIR) !== s.publisherId) {
    throw invalid7(`${path} must be named ${FEED_PUBLISHERS_DIR}${s.publisherId}.json`);
  }
  return { publisherId: s.publisherId, keys: [...s.keys].sort(codeUnitCompare), github: s.github };
}
function carriedEntries(prev) {
  if (!Array.isArray(prev.statements))
    return [];
  return prev.statements.filter((e) => !(isObject5(e) && e["kind"] === "publisher.verified"));
}
function previousVerified(prev) {
  const out = new Map;
  for (const s of readTrustFeedStatements(prev).statements) {
    if (s.kind !== "publisher.verified")
      continue;
    if (verifyTrustStatement(s, { nimbusRootKey: prev.rootKey }) !== "nimbus")
      continue;
    out.set(s.publisherId, s);
  }
  return out;
}
var sameEntry = (s, e) => s.github === e.github && s.keys.length === e.keys.length && [...s.keys].sort(codeUnitCompare).every((k, i) => k === e.keys[i]);
function requestCovers(a, b) {
  if (a.kind === "key.revoke" || b.kind === "key.revoke") {
    return a.kind === "key.revoke" && b.kind === "key.revoke" && a.publisherId === b.publisherId && a.keyFingerprint === b.keyFingerprint;
  }
  if (a.extensionId !== b.extensionId || a.publisherId !== b.publisherId)
    return false;
  if (a.versions === "*")
    return true;
  return b.versions !== "*" && b.versions.every((v) => a.versions.includes(v));
}
function planRequests(prev, carried, files, skipped) {
  const doc = { extensions: {}, statements: carried, rootKey: prev.rootKey };
  const blocks = [];
  for (const f of [...files].sort((a, b) => codeUnitCompare(a.path, b.path))) {
    const name = baseName(f.path, FEED_REQUESTS_DIR);
    if (name === undefined || !REQUEST_NAME_RE.test(name)) {
      skipped.push({
        path: f.path,
        reason: `a request file must be ${FEED_REQUESTS_DIR}<name>.json`
      });
      continue;
    }
    let request;
    try {
      request = parseRegistryRequest(f.raw);
      assertFeedRequestSignable(request, prev.rootKey);
    } catch (e) {
      if (!(e instanceof RegistryError))
        throw e;
      skipped.push({ path: f.path, reason: e.message });
      continue;
    }
    if (alreadyCarried(doc, request, "nimbus"))
      continue;
    if (blocks.some((b) => requestCovers(b.request, request)))
      continue;
    blocks.push({ path: f.path, request });
  }
  return blocks;
}
function planPublishers(prevVerified, files, skipped) {
  const next = new Map;
  const verified = [];
  for (const f of [...files].sort((a, b) => codeUnitCompare(a.path, b.path))) {
    let entry;
    try {
      entry = parsePublisherFile(f.path, f.raw);
    } catch (e) {
      if (!(e instanceof RegistryError))
        throw e;
      skipped.push({ path: f.path, reason: e.message });
      continue;
    }
    next.set(entry.publisherId, entry);
    const before = prevVerified.get(entry.publisherId);
    if (before === undefined)
      verified.push({ ...entry, change: "added" });
    else if (!sameEntry(before, entry))
      verified.push({ ...entry, change: "changed" });
  }
  const unverified = [...prevVerified.keys()].filter((id) => !next.has(id)).sort(codeUnitCompare);
  return { next, verified, unverified };
}
function planStatements(carried, verifiedKeys, files, skipped, reserved) {
  const pathById = new Map;
  const candidates = [];
  for (const f of [...files].sort((a, b) => codeUnitCompare(a.path, b.path))) {
    try {
      const s = parseTrustStatement(f.raw);
      pathById.set(trustStatementId(s), f.path);
      candidates.push(s);
    } catch (e) {
      if (!(e instanceof RegistryError))
        throw e;
      skipped.push({ path: f.path, reason: `not a valid statement: ${e.message}` });
    }
  }
  const admission = admitPublisherStatements({ extensions: {}, statements: carried }, candidates, {
    boundKeys: (publisherId) => new Set(verifiedKeys.get(publisherId)?.keys ?? []),
    maxStatements: MAX_STATEMENTS_PER_DOCUMENT - reserved,
    where: "the trust feed",
    unbound: (publisherId) => `publisher ${publisherId} is not verified in the trust feed: only a verified publisher's own statements ride the feed (block an unverified publisher's key with \`nimbus trust maintain revoke-key\`)`
  });
  for (const s of admission.skipped) {
    const path = pathById.get(s.id ?? "") ?? FEED_STATEMENTS_DIR;
    skipped.push({ path, reason: s.reason });
  }
  return admission.admitted;
}
function planTrustFeed(prev, source) {
  const skipped = [];
  const carried = carriedEntries(prev);
  const blocks = planRequests(prev, carried, source.requests, skipped);
  const pubs = planPublishers(previousVerified(prev), source.publishers, skipped);
  const reserved = blocks.length + pubs.next.size;
  const admitted = planStatements(carried, pubs.next, source.statements, skipped, reserved);
  const changed = blocks.length > 0 || pubs.verified.length > 0 || pubs.unverified.length > 0 || admitted.length > 0;
  return {
    status: changed ? "changed" : "unchanged",
    blocks,
    verified: pubs.verified,
    unverified: pubs.unverified,
    admitted,
    skipped
  };
}
async function verifiedStatements(prev, source, seed, at) {
  const before = previousVerified(prev);
  const { next } = planPublishers(before, source.publishers, []);
  const out = [];
  for (const id of [...next.keys()].sort(codeUnitCompare)) {
    const entry = next.get(id);
    const kept = before.get(id);
    if (kept !== undefined && sameEntry(kept, entry)) {
      out.push(kept);
      continue;
    }
    const unsigned = {
      kind: "publisher.verified",
      publisherId: entry.publisherId,
      keys: [...entry.keys],
      github: entry.github,
      verifiedAt: at,
      issuedAt: at,
      signerKey: prev.rootKey
    };
    out.push(await signTrustStatement(unsigned, seed));
  }
  return out;
}
async function buildTrustFeed(prev, source, seed, at) {
  const signer = Buffer.from(publicKeyFromSeed(seed)).toString("base64");
  if (signer !== prev.rootKey) {
    throw new RegistryError("ERR_TRUST_FEED_ROOT_KEY_CHANGED", `the key given (fingerprint ${publisherKeyFingerprint(signer)}) is not the trust feed's root key (${publisherKeyFingerprint(prev.rootKey)})`);
  }
  const plan = planTrustFeed(prev, source);
  if (plan.status === "unchanged")
    return { plan, feed: undefined };
  const blocks = [];
  for (const b of plan.blocks) {
    blocks.push(await signFeedRequest(b.request, prev.rootKey, seed, at));
  }
  const statements = [
    ...carriedEntries(prev),
    ...blocks,
    ...await verifiedStatements(prev, source, seed, at),
    ...plan.admitted
  ];
  if (statements.length > MAX_STATEMENTS_PER_DOCUMENT) {
    throw new RegistryError("ERR_TRUST_FEED_INVALID", `the next feed would carry ${String(statements.length)} statements; the cap is ${String(MAX_STATEMENTS_PER_DOCUMENT)}`);
  }
  const { signature: _previous, ...carried } = prev;
  const feed = await signTrustFeed({ ...carried, format: 1, sequence: prev.sequence + 1, generatedAt: at, statements }, seed);
  const reparsed = parseTrustFeed(new TextEncoder().encode(JSON.stringify(feed)));
  readTrustFeedStatements(reparsed);
  await verifyTrustFeedPinned(reparsed, prev.rootKey);
  return { plan, feed };
}
// ../../registry-format/src/validate-publish.ts
import { createHash as createHash6 } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join as join2 } from "node:path";

// ../../registry-format/src/validate-publish/documents.ts
var MAX_SMALL_JSON_BYTES = 4096;
var PUBLISH_REQUEST_KEYS = ["id", "version", "channel", "publisherFingerprint"];
var CONFIG_KEYS = ["format", "requirePublisherNamespace"];
var FINGERPRINT_RE2 = /^[0-9a-f]{32}$/;
function decodeJsonObject(bytes, what, fail) {
  let raw;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw fail(`${what} is not valid UTF-8 JSON`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw fail(`${what} must be a JSON object`);
  }
  return raw;
}
function requireExactKeys(o, keys, what, fail) {
  for (const k of Object.keys(o)) {
    if (!keys.includes(k))
      throw fail(`${what} has an unknown key: ${k}`);
  }
  for (const k of keys) {
    if (!Object.hasOwn(o, k))
      throw fail(`${what} is missing key: ${k}`);
  }
}
var configInvalid = (detail) => new RegistryError("ERR_REGISTRY_CONFIG_INVALID", detail);
function parseRegistryConfig(bytes) {
  const what = "nimbus-registry.json";
  if (bytes.byteLength > MAX_SMALL_JSON_BYTES)
    throw configInvalid(`${what} is too large`);
  const o = decodeJsonObject(bytes, what, configInvalid);
  requireExactKeys(o, CONFIG_KEYS, what, configInvalid);
  if (o["format"] !== 1)
    throw configInvalid(`${what} has an unsupported format`);
  const ns = o["requirePublisherNamespace"];
  if (typeof ns !== "boolean") {
    throw configInvalid(`${what}.requirePublisherNamespace must be a boolean`);
  }
  return { format: 1, requirePublisherNamespace: ns };
}
function effectiveRegistryConfig(pages, defaultBranch) {
  return {
    format: 1,
    requirePublisherNamespace: (pages?.requirePublisherNamespace ?? false) || (defaultBranch?.requirePublisherNamespace ?? false)
  };
}
var requestInvalid = (detail) => new RegistryError("ERR_REGISTRY_PUBLISH_REQUEST_INVALID", detail);
function parsePublishRequest(bytes) {
  const what = "publish-request.json";
  if (bytes.byteLength > MAX_SMALL_JSON_BYTES)
    throw requestInvalid(`${what} is too large`);
  const o = decodeJsonObject(bytes, what, requestInvalid);
  requireExactKeys(o, PUBLISH_REQUEST_KEYS, what, requestInvalid);
  const { id, version, channel, publisherFingerprint } = o;
  if (typeof id !== "string" || typeof version !== "string") {
    throw requestInvalid(`${what}.id and .version must be strings`);
  }
  if (channel !== "stable" && channel !== "beta") {
    throw requestInvalid(`${what}.channel must be "stable" or "beta"`);
  }
  if (typeof publisherFingerprint !== "string" || !FINGERPRINT_RE2.test(publisherFingerprint)) {
    throw requestInvalid(`${what}.publisherFingerprint must be 32 lowercase hex characters`);
  }
  return { id, version, channel, publisherFingerprint };
}
var manifestInvalid2 = (detail) => new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", detail);
function parseCandidateManifest(bytes) {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new RegistryError("ERR_REGISTRY_TOO_LARGE", `manifest exceeds ${String(MAX_MANIFEST_BYTES)} bytes`);
  }
  const raw = decodeJsonObject(bytes, "manifest", manifestInvalid2);
  let manifest;
  try {
    manifest = parseExtensionManifestForRegistry(new TextDecoder().decode(bytes)).manifest;
    assertSafeExtensionId(manifest.id);
  } catch (e) {
    if (e instanceof RegistryError)
      throw e;
    throw manifestInvalid2(e.message);
  }
  assertCanonicalExtensionId(typeof raw["id"] === "string" ? raw["id"] : "");
  assertPublishableExtensionId(manifest.id);
  if (raw["version"] !== manifest.version) {
    throw manifestInvalid2(`version ${JSON.stringify(raw["version"])} has surrounding whitespace`);
  }
  if (!isValidSemver(manifest.version)) {
    throw manifestInvalid2(`version ${JSON.stringify(manifest.version)} is not strict semver`);
  }
  if (manifest.version.includes("+")) {
    throw manifestInvalid2(`version ${manifest.version} carries build metadata, which a published version may not`);
  }
  return { manifest, raw };
}

// ../../registry-format/src/validate-publish/file-set.ts
var DIST_PREFIX = "dist/";
var fileSetInvalid = (detail) => new RegistryError("ERR_REGISTRY_PACKAGE_FILE_SET", detail);
function isCleanRelPath(rel) {
  return rel.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}
function assertFileSet(m, files) {
  const starterPack = isStarterPack(m);
  const entry = extensionEntryRelPath(m);
  if (!starterPack && (!entry.startsWith(DIST_PREFIX) || !isCleanRelPath(entry))) {
    throw fileSetInvalid(`extension entry ${entry} must be a file inside dist/`);
  }
  if (starterPack) {
    const code = files.find((f) => f.startsWith(DIST_PREFIX));
    if (code !== undefined) {
      throw fileSetInvalid(`package holds ${code}, but a starter pack holds no dist/ files`);
    }
    const evalFile = files.find((f) => f.startsWith(`${EVALS_DIR}/`));
    if (evalFile !== undefined) {
      throw fileSetInvalid(`package holds ${evalFile}, but a starter pack holds no evals/ files`);
    }
  }
  const seen = new Set;
  const folded = new Map;
  for (const f of files) {
    if (seen.has(f))
      throw fileSetInvalid(`package holds ${f} more than once`);
    seen.add(f);
    const twin = folded.get(f.toLowerCase());
    if (twin !== undefined) {
      throw fileSetInvalid(`package holds ${twin} and ${f}, which differ only by case`);
    }
    folded.set(f.toLowerCase(), f);
    if (!isCleanRelPath(f) || !isPackageFile(f)) {
      throw fileSetInvalid(`package holds ${f}, which is outside the package file set`);
    }
  }
  if (!seen.has(PACKAGE_MANIFEST_FILE) || !seen.has(entry)) {
    throw fileSetInvalid(`package must hold ${PACKAGE_MANIFEST_FILE} and the entry ${entry}`);
  }
}

// ../../registry-format/src/validate-publish/registry-state.ts
var import_semver6 = __toESM(require_semver2(), 1);
function indexedServiceIds(signed) {
  const out = new Map;
  for (const id of Object.keys(signed.extensions)) {
    try {
      out.set(deriveExtensionServiceId(id), id);
    } catch {}
  }
  return out;
}
function assertCurrentPublisherKey(publisher, signed) {
  const standing = publisherKeyStanding(signed, publisher.id, publisher.key);
  if (standing.ok)
    return;
  const fp = publisherKeyFingerprint(publisher.key);
  const current = standing.current.map(publisherKeyFingerprint).join(", ");
  if (standing.current.length === 0 && standing.reason !== "revoked") {
    throw keyConflict(`publisher ${publisher.id} has no current key in this registry (its key chain ends in a revoked key, or loops); no key can publish until the registry maintainer resolves it`);
  }
  switch (standing.reason) {
    case "revoked":
      throw new RegistryError("ERR_REGISTRY_PUBLISHER_KEY_REVOKED", `publisher ${publisher.id}'s key ${fp} is revoked in this registry (itself or a key it was rotated from)`);
    case "superseded":
      throw keyConflict(`publisher ${publisher.id}'s key ${fp} is superseded by ${current}; sign with the current key`);
    case "fork":
      throw keyConflict(`publisher ${publisher.id}'s key rotations fork or loop (current keys: ${current || "none"}); no key can publish until the registry maintainer resolves it`);
    case "unrelated": {
      const bound = Object.entries(signed.extensions).filter(([, e]) => e.publisher.id === publisher.id).map(([id]) => id).sort(codeUnitCompare).join(", ");
      throw keyConflict(`publisher ${publisher.id} is bound to key ${current || "(revoked)"} by indexed extension ${bound}; this manifest is signed by ${fp}, which no key.rotate in the index reaches — include the key.rotate statement with --statement`);
    }
  }
}
function assertKeyMoveOnStable(id, publisher, channel, signed) {
  const existing = Object.hasOwn(signed.extensions, id) ? signed.extensions[id] : undefined;
  if (existing === undefined || existing.publisher.key === publisher.key || channel === "stable") {
    return;
  }
  throw keyConflict(`${id} is bound to key ${publisherKeyFingerprint(existing.publisher.key)}; publish the first version under key ${publisherKeyFingerprint(publisher.key)} on the stable channel, or default installs of the newest stable version would break`);
}
var keyConflict = (detail) => new RegistryError("ERR_REGISTRY_PUBLISHER_KEY_CONFLICT", detail);
function assertRegistryState(m, publisher, serviceId, signed) {
  const existing = Object.hasOwn(signed.extensions, m.id) ? signed.extensions[m.id] : undefined;
  if (existing === undefined) {
    const indexed = indexedServiceIds(signed);
    const hit = findServiceIdPrefixCollision(serviceId, [...indexed.keys()]);
    if (hit !== undefined) {
      throw new RegistryError("ERR_REGISTRY_SERVICE_ID_COLLISION", `service id ${serviceId} of new id ${m.id} collides with ${hit} of indexed id ${String(indexed.get(hit))}`);
    }
  }
  if (existing !== undefined && existing.publisher.id !== publisher.id) {
    throw new RegistryError("ERR_REGISTRY_PUBLISHER_KEY_CONFLICT", `${m.id} is bound to publisher ${existing.publisher.id}`);
  }
  assertCurrentPublisherKey(publisher, signed);
  if (existing !== undefined) {
    const taken = Object.keys(existing.versions).find((v) => v === m.version || import_semver6.default.compare(v, m.version) === 0);
    if (taken !== undefined) {
      throw new RegistryError("ERR_REGISTRY_VERSION_EXISTS", `${m.id}@${m.version} is already in the index (as ${taken})`);
    }
  }
  return existing === undefined;
}

// ../../registry-format/src/validate-publish.ts
function assertCoordinates(c, m, req) {
  for (const [field, dir, fromReq] of [
    ["id", c.dirId, req.id],
    ["version", c.dirVersion, req.version]
  ]) {
    const fromManifest = m[field];
    if (dir !== fromManifest || fromReq !== fromManifest) {
      throw requestInvalid(`manifest ${field} ${JSON.stringify(fromManifest)} must equal the directory's ` + `(${JSON.stringify(dir)}) and publish-request.json's (${JSON.stringify(fromReq)})`);
    }
  }
}
async function assertSigned(m, raw) {
  if (m.publisher === undefined || m.signature === undefined) {
    throw new RegistryError("ERR_REGISTRY_SIGNATURE_INVALID", "a published manifest must carry publisher and signature");
  }
  try {
    await verifyManifestSignature(raw, new Uint8Array(Buffer.from(m.publisher.key, "base64")));
  } catch {
    throw new RegistryError("ERR_REGISTRY_SIGNATURE_INVALID", `manifest signature does not verify with publisher ${m.publisher.id}'s key`);
  }
  return m.publisher;
}
var sha256Hex = (b) => createHash6("sha256").update(b).digest("hex");
async function validatePublish(c, signed, config, work) {
  const req = parsePublishRequest(c.publishRequestBytes);
  const { manifest: m, raw } = parseCandidateManifest(c.manifestBytes);
  assertAuthorMetadata(raw);
  const repository = readManifestRepository(raw);
  assertCoordinates(c, m, req);
  const publisher = await assertSigned(m, raw);
  if (req.publisherFingerprint !== publisherKeyFingerprint(publisher.key)) {
    throw requestInvalid(`publish-request.json.publisherFingerprint does not match publisher ${publisher.id}'s key`);
  }
  if (config.requirePublisherNamespace) {
    const ns = `${publisher.id}/`;
    if (!m.id.startsWith(ns) || m.id.length === ns.length) {
      throw new RegistryError("ERR_REGISTRY_NAMESPACE_REQUIRED", `this registry requires ids of the form ${ns}<name>; got ${m.id}`);
    }
  }
  const serviceId = deriveExtensionServiceId(m.id);
  const newId = assertRegistryState(m, publisher, serviceId, signed);
  assertKeyMoveOnStable(m.id, publisher, req.channel, signed);
  if (c.packageBytes.byteLength > MAX_PACKAGE_BYTES) {
    throw new RegistryError("ERR_REGISTRY_TOO_LARGE", `package exceeds ${String(MAX_PACKAGE_BYTES)} bytes`);
  }
  const scratch = mkdtempSync(join2(work, "validate-"));
  try {
    const tgz = join2(scratch, "package.tgz");
    writeFileSync(tgz, c.packageBytes);
    let inspected;
    try {
      inspected = await inspectPackage(tgz, scratch);
    } catch (e) {
      if (e instanceof RegistryError)
        throw e;
      throw new RegistryError("ERR_REGISTRY_EXTRACT_FAILED", `package could not be read: ${e.message}`);
    }
    if (!Buffer.from(c.manifestBytes).equals(inspected.manifestBytes)) {
      throw new RegistryError("ERR_REGISTRY_MANIFEST_MISMATCH", `the package's ${PACKAGE_MANIFEST_FILE} differs from the committed manifest.json`);
    }
    assertFileSet(m, inspected.files);
    return {
      id: m.id,
      version: m.version,
      channel: req.channel,
      name: m.name ?? m.id,
      publisher: { id: publisher.id, key: publisher.key },
      entryHash: inspected.entryHash,
      manifestSha256: sha256Hex(c.manifestBytes),
      packageSha256: sha256Hex(c.packageBytes),
      packageSizeBytes: c.packageBytes.byteLength,
      newId,
      hasEvals: inspected.files.some((f) => isEvalSuiteFile(f)),
      starterPack: isStarterPack(m),
      permissions: m.permissions,
      ...repository !== undefined && { repository },
      ...repository === undefined && raw["repository"] !== undefined && { repositoryIgnored: true }
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
// src/git-tree.ts
import { execFileSync } from "node:child_process";

// src/git-path.ts
import { existsSync } from "node:fs";
var GIT_PATHS = {
  linux: ["/usr/bin/git", "/usr/local/bin/git"],
  darwin: ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"],
  win32: [
    String.raw`C:\Program Files\Git\cmd\git.exe`,
    String.raw`C:\Program Files\Git\bin\git.exe`
  ]
};
function findGit(platform, exists = existsSync) {
  return (GIT_PATHS[platform] ?? []).find((p) => exists(p));
}
function resolveGit(platform = process.platform, exists = existsSync) {
  const found = findGit(platform, exists);
  if (found !== undefined)
    return found;
  const tried = GIT_PATHS[platform] ?? [];
  throw new Error(tried.length === 0 ? `git: no fixed git location is known for platform ${platform}` : `git: not found at any fixed location (${tried.join(", ")}); it is never looked up on PATH`);
}
var cached;
function gitExecutable() {
  cached ??= resolveGit();
  return cached;
}

// src/git-tree.ts
var REGULAR_FILE_MODE = "100644";
var EXTENSIONS_PREFIX = "extensions/";
var MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
var REGISTRY_NOT_INITIALISED = "registry not initialised: push the init --github site to gh-pages first";
function git(args, opts) {
  return execFileSync(gitExecutable(), [...args], {
    cwd: opts.cwd,
    windowsHide: true,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"]
  });
}
function stderrOf(err) {
  if (err !== null && typeof err === "object" && "stderr" in err) {
    const s = err.stderr;
    if (typeof s === "string")
      return s;
    if (s instanceof Uint8Array)
      return Buffer.from(s).toString("utf8");
  }
  return err instanceof Error ? err.message : String(err);
}
function assertBranchName(name) {
  if (name === "" || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.includes("..") || !/^[A-Za-z0-9._/-]+$/.test(name)) {
    throw new Error(`refusing unsafe branch name: ${JSON.stringify(name)}`);
  }
}
function assertRev(rev) {
  if (rev === "" || rev.startsWith("-") || !/^[A-Za-z0-9._/^~@-]+$/.test(rev)) {
    throw new Error(`refusing unsafe revision: ${JSON.stringify(rev)}`);
  }
}
function assertSafeTreePath(path) {
  const segments = path.split("/");
  const bad = path === "" || path.includes("\\") || /^[A-Za-z]:/.test(path) || /[\x00-\x1f\x7f]/.test(path) || segments.some((s) => s === "" || s === "." || s === "..");
  if (bad)
    throw new Error(`refusing unsafe path in git tree: ${JSON.stringify(path)}`);
}
function refspecFor(branch) {
  return `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
}
function fetchRefs(refs, opts) {
  assertBranchList(refs, "fetchRefs");
  try {
    git(["fetch", "--no-tags", "--depth=1", "origin", ...refs.map(refspecFor)], opts);
  } catch (err) {
    const stderr = stderrOf(err);
    const missing = /couldn't find remote ref (\S+)/.exec(stderr)?.[1];
    if (missing === "refs/heads/gh-pages" || missing === "gh-pages") {
      throw new Error(REGISTRY_NOT_INITIALISED);
    }
    throw new Error(`git fetch ${refs.join(" ")} failed: ${stderr.trim()}`);
  }
}
function listTreeEntries(ref, prefix, opts) {
  assertRev(ref);
  const args = ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", ref];
  if (prefix !== "") {
    assertSafeTreePath(prefix.replace(/\/$/, ""));
    args.push("--", prefix);
  }
  const out = git(args, opts).toString("utf8");
  const entries = [];
  for (const record of out.split("\x00")) {
    if (record === "")
      continue;
    const tab = record.indexOf("\t");
    const [mode, , blob] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (tab < 0 || mode === undefined || blob === undefined) {
      throw new Error(`unparseable git ls-tree record: ${JSON.stringify(record)}`);
    }
    assertSafeTreePath(path);
    if (path.startsWith(EXTENSIONS_PREFIX) && mode !== REGULAR_FILE_MODE) {
      throw new Error(`refusing ${path}: git mode ${mode} is not a regular file (${REGULAR_FILE_MODE}); symlinks, submodules and executables are not accepted under extensions/`);
    }
    entries.push({ mode, path, blob });
  }
  return entries;
}
function readBlob(ref, path, opts) {
  assertRev(ref);
  assertSafeTreePath(path);
  return new Uint8Array(git(["cat-file", "blob", `${ref}:${path}`], opts));
}
function tryMergeBase(a, b, opts) {
  try {
    return git(["merge-base", a, b], opts).toString("utf8").trim();
  } catch (err) {
    const status = err !== null && typeof err === "object" && "status" in err ? err.status : null;
    if (status === 1)
      return null;
    throw new Error(`git merge-base ${a} ${b} failed: ${stderrOf(err).trim()}`);
  }
}
function assertBranchList(refs, what) {
  if (refs.length === 0)
    throw new Error(`${what}: refusing an empty list of branches`);
  for (const r of refs)
    assertBranchName(r);
}
function findMergeBase(a, b, opts) {
  assertRev(a);
  assertRev(b);
  assertBranchList(opts.deepen, "findMergeBase deepen");
  const step = opts.step ?? 50;
  const maxRounds = opts.maxRounds ?? 10;
  for (let round = 0;; round++) {
    const base = tryMergeBase(a, b, opts);
    if (base !== null)
      return base;
    const shallow = git(["rev-parse", "--is-shallow-repository"], opts).toString("utf8").trim() === "true";
    if (!shallow)
      throw new Error(`${a} and ${b} have no common history`);
    if (round >= maxRounds) {
      throw new Error(`no merge base of ${a} and ${b} within ${maxRounds} rounds of ${step} commits`);
    }
    git(["fetch", "--no-tags", `--deepen=${step}`, "origin", ...opts.deepen.map(refspecFor)], opts);
  }
}
var ABSENT_MODE = "000000";
function diffTree(from, to, opts) {
  assertRev(from);
  assertRev(to);
  const out = git(["diff-tree", "-r", "-z", "--no-renames", from, to], opts).toString("utf8");
  const fields = out.split("\x00");
  const changes = [];
  for (let i = 0;i + 1 < fields.length; i += 2) {
    const meta = fields[i] ?? "";
    const path = fields[i + 1] ?? "";
    const [oldMode, mode, , , status] = meta.replace(/^:/, "").split(" ");
    if (!meta.startsWith(":") || oldMode === undefined || mode === undefined || status === undefined) {
      throw new Error(`unparseable git diff-tree record: ${JSON.stringify(meta)}`);
    }
    assertSafeTreePath(path);
    if (path.startsWith(EXTENSIONS_PREFIX)) {
      for (const m of [oldMode, mode]) {
        if (m !== REGULAR_FILE_MODE && m !== ABSENT_MODE) {
          throw new Error(`refusing ${path}: git mode ${m} is not a regular file (${REGULAR_FILE_MODE}); symlinks, submodules and executables are not accepted under extensions/`);
        }
      }
    }
    changes.push({ status, path, mode });
  }
  return changes;
}
function commitOf(rev, opts) {
  assertRev(rev);
  return git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], opts).toString("utf8").trim();
}
function commitTime(rev, opts) {
  assertRev(rev);
  const raw = git(["log", "-1", "--format=%cI", rev, "--"], opts).toString("utf8").trim();
  const ms = Date.parse(raw);
  if (Number.isNaN(ms))
    throw new Error(`git gave no commit time for ${rev}: ${JSON.stringify(raw)}`);
  return new Date(ms).toISOString();
}
function remoteDefaultBranch(opts) {
  const out = git(["ls-remote", "--symref", "origin", "HEAD"], opts).toString("utf8");
  const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out);
  if (m?.[1] === undefined)
    throw new Error("cannot tell origin's default branch from git ls-remote");
  assertBranchName(m[1]);
  return m[1];
}

// src/provenance.ts
import { execFile } from "node:child_process";
import { existsSync as existsSync2, writeFileSync as writeFileSync2 } from "node:fs";
var TIMEOUT_MS = 60000;
var RETRY_DELAY_MS = 5000;
function ghRunOf(err, stdout, stderr) {
  const out = { stdout: String(stdout), stderr: String(stderr) };
  if (err === null)
    return { code: 0, ...out };
  const exitCode = typeof err.code === "number" ? err.code : null;
  return {
    code: exitCode,
    ...out,
    error: {
      ...typeof err.code === "string" && { code: err.code },
      ...err.killed === true && { killed: true }
    }
  };
}
var GH_PATHS = {
  linux: ["/usr/bin/gh", "/usr/local/bin/gh", "/home/linuxbrew/.linuxbrew/bin/gh"],
  darwin: ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"],
  win32: [String.raw`C:\Program Files\GitHub CLI\gh.exe`]
};
function resolveGh(platform, exists = existsSync2) {
  return (GH_PATHS[platform] ?? []).find((p) => exists(p));
}
function runGhAt(gh, exec = execFile) {
  return (args, env, timeoutMs) => new Promise((resolve) => {
    if (gh === undefined) {
      resolve({ code: null, stdout: "", stderr: "", error: { code: "ENOENT" } });
      return;
    }
    exec(gh, [...args], { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => resolve(ghRunOf(err, stdout, stderr)));
  });
}
var runGh = (args, env, timeoutMs) => runGhAt(resolveGh(process.platform))(args, env, timeoutMs);
var CONTROL_CHARS = /[\x00-\x1f\x7f]/g;
function firstLine(s) {
  const line = s.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return line.replace(CONTROL_CHARS, " ").trim().slice(0, 200);
}
function classify(r) {
  if (r.error?.code === "ENOENT") {
    return { definitive: true, reason: "the gh CLI is not installed on this runner" };
  }
  if (r.error?.killed === true) {
    return { definitive: false, reason: "gh attestation verify timed out" };
  }
  const line = firstLine(r.stderr);
  if (/no attestations found/i.test(r.stderr)) {
    return { definitive: true, reason: "no attestation found for the package" };
  }
  return { definitive: false, reason: line === "" ? `gh exited ${String(r.code)}` : `gh: ${line}` };
}
async function attempt(pkgPath, repository, verifiedAt, deps) {
  const env = { ...process.env, GH_TOKEN: deps.token };
  const r = await deps.run(["attestation", "verify", pkgPath, "--repo", repository, "--format", "json"], env, TIMEOUT_MS);
  if (r.code !== 0 || r.error !== undefined) {
    const c = classify(r);
    return { ok: false, reason: c.reason, retry: !c.definitive };
  }
  let output;
  try {
    output = JSON.parse(r.stdout);
  } catch {
    return { ok: false, reason: "gh printed output that is not JSON" };
  }
  return provenanceFromGhVerify(output, repository, verifiedAt);
}
async function verifyProvenance(pkgPath, repository, verifiedAt, deps) {
  if (deps.token === "")
    return { ok: false, reason: "no GitHub token to fetch attestations with" };
  const first = await attempt(pkgPath, repository, verifiedAt, deps);
  if (first.ok || first.retry !== true)
    return strip(first);
  await deps.sleep(RETRY_DELAY_MS);
  return strip(await attempt(pkgPath, repository, verifiedAt, deps));
}
async function verifyNeverThrowing(verify, at) {
  try {
    writeFileSync2(at.pkgPath, at.packageBytes, { flag: "wx" });
    return await verify(at.pkgPath, at.repository, at.verifiedAt);
  } catch (e) {
    return {
      ok: false,
      reason: `verification failed: ${e instanceof Error ? e.message : String(e)}`
    };
  }
}
function ghProvenance(token) {
  return (pkgPath, repository, verifiedAt) => verifyProvenance(pkgPath, repository, verifiedAt, {
    run: runGh,
    token,
    sleep: (ms) => new Promise((resolve) => {
      setTimeout(resolve, ms);
    })
  });
}
function strip(r) {
  return r.ok ? keepOk(r) : { ok: false, reason: r.reason };
}
function keepOk(r) {
  return {
    ok: true,
    provenance: r.provenance,
    ...r.bundle !== undefined && { bundle: r.bundle }
  };
}

// src/registry-state.ts
var PAGES_BRANCH = "gh-pages";
var PAGES_REF = `origin/${PAGES_BRANCH}`;
var INDEX_FILE = "index.json";
var CONFIG_FILE = "nimbus-registry.json";
var STATEMENTS_DIR = "statements/";
var REQUESTS_DIR = "trust-requests/";
var CANDIDATE_FILES = ["manifest.json", "package.tgz", "publish-request.json"];
function hasFile(git, ref, path, cwd) {
  return git.listTreeEntries(ref, path, { cwd }).some((e) => e.path === path);
}
async function readVerifiedIndex(git, cwd) {
  if (!hasFile(git, PAGES_REF, INDEX_FILE, cwd))
    throw new Error(git.REGISTRY_NOT_INITIALISED);
  const index = parseRegistryIndex(git.readBlob(PAGES_REF, INDEX_FILE, { cwd }));
  await verifyRegistryIndexSelf(index);
  return index;
}
function readConfigAt(git, ref, cwd) {
  if (!hasFile(git, ref, CONFIG_FILE, cwd))
    return;
  const bytes = git.readBlob(ref, CONFIG_FILE, { cwd });
  return { config: parseRegistryConfig(bytes), bytes };
}
function loosens(prev, next) {
  return prev.requirePublisherNamespace && !next.requirePublisherNamespace;
}
function splitExtensionDir(dir) {
  const m = /^extensions\/(.+)\/([^/]+)$/.exec(dir);
  if (m?.[1] === undefined || m[2] === undefined)
    return;
  return { id: m[1], version: m[2] };
}
function readCandidate(git, ref, dir, cwd) {
  const base = `extensions/${dir.id}/${dir.version}`;
  const read = (file) => git.readBlob(ref, `${base}/${file}`, { cwd });
  return {
    dirId: dir.id,
    dirVersion: dir.version,
    manifestBytes: read("manifest.json"),
    packageBytes: read("package.tgz"),
    publishRequestBytes: read("publish-request.json")
  };
}
var MAX_STATEMENT_FILE_BYTES = 16 * 1024;
var STATEMENT_FILE_RE = /^statements\/([0-9a-f]{64})\.json$/;
function readStatementFile(git, ref, e, cwd) {
  const m = STATEMENT_FILE_RE.exec(e.path);
  if (m === null)
    return { reason: "must be statements/<64 lowercase hex statement id>.json" };
  if (e.mode !== git.REGULAR_FILE_MODE)
    return { reason: `git mode ${e.mode} is not a regular file` };
  const bytes = git.readBlob(ref, e.path, { cwd });
  if (bytes.byteLength > MAX_STATEMENT_FILE_BYTES) {
    return { reason: `exceeds ${String(MAX_STATEMENT_FILE_BYTES)} bytes` };
  }
  let value;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { reason: "is not valid UTF-8 JSON" };
  }
  let id;
  try {
    id = trustStatementId(parseTrustStatement(value));
  } catch (e) {
    return { reason: `is not a valid trust statement: ${e.message}` };
  }
  if (id !== m[1])
    return { reason: "is not named by its statement id" };
  return { value };
}
function readStatementFiles(git, ref, cwd, only) {
  const out = { values: [], skipped: [] };
  for (const e of git.listTreeEntries(ref, STATEMENTS_DIR, { cwd })) {
    if (e.path === `${STATEMENTS_DIR}.gitkeep` || only !== undefined && !only.has(e.path)) {
      continue;
    }
    const r = readStatementFile(git, ref, e, cwd);
    if ("reason" in r) {
      out.skipped.push({ path: e.path, reason: r.reason });
    } else {
      out.values.push(r.value);
    }
  }
  return out;
}
function statementPath(id) {
  return id === undefined ? STATEMENTS_DIR : `${STATEMENTS_DIR}${id}.json`;
}
function readRequestFiles(git, ref, cwd, only) {
  const requests = [];
  const skipped = [];
  for (const e of git.listTreeEntries(ref, REQUESTS_DIR, { cwd })) {
    if (e.path === `${REQUESTS_DIR}.gitkeep` || only !== undefined && !only.has(e.path))
      continue;
    const name = /^trust-requests\/(.+)\.json$/.exec(e.path)?.[1];
    if (name === undefined || !REQUEST_NAME_RE.test(name)) {
      skipped.push({
        path: e.path,
        reason: "must be trust-requests/<name>.json (lowercase letters, digits, . _ -)"
      });
      continue;
    }
    if (e.mode !== git.REGULAR_FILE_MODE) {
      skipped.push({ path: e.path, reason: `git mode ${e.mode} is not a regular file` });
      continue;
    }
    const bytes = git.readBlob(ref, e.path, { cwd });
    try {
      if (bytes.byteLength > MAX_STATEMENT_FILE_BYTES)
        throw new Error("too large");
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      requests.push({ path: e.path, name, request: parseRegistryRequest(value) });
    } catch (err) {
      skipped.push({ path: e.path, reason: `is not a valid request: ${err.message}` });
    }
  }
  return { requests, skipped };
}

// src/report.ts
var GHA_IO = {
  annotate: emitAnnotation,
  summary: writeJobSummary,
  log: (line) => {
    process.stdout.write(`${line}
`);
  }
};
var CONTROL_CHARS2 = /[\x00-\x1f\x7f]/g;
function code(s) {
  const flat = s.replace(CONTROL_CHARS2, " ");
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = longest > 0 ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

// src/score.ts
import { mkdtempSync as mkdtempSync5, rmSync as rmSync4 } from "node:fs";
import { tmpdir as osTmpdir2 } from "node:os";
import { join as join7 } from "node:path";

// src/candidates.ts
import { createHash as createHash7 } from "node:crypto";
function extensionDirs(git, ref, cwd) {
  const dirs = new Map;
  const paths = new Set;
  for (const e of git.listTreeEntries(ref, "extensions/", { cwd })) {
    paths.add(e.path);
    const slash = e.path.lastIndexOf("/");
    const dir = e.path.slice(0, slash);
    if (dir === "extensions")
      continue;
    const names = dirs.get(dir) ?? new Set;
    names.add(e.path.slice(slash + 1));
    dirs.set(dir, names);
  }
  return { dirs, paths };
}
var sha256Hex2 = (b) => createHash7("sha256").update(b).digest("hex");
function assertSignedIntact(git, index, ref, paths, cwd, verb) {
  const problems = [];
  const signedDirs = new Set;
  for (const [id, ext] of Object.entries(index.extensions)) {
    for (const [version, v] of Object.entries(ext.versions)) {
      signedDirs.add(`extensions/${id}/${version}`);
      for (const [path, want] of [
        [v.manifest, v.manifestSha256],
        [v.package, v.packageSha256]
      ]) {
        if (!paths.has(path)) {
          problems.push(`${path} is signed but was deleted`);
        } else if (sha256Hex2(git.readBlob(ref, path, { cwd })) !== want) {
          problems.push(`${path} differs from the signed version`);
        }
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`refusing to ${verb}: already-signed versions changed on the default branch (a signed version is immutable): ${problems.join("; ")}`);
  }
  return signedDirs;
}
function sameFileSet(names) {
  return names.size === CANDIDATE_FILES.length && CANDIDATE_FILES.every((f) => names.has(f));
}
function admitStatements(git, index, ref, cwd, skipped) {
  const files = readStatementFiles(git, ref, cwd);
  for (const f of files.skipped)
    skipped.push({ dir: f.path, reason: f.reason });
  const admission = admitPublisherStatements(index, files.values);
  for (const s of admission.skipped)
    skipped.push({ dir: statementPath(s.id), reason: s.reason });
  return admission;
}
async function* validateUnsigned(input) {
  const { git, ref, cwd } = input;
  const unsigned = [...input.dirs.keys()].filter((d) => !input.signedDirs.has(d));
  for (const dir of unsigned.sort(codeUnitCompare)) {
    const coords = splitExtensionDir(dir);
    const names = input.dirs.get(dir) ?? new Set;
    if (coords === undefined || !sameFileSet(names)) {
      yield {
        kind: "skipped",
        dir,
        reason: `must hold exactly ${CANDIDATE_FILES.join(", ")}; holds ${[...names].sort(codeUnitCompare).join(", ")}`
      };
      continue;
    }
    const candidate = readCandidate(git, ref, coords, cwd);
    let verdict;
    try {
      verdict = await input.validate(candidate, input.bindings(), input.config, input.work);
    } catch (e) {
      if (!(e instanceof RegistryError))
        throw e;
      yield { kind: "skipped", dir, reason: e.message };
      continue;
    }
    yield { kind: "valid", dir, candidate, verdict };
  }
}
function addVersion(extensions, v, publishedAt, extras = {}) {
  const { provenance, quality, baseline } = extras;
  const base = `extensions/${v.id}/${v.version}`;
  const existing = extensions[v.id];
  extensions[v.id] = {
    publisher: publisherAfterPublish(existing, v.publisher),
    versions: {
      ...existing?.versions,
      [v.version]: {
        channel: v.channel,
        name: v.name,
        manifest: `${base}/manifest.json`,
        manifestSha256: v.manifestSha256,
        package: `${base}/package.tgz`,
        packageSha256: v.packageSha256,
        packageSizeBytes: v.packageSizeBytes,
        entryHash: v.entryHash,
        publishedAt,
        ...provenance !== undefined && { provenance },
        ...quality !== undefined && { quality },
        ...baseline !== undefined && { baseline }
      }
    }
  };
}

// src/score/judge-candidate.ts
import { randomUUID } from "node:crypto";
import { existsSync as existsSync3, mkdtempSync as mkdtempSync3, statSync, writeFileSync as writeFileSync3 } from "node:fs";
import { isAbsolute, join as join4 } from "node:path";

// src/score-role.ts
import { spawn } from "node:child_process";
import { mkdtempSync as mkdtempSync2, rmSync as rmSync2 } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join as join3 } from "node:path";
var ROLE_TIMEOUT_MS = 12 * 60000;
var SCORE_RUN_BUDGET_MS = 14 * 60000;
var SCORE_MIN_RUN_MS = 60000;
var ROLE_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
var ROLE_STDERR_TAIL_BYTES = 64 * 1024;
var MAX_MESSAGE_CHARS = 1000;
var removeDir = (path) => rmSync2(path, { recursive: true, force: true });
function removeQuietly(rm, path) {
  try {
    rm(path);
  } catch {}
}
var ROLE_DRAIN_GRACE_MS = 2000;
var ROLE_KILL_BOUND_MS = 5000;
var nodeSpawn = (file, args, opts) => spawn(file, args, opts);
var killProcess = (pid, signal) => {
  process.kill(pid, signal);
};
var IS_WINDOWS = process.platform === "win32";
function errCode(e) {
  if (!(e instanceof Error))
    return String(e);
  const c = e.code;
  return typeof c === "string" ? c : e.message;
}
function killGroup(child, kill) {
  const pid = child.pid;
  if (!IS_WINDOWS && pid !== undefined) {
    try {
      kill(-pid, "SIGKILL");
      return;
    } catch (e) {
      if (errCode(e) === "ESRCH")
        return;
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {}
}
function sweepGroup(child, kill) {
  if (IS_WINDOWS || child.pid === undefined)
    return;
  try {
    kill(-child.pid, "SIGKILL");
  } catch {}
}
var asBuffer = (chunk) => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
function collectCapped(stream, max, onOverflow) {
  const chunks = [];
  let size = 0;
  let over = false;
  stream?.on("data", (chunk) => {
    if (over)
      return;
    const b = asBuffer(chunk);
    if (size + b.length > max) {
      over = true;
      onOverflow();
      return;
    }
    chunks.push(b);
    size += b.length;
  });
  stream?.on("error", () => {});
  return () => Buffer.concat(chunks).toString("utf8");
}
function collectTail(stream, max) {
  const chunks = [];
  let size = 0;
  stream?.on("data", (chunk) => {
    const b = asBuffer(chunk);
    chunks.push(b);
    size += b.length;
    while (chunks.length > 1 && size - (chunks[0]?.length ?? 0) >= max) {
      size -= chunks.shift()?.length ?? 0;
    }
  });
  stream?.on("error", () => {});
  return () => Buffer.concat(chunks);
}
var tailText = (b, max) => b.subarray(Math.max(0, b.length - max)).toString("utf8");
var notStarted = (why) => ({
  code: null,
  stdout: "",
  stderrTail: tailText(Buffer.from(why), ROLE_STDERR_TAIL_BYTES),
  timedOut: false,
  overflow: false
});
function watchRole(child, timeoutMs, kill, done) {
  const run = { code: null, timedOut: false, overflow: false, why: "" };
  let settled = false;
  let exited = false;
  let grace;
  const killFor = (why) => {
    run[why] = true;
    if (exited)
      return;
    killGroup(child, kill);
    grace ??= setTimeout(settle, ROLE_KILL_BOUND_MS);
  };
  const stdout = collectCapped(child.stdout, ROLE_STDOUT_MAX_BYTES, () => killFor("overflow"));
  const stderr = collectTail(child.stderr, ROLE_STDERR_TAIL_BYTES);
  const deadline = setTimeout(() => killFor("timedOut"), timeoutMs);
  const settle = () => {
    if (settled)
      return;
    settled = true;
    clearTimeout(deadline);
    clearTimeout(grace);
    child.stdout?.destroy();
    child.stderr?.destroy();
    done({
      code: run.code,
      stdout: stdout(),
      stderrTail: tailText(Buffer.concat([stderr(), Buffer.from(run.why)]), ROLE_STDERR_TAIL_BYTES),
      timedOut: run.timedOut,
      overflow: run.overflow
    });
  };
  child.on("exit", (code) => {
    clearTimeout(deadline);
    run.code = code;
    sweepGroup(child, kill);
    exited = true;
    grace ??= setTimeout(settle, ROLE_DRAIN_GRACE_MS);
  });
  child.on("close", settle);
  child.on("error", (e) => {
    if (child.pid !== undefined)
      return;
    run.why = `could not run the gateway: ${errCode(e)}
`;
    settle();
  });
}
function roleArgs(packageDir, extra = []) {
  return ["__nimbus-eval", "--package", packageDir, ...extra, "--json"];
}
function makeRoleRunner(extra, defaultTimeoutMs, spawnRole = nodeSpawn, tmp = osTmpdir, rm = removeDir, kill = killProcess) {
  return (gateway, packageDir, timeoutMs = defaultTimeoutMs) => new Promise((resolve) => {
    const home = mkdtempSync2(join3(tmp(), "nimbus-eval-home-"));
    const finish = (r) => {
      removeQuietly(rm, home);
      resolve(r);
    };
    const env = { PATH: process.env["PATH"] ?? "", HOME: home };
    let child;
    try {
      child = spawnRole(gateway, roleArgs(packageDir, extra), {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: !IS_WINDOWS,
        shell: false
      });
    } catch (e) {
      finish(notStarted(`could not start the gateway: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    watchRole(child, timeoutMs, kill, finish);
  });
}
function roleRunner(spawnRole = nodeSpawn, tmp = osTmpdir, rm = removeDir, kill = killProcess) {
  return makeRoleRunner([], ROLE_TIMEOUT_MS, spawnRole, tmp, rm, kill);
}
var CONTROL_CHARS3 = /[\x00-\x1f\x7f]/g;
var clip = (s) => s.replace(CONTROL_CHARS3, " ").trim().slice(0, MAX_MESSAGE_CHARS);
var roleCode = (c) => /^[A-Z][A-Z0-9_]{0,63}$/.test(c) ? c : "ERR_EVAL_FAILED";
function lastLine(s) {
  return s.split(/\r?\n/).findLast((l) => l.trim() !== "") ?? "";
}
var fail = (code, message) => ({
  error: { code, message: clip(message) }
});
function duration(ms) {
  return ms % 60000 === 0 ? `${String(ms / 60000)} minutes` : `${String(Math.ceil(ms / 1000))} seconds`;
}

// src/score/judge-candidate.ts
function timeoutBudgetNote(timeoutMs) {
  return timeoutMs < ROLE_TIMEOUT_MS ? ` (the score job's remaining time budget; the cap is ${duration(ROLE_TIMEOUT_MS)})` : "";
}
function judgeRoleRun(r, want, timeoutMs = ROLE_TIMEOUT_MS) {
  if (r.timedOut) {
    return fail("ERR_EVAL_TIMEOUT", `the eval did not finish within ${duration(timeoutMs)}${timeoutBudgetNote(timeoutMs)}`);
  }
  if (r.overflow) {
    return fail("ERR_EVAL_OUTPUT_TOO_LARGE", `the eval role printed more than ${String(ROLE_STDOUT_MAX_BYTES)} bytes`);
  }
  if (r.code !== 0) {
    const last = lastLine(r.stderrTail);
    const exited = r.code === null ? "without an exit code" : String(r.code);
    const tail = last === "" ? "" : `: ${last}`;
    return fail("ERR_EVAL_ROLE_FAILED", `the eval role exited ${exited}${tail}`);
  }
  const lines = r.stdout.split(`
`).filter((l) => l.trim() !== "");
  const doc = lines.length === 1 ? parseEvalRoleDocument(lines[0] ?? "") : null;
  if (doc === null) {
    return fail("ERR_EVAL_BAD_OUTPUT", "the eval role's output is not exactly one valid eval document");
  }
  if (!doc.ok)
    return fail(roleCode(doc.error.code), doc.error.message);
  if (doc.extensionId !== want.id || doc.version !== want.version) {
    return fail("ERR_EVAL_IDENTITY_MISMATCH", `the eval role scored ${doc.extensionId}@${doc.version}, not ${want.id}@${want.version}`);
  }
  const { results: _results, ...quality } = doc.report;
  try {
    return { quality: parseEvalQuality(quality) };
  } catch (e) {
    return fail("ERR_EVAL_BAD_OUTPUT", e instanceof Error ? e.message : String(e));
  }
}
async function scoreCandidate(c, at, runRole, log = () => {}, rm = removeDir) {
  const { id, version, packageSha256 } = c.verdict;
  const dir = mkdtempSync3(join4(at.work, "score-"));
  try {
    const tgz = join4(dir, "package.tgz");
    writeFileSync3(tgz, c.packageBytes, { flag: "wx" });
    await inspectPackage(tgz, dir);
    const r = await runRole(at.gateway, join4(dir, "x"), at.timeoutMs);
    logStderr(log, `${id}@${version}`, r.stderrTail);
    return { packageSha256, ...judgeRoleRun(r, { id, version }, at.timeoutMs) };
  } catch (e) {
    return {
      packageSha256,
      ...fail("ERR_EVAL_ROLE_FAILED", `the eval could not be run: ${e instanceof Error ? e.message : String(e)}`)
    };
  } finally {
    removeQuietly(rm, dir);
  }
}
function logStderr(log, ref, stderrTail) {
  if (stderrTail.trim() === "")
    return;
  const fence = randomUUID().replaceAll("-", "");
  log(`stderr of the eval role for ${ref} (last ${String(ROLE_STDERR_TAIL_BYTES)} bytes):`);
  log(`::stop-commands::${fence}`);
  log(stderrTail);
  log(`::${fence}::`);
}
function assertGateway(gateway) {
  let ok = false;
  try {
    ok = isAbsolute(gateway) && existsSync3(gateway) && statSync(gateway).isFile();
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new Error(`input "nimbus-gateway" must be an absolute path to an existing file; got ${JSON.stringify(gateway)}`);
  }
}

// src/score-baseline.ts
import { mkdtempSync as mkdtempSync4, writeFileSync as writeFileSync4 } from "node:fs";
import { join as join5 } from "node:path";
var BASELINE_ROLE_TIMEOUT_MS = 3 * 60000;
var BASELINE_MIN_RUN_MS = 120000;
function baselineRoleRunner(spawnRole, tmp, rm, kill) {
  return makeRoleRunner(["--baseline"], BASELINE_ROLE_TIMEOUT_MS, spawnRole, tmp, rm, kill);
}
function judgeBaselineRun(r, want, timeoutMs = BASELINE_ROLE_TIMEOUT_MS) {
  if (r.timedOut) {
    return fail("ERR_EVAL_TIMEOUT", `the baseline check did not finish within ${duration(timeoutMs)}`);
  }
  if (r.overflow) {
    return fail("ERR_EVAL_OUTPUT_TOO_LARGE", `the baseline role printed more than ${String(ROLE_STDOUT_MAX_BYTES)} bytes`);
  }
  if (r.code !== 0) {
    const last = lastLine(r.stderrTail);
    const exit = r.code === null ? "without an exit code" : String(r.code);
    const tail = last === "" ? "" : `: ${last}`;
    return fail("ERR_EVAL_ROLE_FAILED", `the baseline role exited ${exit}${tail}`);
  }
  const lines = r.stdout.split(`
`).filter((l) => l.trim() !== "");
  const doc = lines.length === 1 ? parseEvalBaselineDocument(lines[0] ?? "") : null;
  if (doc === null) {
    return fail("ERR_EVAL_BAD_OUTPUT", "the baseline role's output is not exactly one valid baseline document");
  }
  if (!doc.ok)
    return fail(roleCode(doc.error.code), doc.error.message);
  if (doc.extensionId !== want.id || doc.version !== want.version) {
    return fail("ERR_EVAL_IDENTITY_MISMATCH", `the baseline role checked ${doc.extensionId}@${doc.version}, not ${want.id}@${want.version}`);
  }
  return { baseline: doc.baseline };
}
async function baselineCandidate(c, at, runBaseline, log = () => {}, rm = removeDir) {
  const { id, version } = c.verdict;
  const dir = mkdtempSync4(join5(at.work, "baseline-"));
  try {
    const tgz = join5(dir, "package.tgz");
    writeFileSync4(tgz, c.packageBytes, { flag: "wx" });
    await inspectPackage(tgz, dir);
    const r = await runBaseline(at.gateway, join5(dir, "x"), at.timeoutMs);
    log(r.stderrTail);
    return judgeBaselineRun(r, { id, version }, at.timeoutMs);
  } catch (e) {
    return fail("ERR_EVAL_ROLE_FAILED", `the baseline check could not be run: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    removeQuietly(rm, dir);
  }
}
function baselineFact(b) {
  if (b.passed)
    return `starts and lists ${String(b.tools)} valid ${b.tools === 1 ? "tool" : "tools"}`;
  return `failed with ${code(b.failure)}`;
}

// src/score/score-version.ts
var NO_BASELINE_TAIL = {
  score: "it is signed without a baseline",
  check: "nothing is signed in this mode",
  "score-package": "scores.json holds no baseline for it"
};
var FAILED_BASELINE_TAIL = {
  score: "the version is still signed",
  check: "nothing is signed in this mode",
  "score-package": "the result is recorded in scores.json"
};
var MAINTAIN_ADD_REMEDY = "`maintain add` refuses a package with eval suites until its entry in scores.json holds a score.";
var RETRY_NOTE = "it is scored again on the next sign run (a push to the default branch or a workflow_dispatch)";
var FAILED_REMEDY = "A version whose eval failed is not signed, so it is scored again on every sign run (a push to the default branch or a workflow_dispatch) until it scores or its directory is removed from the default branch; meanwhile each attempt spends time budget that later versions need.";
var budgetSpent = (packageSha256, mode) => ({
  packageSha256,
  ...fail("ERR_EVAL_BUDGET", mode === "score" ? `not scored this run: earlier evals spent the score job's time budget; ${RETRY_NOTE}` : "not scored: the run's time budget was spent")
});
var budgetLeft = (at, now) => at.deadline === undefined ? Number.POSITIVE_INFINITY : at.deadline - now();
async function baselineWithinBudget(c, at, deps) {
  const ref = `${c.verdict.id}@${c.verdict.version}`;
  const mode = at.mode ?? "score";
  const left = budgetLeft(at, deps.now);
  if (left < BASELINE_MIN_RUN_MS) {
    deps.io.annotate("warning", `baseline check of ${ref} not run: under ${duration(BASELINE_MIN_RUN_MS)} of the score job's time budget left; ${NO_BASELINE_TAIL[mode]}`);
    deps.noBaseline?.("ERR_EVAL_BUDGET");
    return;
  }
  const r = await baselineCandidate(c, { gateway: at.gateway, work: at.work, timeoutMs: Math.min(BASELINE_ROLE_TIMEOUT_MS, left) }, deps.runBaseline, (stderrTail) => logStderr(deps.io.log, `${ref} (baseline)`, stderrTail));
  if ("error" in r) {
    deps.io.annotate("warning", clip(`no baseline check for ${ref} (${r.error.code}): ${r.error.message}; ${NO_BASELINE_TAIL[mode]}`));
    deps.noBaseline?.(r.error.code);
    return;
  }
  if (!r.baseline.passed) {
    deps.io.annotate("warning", clip(`baseline check of ${ref} failed: ${r.baseline.failure}; ${FAILED_BASELINE_TAIL[mode]}`));
  }
  return r.baseline;
}
function suiteWithinBudget(c, at, deps) {
  const left = budgetLeft(at, deps.now);
  if (left < SCORE_MIN_RUN_MS) {
    return Promise.resolve(budgetSpent(c.verdict.packageSha256, at.mode ?? "score"));
  }
  return scoreCandidate(c, {
    gateway: at.gateway,
    work: at.work,
    ...at.deadline !== undefined && { timeoutMs: Math.min(ROLE_TIMEOUT_MS, left) }
  }, deps.runRole, deps.io.log);
}
async function scoreVersion(c, at, deps) {
  const { verdict } = c;
  if (verdict.starterPack)
    return;
  const baseline = await baselineWithinBudget(c, at, deps);
  if (!verdict.hasEvals) {
    return baseline === undefined ? undefined : { packageSha256: verdict.packageSha256, baseline };
  }
  const suite = await suiteWithinBudget(c, at, deps);
  return baseline === undefined ? suite : { ...suite, baseline };
}
async function recordVersion(run, c, at, deps) {
  const ref = `${c.verdict.id}@${c.verdict.version}`;
  if (c.verdict.starterPack)
    run.starterPacks.push(ref);
  const entry = await scoreVersion(c, at, {
    ...deps,
    noBaseline: (why) => run.noBaseline.set(ref, why)
  });
  if (entry !== undefined)
    run.scores[ref] = entry;
  return entry;
}
var emptyRun = () => ({
  scores: Object.create(null),
  skipped: [],
  noBaseline: new Map,
  starterPacks: []
});

// src/score/report-scores.ts
var NO_LISTING_NOTICE = {
  score: "A `no-listing` baseline can also mean that no sandboxed child could start on this runner. Check the job's sandbox setup before trusting it: the result is signed into the version.",
  "score-package": "A `no-listing` baseline can also mean that no sandboxed child could start on this runner. Check the job's sandbox setup before trusting it: `maintain add` signs the result into the version."
};
function suiteText(e) {
  if ("quality" in e) {
    const q = e.quality;
    return `${String(q.score)}/100 (${String(q.passed)} of ${String(q.cases)} cases passed)`;
  }
  if ("error" in e)
    return `not scored, ${code(e.error.code)} ${code(e.error.message)}`;
  return;
}
function baselineText(e, why) {
  if (e.baseline !== undefined)
    return `baseline: ${baselineFact(e.baseline)}`;
  return why === undefined ? undefined : `no baseline check (${code(why)})`;
}
function noEntryLines(r) {
  const lines = [];
  for (const ref of r.starterPacks) {
    lines.push(`- ${code(ref)}: a starter pack never runs, so nothing is recorded`);
  }
  for (const [ref, why] of r.noBaseline) {
    if (r.scores[ref] === undefined)
      lines.push(`- ${code(ref)}: no baseline check (${code(why)})`);
  }
  return lines;
}
var remedyFor = (mode) => mode === "score" ? FAILED_REMEDY : MAINTAIN_ADD_REMEDY;
var isNoListing = (e) => e.baseline?.passed === false && e.baseline.failure === "no-listing";
function entryLines(io, r, mode, lines) {
  const consequence = mode === "score" ? "sign will not sign it" : "there is no score to publish";
  const failed = [];
  for (const [ref, e] of Object.entries(r.scores)) {
    if ("error" in e) {
      io.annotate("warning", `eval of ${ref} failed (${e.error.code}): ${e.error.message}; ${consequence}. ${remedyFor(mode)}`);
      failed.push(ref);
    }
    const parts = [suiteText(e), baselineText(e, r.noBaseline.get(ref))];
    lines.push(`- ${code(ref)}: ${parts.filter((p) => p !== undefined).join("; ")}`);
  }
  return failed;
}
function failedLines(failed, mode) {
  if (failed.length === 0)
    return [];
  const heading = mode === "score" ? "**Not signed** (no score):" : "**No score:**";
  return ["", heading, "", ...failed.map((ref) => `- ${code(ref)}`), "", remedyFor(mode)];
}
function reportScores(io, r, mode = "score") {
  const lines = ["## Registry score", ""];
  const entries = Object.entries(r.scores);
  const noEntry = noEntryLines(r);
  if (entries.length === 0 && noEntry.length === 0 && r.skipped.length === 0) {
    lines.push("No unsigned version to score.");
  }
  const failed = entryLines(io, r, mode, lines);
  if (noEntry.length > 0)
    lines.push("", "**No entry recorded:**", "", ...noEntry);
  lines.push(...failedLines(failed, mode));
  if (entries.some(([, e]) => isNoListing(e)))
    lines.push("", NO_LISTING_NOTICE[mode]);
  if (r.skipped.length > 0) {
    lines.push("", "**Not scored** (fails validation; `sign` skips it too):", "");
    for (const s of r.skipped)
      lines.push(`- ${code(s.dir)}: ${code(s.reason)}`);
  }
  io.summary(lines.join(`
`));
  io.log(`scored ${String(entries.length)} version(s); ${String(r.skipped.length)} not valid`);
}

// src/score/write-atomic.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { renameSync, rmSync as rmSync3, writeFileSync as writeFileSync5 } from "node:fs";
import { basename, dirname, join as join6 } from "node:path";
var REAL_ATOMIC_WRITE_FS = { writeFileSync: writeFileSync5, renameSync };
function writeFileAtomic(path, text, fs = REAL_ATOMIC_WRITE_FS) {
  const temp = join6(dirname(path), `.${basename(path)}.${randomUUID2()}.tmp`);
  try {
    fs.writeFileSync(temp, text, { flag: "wx" });
    fs.renameSync(temp, path);
  } catch (e) {
    rmSync3(temp, { force: true });
    throw e;
  }
}

// src/score.ts
var SHARED = {
  validate: validatePublish,
  git: exports_git_tree,
  io: GHA_IO,
  tmpdir: osTmpdir2,
  runRole: roleRunner(),
  runBaseline: baselineRoleRunner(),
  now: Date.now
};
async function scoreAll(opts, deps, work, deadline) {
  const { git } = deps;
  const cwd = opts.workspace;
  const mainRef = `origin/${opts.defaultBranch}`;
  git.fetchRefs([opts.defaultBranch, PAGES_BRANCH], { cwd });
  const index = await readVerifiedIndex(git, cwd);
  const config = readConfigAt(git, mainRef, cwd);
  if (config === undefined) {
    throw new Error(`refusing to score: ${opts.defaultBranch} has no ${CONFIG_FILE}`);
  }
  const { dirs, paths } = extensionDirs(git, mainRef, cwd);
  const signedDirs = assertSignedIntact(git, index, mainRef, paths, cwd, "score");
  const run = emptyRun();
  const admission = admitStatements(git, index, mainRef, cwd, run.skipped);
  const extensions = { ...index.extensions };
  const publishedAt = git.commitTime(mainRef, { cwd });
  for await (const o of validateUnsigned({
    git,
    validate: deps.validate,
    ref: mainRef,
    cwd,
    dirs,
    signedDirs,
    config: config.config,
    work,
    bindings: () => ({ ...admission.index, extensions })
  })) {
    if (o.kind === "skipped") {
      run.skipped.push({ dir: o.dir, reason: o.reason });
      continue;
    }
    const v = o.verdict;
    const entry = await recordVersion(run, { verdict: v, packageBytes: o.candidate.packageBytes }, { gateway: opts.gateway, work, deadline }, deps);
    if (entry !== undefined && "error" in entry)
      continue;
    addVersion(extensions, v, publishedAt);
  }
  return run;
}
async function runScore(opts, deps = SHARED) {
  const deadline = deps.now() + SCORE_RUN_BUDGET_MS;
  assertGateway(opts.gateway);
  const defaultBranch = opts.defaultBranch ?? deps.git.remoteDefaultBranch({ cwd: opts.workspace });
  const work = mkdtempSync5(join7(deps.tmpdir(), "nimbus-registry-score-"));
  let r;
  try {
    r = await scoreAll({ ...opts, defaultBranch }, deps, work, deadline);
  } finally {
    rmSync4(work, { recursive: true, force: true });
  }
  writeFileAtomic(opts.out, `${JSON.stringify(r.scores, null, 2)}
`);
  reportScores(deps.io, r);
  return r.scores;
}

// src/check.ts
var SHARED2 = { validate: validatePublish, git: exports_git_tree, io: GHA_IO, tmpdir: osTmpdir3 };
var CANDIDATE_ALTERNATION = CANDIDATE_FILES.join("|").replaceAll(".", String.raw`\.`);
var FILE_RE = new RegExp(`^(extensions/.+)/(${CANDIDATE_ALTERNATION})$`);
var STATEMENT_RE = /^statements\/[0-9a-f]{64}\.json$/;
function assertPublishShape(changes) {
  if (changes.length === 0)
    throw new Error("the pull request changes no files");
  const offending = [];
  const dirs = new Set;
  const statements = new Set;
  let dirFiles = 0;
  for (const c of changes) {
    const m = FILE_RE.exec(c.path);
    if (c.status === "A" && STATEMENT_RE.test(c.path)) {
      statements.add(c.path);
    } else if (c.status !== "A" || m?.[1] === undefined) {
      offending.push(`${c.status} ${c.path}`);
    } else {
      dirs.add(m[1]);
      dirFiles++;
    }
  }
  if (offending.length > 0) {
    throw new Error("a publish pull request may only add manifest.json, package.tgz and publish-request.json " + "under one extensions/<id>/<version>/, and statements/<statement id>.json files; " + `it also changes: ${offending.join(", ")}`);
  }
  if (dirs.size > 1) {
    throw new Error(`a publish pull request adds exactly one extensions/<id>/<version>/; this one adds ${[...dirs].sort(codeUnitCompare).join(", ")}`);
  }
  const [dir] = dirs;
  if (dir === undefined)
    return { dir: undefined, statements };
  const coords = splitExtensionDir(dir);
  if (coords === undefined || dirFiles !== CANDIDATE_FILES.length) {
    throw new Error(`${dir}/ must add all of ${CANDIDATE_FILES.join(", ")}`);
  }
  return { dir: coords, statements };
}
function admitPullRequestStatements(git, signed, baseRef, added, cwd) {
  const index = admitPublisherStatements(signed, readStatementFiles(git, `origin/${baseRef}`, cwd).values).index;
  if (added.size === 0)
    return { index, admitted: [] };
  const files = readStatementFiles(git, "HEAD", cwd, added);
  const admission = admitPublisherStatements(index, files.values);
  const problems = [
    ...files.skipped.map((f) => `${f.path} ${f.reason}`),
    ...admission.skipped.map((x) => `${statementPath(x.id)}: ${x.reason}`)
  ];
  if (problems.length > 0) {
    throw new Error(`the registry would not admit these statements: ${problems.join("; ")}`);
  }
  return { index: admission.index, admitted: admission.admitted };
}
function effectiveConfig(git, baseRef, cwd) {
  return effectiveRegistryConfig(readConfigAt(git, PAGES_REF, cwd)?.config, readConfigAt(git, `origin/${baseRef}`, cwd)?.config);
}
var listOf = (items) => items.length === 0 ? "none" : items.map(code).join(", ");
function statementSubject(s) {
  if (s.kind === "key.rotate") {
    return `${code(publisherKeyFingerprint(s.fromKey))} -> ${code(publisherKeyFingerprint(s.toKey))}`;
  }
  if (s.kind === "key.revoke")
    return `key ${code(s.keyFingerprint)}, reason ${code(s.reason)}`;
  return "";
}
function statementLines(admitted) {
  if (admitted.length === 0)
    return [];
  const lines = ["**Publisher statements**", ""];
  for (const s of admitted) {
    lines.push(`- ${code(s.kind)} for ${code(s.publisherId)}: ${statementSubject(s)} (${code(trustStatementId(s))})`);
  }
  lines.push("");
  return lines;
}
function statementOnlySummary(admitted) {
  return ["## Registry statements", "", ...statementLines(admitted)].join(`
`);
}
function provenanceLine(v, r) {
  if (v.repositoryIgnored === true) {
    return "- **Provenance:** none (the manifest's `repository` is not `owner/repo`, so it is ignored)";
  }
  if (v.repository === undefined) {
    return "- **Provenance:** none (the manifest declares no `repository`)";
  }
  if (r === "deferred") {
    return `- **Provenance:** not verified here (this check runs extension code and holds no token); the sign job verifies ${code(v.repository)} when it signs`;
  }
  if (!r?.ok) {
    return `- **Provenance:** none for ${code(v.repository)} — ${code(r?.reason ?? "not checked")} (the version is signed without it)`;
  }
  const p = r.provenance;
  return `- **Provenance:** built from ${code(p.sourceRepository)} at ${code(p.commit.slice(0, 12))} by ${code(p.workflow)} (${p.runner})`;
}
var MAX_SUMMARY_MESSAGE_CHARS = 300;
function qualityLine(e) {
  if ("quality" in e) {
    const q = e.quality;
    return `- **Quality:** quality ${String(q.score)}/100 (${String(q.passed)} of ${String(q.cases)} cases passed)`;
  }
  if (!("error" in e))
    return;
  const message = e.error.message.slice(0, MAX_SUMMARY_MESSAGE_CHARS);
  return `- **Quality:** could not score: ${code(e.error.code)} ${code(message)} (a sign job given scores will not sign this version without one)`;
}
function baselineLine(s) {
  if (s.entry?.baseline !== undefined) {
    return `- **Baseline:** ${baselineFact(s.entry.baseline)} (checked here in the platform sandbox; a displayed fact, not a score)`;
  }
  return s.noBaseline === undefined ? undefined : `- **Baseline:** none (${code(s.noBaseline)})`;
}
function runtimeSentence(s) {
  if (!s.asked) {
    return "No runtime check of the package is performed: this check validated the signature, the " + "registry rules and the package's file set, not what the code does.";
  }
  const suites = s.entry !== undefined && (("quality" in s.entry) || ("error" in s.entry));
  const ran = suites ? "The gateway was asked to run the package's eval suites and to start its server, up to twice, to list its tools," : "The package's server was asked to start, up to twice, to list its tools";
  return `${ran} in the platform sandbox, offline and without credentials; nothing else about what the code does was checked.`;
}
function scoreLines(s) {
  const quality = s.entry === undefined ? undefined : qualityLine(s.entry);
  return [quality, baselineLine(s)].filter((l) => l !== undefined);
}
var NOT_ASKED = { asked: false };
function checkSummary(v, admitted = [], provenance, checked) {
  const score = checked ?? NOT_ASKED;
  const ref = `${v.id}@${v.version}`;
  const lines = [`## Registry publish: ${code(ref)}`, ""];
  if (v.newId) {
    lines.push(`> [!WARNING]`, `> **NEW ID** — ${code(v.id)} is not in the signed index yet. Check the publisher and the name before approving.`, "");
  }
  lines.push(`- **Extension:** ${code(v.id)}`, `- **Version:** ${code(v.version)}`, `- **Channel:** ${code(v.channel)}`, `- **Name:** ${code(v.name)}`, `- **Publisher:** ${code(v.publisher.id)}, key fingerprint ${code(publisherKeyFingerprint(v.publisher.key))}`, `- **Package:** ${String(v.packageSizeBytes)} bytes, sha256 ${code(v.packageSha256)}`, provenanceLine(v, provenance), ...scoreLines(score), "", ...statementLines(admitted), "**Declared permissions**", "", `- Network hosts: ${listOf(v.permissions.network)}`, `- Filesystem read: ${listOf(v.permissions.filesystem.read)}`, `- Filesystem write: ${listOf(v.permissions.filesystem.write)}`, "", runtimeSentence(score));
  return lines.join(`
`);
}
function requestLine(f) {
  const r = f.request;
  if (r.kind === "key.revoke") {
    return `- ${code(f.path)}: revoke publisher ${code(r.publisherId)}'s key ${code(r.keyFingerprint)} — ${code(r.reason)}`;
  }
  const versions = r.versions === "*" ? "every version" : r.versions.map(code).join(", ");
  const publisher = r.publisherId === undefined ? "" : ` (publisher ${code(r.publisherId)})`;
  return `- ${code(f.path)}: take down ${code(r.extensionId)}${publisher}, ${versions} — ${code(r.reason)}`;
}
function checkRequestPullRequest(git, index, changes, cwd, io) {
  const offending = changes.filter((c) => c.status !== "A" || !c.path.startsWith(REQUESTS_DIR));
  if (offending.length > 0) {
    const changed = offending.map((c) => `${c.status} ${c.path}`).join(", ");
    throw new Error(`a maintainer request pull request may only add ${REQUESTS_DIR}<name>.json files; it also changes: ${changed}`);
  }
  const files = readRequestFiles(git, "HEAD", cwd, new Set(changes.map((c) => c.path)));
  for (const f of files.requests) {
    try {
      assertRequestSignable(f.request, index);
    } catch (e) {
      files.skipped.push({ path: f.path, reason: e.message });
    }
  }
  if (files.skipped.length > 0) {
    const invalid = files.skipped.map((f) => `${f.path} ${f.reason}`).join("; ");
    throw new Error(`invalid maintainer request: ${invalid}`);
  }
  io.summary([
    "## Registry maintainer request",
    "",
    "> [!CAUTION]",
    "> **MAINTAINER REQUEST — merge only if you, a maintainer of this registry, intend this block.** On merge the sign job signs it with the registry root key, and every client that installed from this registry applies it.",
    "",
    ...files.requests.map(requestLine)
  ].join(`
`));
  io.log(`check passed: ${String(files.requests.length)} maintainer request(s)`);
}
async function checkProvenance(v, packageBytes, work, opts, deps) {
  if (v.repository === undefined)
    return;
  if (opts.gateway !== undefined)
    return "deferred";
  return verifyNeverThrowing(deps.provenance ?? ghProvenance(opts.githubToken ?? ""), {
    pkgPath: join8(work, "provenance-check.tgz"),
    packageBytes,
    repository: v.repository,
    verifiedAt: new Date().toISOString()
  });
}
async function checkScore(v, packageBytes, work, opts, deps) {
  if (opts.gateway === undefined || v.starterPack)
    return { asked: false };
  let noBaseline;
  const entry = await scoreVersion({ verdict: v, packageBytes }, { gateway: opts.gateway, work, mode: "check" }, {
    runRole: deps.runRole ?? roleRunner(),
    runBaseline: deps.runBaseline ?? baselineRoleRunner(),
    now: Date.now,
    io: deps.io,
    noBaseline: (why) => {
      noBaseline = why;
    }
  });
  return {
    asked: true,
    ...entry !== undefined && { entry },
    ...noBaseline !== undefined && { noBaseline }
  };
}
async function runCheck(opts, deps = SHARED2) {
  const { git } = deps;
  const cwd = opts.workspace;
  if (opts.baseRef === "") {
    throw new Error("check runs on pull_request: the base branch (GITHUB_BASE_REF) is empty");
  }
  if (opts.gateway !== undefined) {
    if ((opts.githubToken ?? "") !== "") {
      throw new Error('input "github-token" must not be set with "nimbus-gateway" in check mode: scoring runs extension code and holds no secrets');
    }
    assertGateway(opts.gateway);
  }
  git.fetchRefs([opts.baseRef, PAGES_BRANCH], { cwd });
  const index = await readVerifiedIndex(git, cwd);
  const mergeBase = git.findMergeBase(`origin/${opts.baseRef}`, "HEAD", {
    cwd,
    deepen: [opts.baseRef]
  });
  const changes = git.diffTree(mergeBase, "HEAD", { cwd });
  if (changes.some((c) => c.path.startsWith(REQUESTS_DIR))) {
    checkRequestPullRequest(git, index, changes, cwd, deps.io);
    return;
  }
  const shape = assertPublishShape(changes);
  const admitted = admitPullRequestStatements(git, index, opts.baseRef, shape.statements, cwd);
  if (shape.dir === undefined) {
    deps.io.summary(statementOnlySummary(admitted.admitted));
    deps.io.log(`check passed: ${String(admitted.admitted.length)} statement(s), no publish`);
    return;
  }
  const candidate = readCandidate(git, "HEAD", shape.dir, cwd);
  const config = effectiveConfig(git, opts.baseRef, cwd);
  const work = mkdtempSync6(join8(deps.tmpdir(), "nimbus-registry-check-"));
  try {
    const verdict = await deps.validate(candidate, admitted.index, config, work);
    const provenance = await checkProvenance(verdict, candidate.packageBytes, work, opts, deps);
    const score = await checkScore(verdict, candidate.packageBytes, work, opts, deps);
    deps.io.summary(checkSummary(verdict, admitted.admitted, provenance, score));
    deps.io.log(`check passed: ${verdict.id}@${verdict.version} (${verdict.channel})${verdict.newId ? " — NEW ID" : ""}`);
  } finally {
    rmSync5(work, { recursive: true, force: true });
  }
}

// src/liveness-check.ts
import { createHash as createHash9 } from "node:crypto";
import { mkdtempSync as mkdtempSync8, rmSync as rmSync7, writeFileSync as writeFileSync7 } from "node:fs";
import { tmpdir as osTmpdir5 } from "node:os";
import { join as join10 } from "node:path";

// src/host-probe.ts
import { promises as dnsPromises } from "node:dns";
import { BlockList, isIP, connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
var TLS_PORTS = new Set([443, 465, 636, 853, 993, 995, 8443]);
var HOST_LOOKUP_TIMEOUT_MS = 5000;
var HOST_CONNECT_TIMEOUT_MS = 5000;
var MAX_HOSTS_PER_RUN = 500;
var HOST_CONCURRENCY = 8;
var V4_BLOCKED = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
];
var V6_BLOCKED = [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48]
];
var BLOCKED = new BlockList;
for (const [net, prefix] of V4_BLOCKED)
  BLOCKED.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of V6_BLOCKED)
  BLOCKED.addSubnet(net, prefix, "ipv6");
function ipv6Groups(address) {
  let host;
  try {
    host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return;
  }
  const halves = host.split("::");
  if (halves.length > 2)
    return;
  const head = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const tail = halves.length === 2 && halves[1] !== "" ? (halves[1] ?? "").split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0)
    return;
  const groups = [
    ...head,
    ...new Array(halves.length === 2 ? missing : 0).fill("0"),
    ...tail
  ];
  if (groups.length !== 8)
    return;
  const out = groups.map((g) => /^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN);
  return out.some(Number.isNaN) ? undefined : out;
}
function dottedV4(g) {
  const hi = g[6] ?? 0;
  const lo = g[7] ?? 0;
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}
function judgeEmbeddedV4(g, bare) {
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 65535 && g[5] === 0) {
    return !BLOCKED.check(dottedV4(g), "ipv4");
  }
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 65535 || g[5] === 0)) {
    return !BLOCKED.check(dottedV4(g), "ipv4") && (g[5] === 65535 || !BLOCKED.check(bare, "ipv6"));
  }
  return;
}
function isPublicV6(bare) {
  if (bare.length === 0)
    return false;
  const g = ipv6Groups(bare);
  if (g === undefined)
    return false;
  return judgeEmbeddedV4(g, bare) ?? !BLOCKED.check(bare, "ipv6");
}
function isPublicAddress(address) {
  const bare = address.split("%")[0] ?? "";
  const family = isIP(bare);
  if (family === 4)
    return !address.includes("%") && !BLOCKED.check(bare, "ipv4");
  return family === 6 && isPublicV6(bare);
}
async function realLookup(host) {
  const literal = isIP(host);
  if (literal !== 0)
    return [{ address: host, family: literal === 6 ? 6 : 4 }];
  const resolver = new dnsPromises.Resolver({ timeout: HOST_LOOKUP_TIMEOUT_MS, tries: 1 });
  const timer = setTimeout(() => resolver.cancel(), HOST_LOOKUP_TIMEOUT_MS);
  try {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    if (v4.status === "rejected" && v6.status === "rejected")
      throw v4.reason;
    return [
      ...v4.status === "fulfilled" ? v4.value.map((a) => ({ address: a, family: 4 })) : [],
      ...v6.status === "fulfilled" ? v6.value.map((a) => ({ address: a, family: 6 })) : []
    ];
  } finally {
    clearTimeout(timer);
  }
}
function realConnect(o) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const socket = o.tls ? tlsConnect({ host: o.address, port: o.port, servername: o.servername }) : netConnect({ host: o.address, port: o.port, family: o.family });
    const done = (ok) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    timer = setTimeout(() => done(false), o.timeoutMs);
    socket.setTimeout(o.timeoutMs, () => done(false));
    socket.on("error", () => done(false));
    socket.on("close", () => done(false));
    socket.on(o.tls ? "secureConnect" : "connect", () => done(true));
  });
}
var REAL_HOST_PROBE = { lookup: realLookup, connect: realConnect };
function withTimeout(p, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}
async function probeHost(entry, deps = REAL_HOST_PROBE, opts = {}) {
  const lookupMs = opts.lookupTimeoutMs ?? HOST_LOOKUP_TIMEOUT_MS;
  const connectMs = opts.connectTimeoutMs ?? HOST_CONNECT_TIMEOUT_MS;
  try {
    const answers = await withTimeout(deps.lookup(entry.host), lookupMs);
    const first = answers[0];
    if (first === undefined)
      return false;
    if (!answers.every((a) => isPublicAddress(a.address)))
      return false;
    return await withTimeout(deps.connect({
      address: first.address,
      family: first.family,
      port: entry.port,
      servername: entry.host,
      tls: TLS_PORTS.has(entry.port),
      timeoutMs: connectMs
    }), connectMs + 500);
  } catch {
    return false;
  }
}
function dedupeHosts(entries) {
  const seen = new Map;
  for (const e of entries) {
    const key = `${e.host.toLowerCase()}:${String(e.port)}`;
    if (!seen.has(key))
      seen.set(key, e);
  }
  return [...seen.values()];
}
function createHostAllowance(max = MAX_HOSTS_PER_RUN) {
  return { left: max };
}
function reserveHosts(entries, allowance, max = MAX_HOSTS_PER_RUN) {
  const hosts = dedupeHosts(entries);
  if (hosts.length === 0)
    return { kind: "none" };
  if (hosts.length > max)
    return { kind: "too-many" };
  if (hosts.length > allowance.left)
    return { kind: "spent" };
  allowance.left -= hosts.length;
  return { kind: "ok", hosts };
}
async function probeHosts(entries, deps = REAL_HOST_PROBE) {
  const work = dedupeHosts(entries);
  let answered = 0;
  let next = 0;
  const worker = async () => {
    const entry = work[next];
    if (entry === undefined)
      return;
    next += 1;
    if (await probeHost(entry, deps))
      answered += 1;
    await worker();
  };
  await Promise.all(Array.from({ length: Math.min(HOST_CONCURRENCY, work.length) }, worker));
  return { declared: work.length, answered };
}

// src/score-package.ts
import { createHash as createHash8 } from "node:crypto";
import { mkdirSync as mkdirSync2, mkdtempSync as mkdtempSync7, rmSync as rmSync6, writeFileSync as writeFileSync6 } from "node:fs";
import { tmpdir as osTmpdir4 } from "node:os";
import { join as join9 } from "node:path";
var SHARED3 = {
  io: GHA_IO,
  tmpdir: osTmpdir4,
  runRole: roleRunner(),
  runBaseline: baselineRoleRunner(),
  now: Date.now
};
var sha256Hex3 = (b) => createHash8("sha256").update(b).digest("hex");
function notATgz(path, why) {
  return new Error(`input "package" must be a .tgz file: ${JSON.stringify(path)} ${why}. Pack a directory once with \`nimbus extension pack <dir> --out <file>\` and give that file to this mode and to \`maintain add\`: two runtimes gzip a directory differently, so it would never hash alike on both sides`);
}
function packageBytesProblem(bytes) {
  if (bytes.byteLength > MAX_PACKAGE_BYTES)
    return `is larger than ${String(MAX_PACKAGE_BYTES)} bytes`;
  if (bytes[0] !== 31 || bytes[1] !== 139)
    return "is not gzip data";
  return;
}
function readPackageBytes(path) {
  if (!path.endsWith(".tgz"))
    throw notATgz(path, "does not end in .tgz");
  let bytes;
  try {
    bytes = readAtMost(path, MAX_PACKAGE_BYTES + 1);
  } catch (e) {
    const why = e.code ?? "an error";
    throw notATgz(path, `cannot be read as a file (${why})`);
  }
  const problem = packageBytesProblem(bytes);
  if (problem !== undefined)
    throw notATgz(path, problem);
  return bytes;
}
async function runScorePackage(opts, deps = SHARED3) {
  const deadline = deps.now() + SCORE_RUN_BUDGET_MS;
  assertGateway(opts.gateway);
  const packageBytes = readPackageBytes(opts.package);
  const work = mkdtempSync7(join9(deps.tmpdir(), "nimbus-registry-score-package-"));
  const run = emptyRun();
  try {
    const inspectDir = join9(work, "inspect");
    mkdirSync2(inspectDir);
    const tgz = join9(inspectDir, "package.tgz");
    writeFileSync6(tgz, packageBytes, { flag: "wx" });
    const inspected = await inspectPackage(tgz, inspectDir);
    const { manifest } = parseExtensionManifestForRegistry(inspected.manifestBytes.toString("utf8"));
    const verdict = {
      id: manifest.id,
      version: manifest.version,
      packageSha256: sha256Hex3(packageBytes),
      hasEvals: inspected.files.some((f) => isEvalSuiteFile(f)),
      starterPack: isStarterPack(manifest)
    };
    await recordVersion(run, { verdict, packageBytes }, { gateway: opts.gateway, work, deadline, mode: "score-package" }, deps);
  } finally {
    rmSync6(work, { recursive: true, force: true });
  }
  writeFileAtomic(opts.out, `${JSON.stringify(run.scores, null, 2)}
`);
  reportScores(deps.io, run, "score-package");
  return run.scores;
}

// src/liveness-check.ts
var LIVENESS_RUN_BUDGET_MS = 45 * 60000;
var LIVENESS_RESULTS_FORMAT = 1;
var SHARED4 = {
  git: exports_git_tree,
  io: GHA_IO,
  tmpdir: osTmpdir5,
  runRole: roleRunner(),
  runBaseline: baselineRoleRunner(),
  probe: REAL_HOST_PROBE,
  now: Date.now
};
var sha256Hex4 = (b) => createHash9("sha256").update(b).digest("hex");
function assertNimbusVersion(v) {
  if (!NIMBUS_VERSION_RE.test(v)) {
    throw new Error(`input "nimbus-version" must be a Nimbus release number such as 10.14.1; got ${JSON.stringify(clip(v))}`);
  }
}
function newestStableVersions(index) {
  const out = [];
  for (const id of Object.keys(index.extensions).sort(codeUnitCompare)) {
    const versions = index.extensions[id]?.versions ?? {};
    const stable = Object.keys(versions).filter((v) => versions[v]?.channel === "stable" && isValidSemver(v)).sort(compareVersionsDesc);
    const [newest] = stable;
    if (newest !== undefined)
      out.push({ id, version: newest });
  }
  return out;
}
function testFailure(code) {
  if (code === "ERR_EVAL_SANDBOX_UNAVAILABLE")
    return "sandbox-unavailable";
  if (code === "ERR_EVAL_TIMEOUT")
    return "run-timeout";
  return "run-failed";
}
function declaredHosts(network) {
  const hosts = [];
  for (const raw of network) {
    const e = parseNetworkEntry(raw);
    if (e.host !== "" && Number.isInteger(e.port) && e.port >= 1 && e.port <= 65535)
      hosts.push(e);
  }
  return hosts;
}
function readCheckedPackage(c, ref, packagePath, expectedSha256) {
  const { deps, opts } = c;
  const packageBytes = deps.git.readBlob(PAGES_REF, packagePath, { cwd: opts.workspace });
  const problem = packageBytesProblem(packageBytes);
  if (problem !== undefined) {
    deps.io.log(`liveness: ${ref} not checked: its package ${problem}`);
    return;
  }
  if (sha256Hex4(packageBytes) !== expectedSha256) {
    deps.io.log(`liveness: ${ref} not checked: its package differs from the index's packageSha256`);
    return;
  }
  return packageBytes;
}
async function checkHosts(c, ref, network) {
  const r = reserveHosts(declaredHosts(network), c.hostAllowance);
  if (r.kind === "none")
    return;
  if (r.kind === "too-many") {
    c.deps.io.log(`liveness: ${ref}: host check skipped: it declares more than ${String(MAX_HOSTS_PER_RUN)} distinct hosts`);
    return;
  }
  if (r.kind === "spent") {
    c.deps.io.log(`liveness: ${ref}: host check skipped: run host allowance spent`);
    return;
  }
  return probeHosts(r.hosts, c.deps.probe);
}
function assembleEntry(c, ref, observed) {
  const { checkedAt, hosts, tests, baseline } = observed;
  const raw = {
    checkedAt,
    ...hosts !== undefined && hosts.declared > 0 && { hosts },
    ...tests !== undefined && { tests },
    ...baseline !== undefined && { baseline }
  };
  try {
    return parseLivenessEntry(raw);
  } catch (e) {
    c.deps.io.log(`liveness: ${ref} has no publishable result: ${clip(e instanceof Error ? e.message : String(e))}`);
    return;
  }
}
async function checkPackage(c, id, version) {
  const { deps, opts } = c;
  const ref = `${id}@${version}`;
  const v = c.index.extensions[id]?.versions[version];
  if (v === undefined)
    return;
  const at = { gateway: opts.gateway, work: c.work, deadline: c.deadline };
  if (budgetLeft(at, deps.now) < BASELINE_MIN_RUN_MS) {
    deps.io.log(`liveness: ${ref} not checked: the run's time budget is spent`);
    return;
  }
  const packageBytes = readCheckedPackage(c, ref, v.package, v.packageSha256);
  if (packageBytes === undefined)
    return;
  const checkedAt = new Date(deps.now()).toISOString();
  const dir = mkdtempSync8(join10(c.work, "pkg-"));
  try {
    const tgz = join10(dir, "package.tgz");
    writeFileSync7(tgz, packageBytes, { flag: "wx" });
    const inspected = await inspectPackage(tgz, dir);
    const { manifest } = parseExtensionManifestForRegistry(inspected.manifestBytes.toString("utf8"));
    if (isStarterPack(manifest))
      return;
    const hasEvals = inspected.files.some((f) => isEvalSuiteFile(f));
    const hosts = await checkHosts(c, ref, manifest.permissions.network);
    const cand = {
      verdict: { id, version, packageSha256: v.packageSha256 },
      packageBytes
    };
    let baseline;
    let tests;
    if (budgetLeft(at, deps.now) < BASELINE_MIN_RUN_MS) {
      deps.io.log(`liveness: ${ref}: baseline and suites not run: the time budget is spent`);
    } else {
      baseline = await runBaseline(c, cand, at);
      if (hasEvals)
        tests = await runSuites(c, cand, at);
    }
    return assembleEntry(c, ref, { checkedAt, hosts, tests, baseline });
  } finally {
    removeQuietly((p) => rmSync7(p, { recursive: true, force: true }), dir);
  }
}
var BUDGET_TIMEOUT_NOTE = "budget-shortened run timed out; not recorded";
async function runBaseline(c, cand, at) {
  const { deps } = c;
  const ref = `${cand.verdict.id}@${cand.verdict.version}`;
  const timeoutMs = Math.min(BASELINE_ROLE_TIMEOUT_MS, budgetLeft(at, deps.now));
  const r = await baselineCandidate(cand, { gateway: at.gateway, work: at.work, timeoutMs }, deps.runBaseline);
  if ("baseline" in r)
    return r.baseline;
  const shortened = timeoutMs < BASELINE_ROLE_TIMEOUT_MS && r.error.code === "ERR_EVAL_TIMEOUT";
  deps.io.log(shortened ? `liveness: ${ref} baseline: ${BUDGET_TIMEOUT_NOTE}` : `liveness: no baseline for ${ref} (${r.error.code})`);
  return;
}
async function runSuites(c, cand, at) {
  const { deps } = c;
  const left = budgetLeft(at, deps.now);
  const ref = `${cand.verdict.id}@${cand.verdict.version}`;
  if (left < SCORE_MIN_RUN_MS) {
    deps.io.log(`liveness: suites of ${ref} not run: under ${duration(SCORE_MIN_RUN_MS)} of the time budget left`);
    return;
  }
  const timeoutMs = Math.min(ROLE_TIMEOUT_MS, left);
  const r = await scoreCandidate(cand, { gateway: at.gateway, work: at.work, timeoutMs }, deps.runRole, deps.io.log);
  if ("error" in r) {
    if (timeoutMs < ROLE_TIMEOUT_MS && r.error.code === "ERR_EVAL_TIMEOUT") {
      deps.io.log(`liveness: suites of ${ref}: ${BUDGET_TIMEOUT_NOTE}`);
      return;
    }
    return { failure: testFailure(r.error.code) };
  }
  if (r.quality.cases < 1)
    return;
  return { cases: r.quality.cases, passed: r.quality.passed };
}
async function runLivenessCheck(opts, deps = SHARED4) {
  assertNimbusVersion(opts.nimbusVersion);
  const deadline = deps.now() + LIVENESS_RUN_BUDGET_MS;
  assertGateway(opts.gateway);
  deps.git.fetchRefs([PAGES_BRANCH], { cwd: opts.workspace });
  const index = await readVerifiedIndex(deps.git, opts.workspace);
  if (readRegistryLivenessKey(index) === undefined) {
    deps.io.log("::notice::this registry's index names no liveness key, so no checks were run; run `nimbus registry maintain set-liveness-key`");
    return writeResults(opts, deps, Object.create(null));
  }
  const work = mkdtempSync8(join10(deps.tmpdir(), "nimbus-registry-liveness-"));
  const extensions = Object.create(null);
  try {
    const ctx = { opts, deps, work, deadline, index, hostAllowance: createHostAllowance() };
    for (const { id, version } of newestStableVersions(index)) {
      try {
        const entry = await checkPackage(ctx, id, version);
        if (entry !== undefined)
          extensions[`${id}@${version}`] = entry;
      } catch (e) {
        deps.io.log(`liveness: ${id}@${version} not checked: ${clip(e instanceof Error ? e.message : String(e))}`);
      }
    }
  } finally {
    rmSync7(work, { recursive: true, force: true });
  }
  return writeResults(opts, deps, extensions);
}
function writeResults(opts, deps, extensions) {
  const results = {
    format: LIVENESS_RESULTS_FORMAT,
    nimbusVersion: opts.nimbusVersion,
    extensions
  };
  writeFileAtomic(opts.out, `${JSON.stringify(results, null, 2)}
`);
  deps.io.log(`liveness: wrote ${String(Object.keys(extensions).length)} entr(ies)`);
  return results;
}

// src/liveness-sign.ts
import { closeSync as closeSync4, fstatSync as fstatSync3, openSync as openSync4, readFileSync as readFileSync2 } from "node:fs";

// src/seed-input.ts
var SEED_RE = /^[A-Za-z0-9+/]{43}=$/;
function parseSeedInput(raw, refusal) {
  const s = raw.trim();
  if (!SEED_RE.test(s))
    throw new Error(refusal);
  return new Uint8Array(Buffer.from(s, "base64"));
}

// src/site-commit.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { mkdtempSync as mkdtempSync9, rmSync as rmSync8 } from "node:fs";
import { tmpdir } from "node:os";
import { join as join11 } from "node:path";
var BOT_NAME = "github-actions[bot]";
var BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";
var BOT_IDENTITY = ["-c", `user.name=${BOT_NAME}`, "-c", `user.email=${BOT_EMAIL}`];
var BOT_ENV = {
  GIT_AUTHOR_NAME: BOT_NAME,
  GIT_AUTHOR_EMAIL: BOT_EMAIL,
  GIT_COMMITTER_NAME: BOT_NAME,
  GIT_COMMITTER_EMAIL: BOT_EMAIL
};
function run(args, opts) {
  return execFileSync2(gitExecutable(), [...args], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    input: opts.input,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"]
  }).toString("utf8").trim();
}
function commitSite(parent, files, message, cwd) {
  const scratch = mkdtempSync9(join11(tmpdir(), "nimbus-registry-site-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join11(scratch, "index") };
    run(["read-tree", parent], { cwd, env });
    for (const f of files) {
      assertSafeTreePath(f.path);
      const blob = run(["hash-object", "-w", "--no-filters", "--stdin"], { cwd, input: f.bytes });
      run(["update-index", "--add", "--cacheinfo", `100644,${blob},${f.path}`], { cwd, env });
    }
    const tree = run(["write-tree"], { cwd, env });
    if (tree === run(["rev-parse", `${parent}^{tree}`], { cwd }))
      return;
    return run([...BOT_IDENTITY, "commit-tree", tree, "-p", parent, "-m", message], {
      cwd,
      env: { ...process.env, ...BOT_ENV }
    });
  } finally {
    rmSync8(scratch, { recursive: true, force: true });
  }
}
var NON_FAST_FORWARD = /non-fast-forward|fetch first|\[rejected\]/;
function pushCommit(commit, branch, cwd) {
  try {
    run(["push", "--porcelain", "origin", `${commit}:refs/heads/${branch}`], { cwd });
    return "pushed";
  } catch (err) {
    const text = [
      err !== null && typeof err === "object" && "stderr" in err ? String(err.stderr) : "",
      err !== null && typeof err === "object" && "stdout" in err ? String(err.stdout) : ""
    ].join(`
`);
    if (NON_FAST_FORWARD.test(text))
      return "non-fast-forward";
    throw new Error(`git push to ${branch} failed: ${text.trim()}`);
  }
}
var MAX_PUSH_ATTEMPTS = 3;
async function signWithRetries(s) {
  for (let attempt = 1;attempt <= MAX_PUSH_ATTEMPTS; attempt++) {
    const a = await s.attempt();
    if (a.commit === undefined) {
      s.report(a, false);
      return;
    }
    await s.beforePush?.(attempt);
    if (pushCommit(a.commit, s.branch, s.workspace) === "pushed") {
      s.report(a, true);
      return;
    }
    s.log(`${s.branch} moved during attempt ${String(attempt)}; starting over`);
  }
  throw new Error(`refusing to continue: the push to ${s.branch} lost to a concurrent update ${String(MAX_PUSH_ATTEMPTS)} times`);
}

// src/liveness-sign.ts
var MAX_LIVENESS_RESULTS_BYTES = 4 * 1024 * 1024;
var RESULTS_MAX_AGE_MS = 24 * 3600000;
var RESULTS_MAX_SKEW_MS = 5 * 60000;
var SHARED5 = { git: exports_git_tree, io: GHA_IO, now: Date.now };
var ENTRY_KEY_RE = /^(.+)@([^@]+)$/;
var ENVELOPE_KEYS = new Set(["format", "nimbusVersion", "extensions"]);
var LIVENESS_KEY_REFUSAL = 'input "liveness-key" is not a liveness signing key: expected the base64 of a 32-byte Ed25519 seed';
function isPlainObject4(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function entryProblem(key, raw, now) {
  if (!ENTRY_KEY_RE.test(key))
    return "its key is not <id>@<version>";
  let entry;
  try {
    entry = parseLivenessEntry(raw);
  } catch {
    return "it is not a valid liveness entry";
  }
  const at = Date.parse(entry.checkedAt);
  if (at > now + RESULTS_MAX_SKEW_MS)
    return "its checkedAt is in the future";
  if (at < now - RESULTS_MAX_AGE_MS)
    return "its checkedAt is more than 24 hours old";
  return entry;
}
function readCappedFile(path, max) {
  const fd = openSync4(path, "r");
  try {
    const size = fstatSync3(fd).size;
    if (size > max) {
      throw new Error(`refusing the results file: ${String(size)} bytes exceeds the ${String(max)} byte limit`);
    }
    const bytes = readFileSync2(fd);
    if (bytes.byteLength > max) {
      throw new Error(`refusing the results file: it grew past the ${String(max)} byte limit`);
    }
    return bytes;
  } finally {
    closeSync4(fd);
  }
}
function readEnvelope2(path, expectedVersion) {
  const bytes = readCappedFile(path, MAX_LIVENESS_RESULTS_BYTES);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("refusing the results file: it is not valid UTF-8");
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("refusing the results file: it is not valid JSON");
  }
  if (!isPlainObject4(doc) || !Object.keys(doc).every((k) => ENVELOPE_KEYS.has(k))) {
    throw new Error("refusing the results file: it is not an object of exactly format, nimbusVersion and extensions");
  }
  if (doc["format"] !== 1)
    throw new Error("refusing the results file: format must be 1");
  const version = doc["nimbusVersion"];
  if (typeof version !== "string" || !NIMBUS_VERSION_RE.test(version)) {
    throw new Error("refusing the results file: nimbusVersion is not a Nimbus release number");
  }
  if (version !== expectedVersion) {
    throw new Error(`refusing the results file: it was produced for Nimbus ${code(version)}, not the ${code(expectedVersion)} this job was told`);
  }
  const raw = doc["extensions"];
  if (!isPlainObject4(raw)) {
    throw new Error("refusing the results file: extensions is not an object");
  }
  return { nimbusVersion: version, raw };
}
function readLivenessResults(path, now, expectedVersion, io = GHA_IO) {
  const { nimbusVersion, raw } = readEnvelope2(path, expectedVersion);
  const extensions = Object.create(null);
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(raw, key))
      continue;
    const r = entryProblem(key, raw[key], now);
    if (typeof r === "string") {
      io.annotate("warning", `dropped results entry ${code(key)}: ${r}`);
    } else {
      extensions[key] = r;
    }
  }
  return { format: 1, nimbusVersion, extensions };
}
async function previousSequence(git, cwd, indexKey, io) {
  if (!git.listTreeEntries(PAGES_REF, LIVENESS_FILE, { cwd }).some((e) => e.path === LIVENESS_FILE)) {
    return 0;
  }
  let prev;
  try {
    prev = parseLivenessFile(git.readBlob(PAGES_REF, LIVENESS_FILE, { cwd }));
  } catch {
    io.annotate("warning", `the previous ${LIVENESS_FILE} does not parse; starting at sequence 1`);
    return 0;
  }
  try {
    await verifyLivenessFile(prev, indexKey);
  } catch {
    io.log(`the previous ${LIVENESS_FILE} does not verify against the index key; its entries are not reused`);
  }
  return prev.sequence;
}
async function verifyCommittedBytes(bytes, indexKey) {
  await verifyLivenessFile(parseLivenessFile(bytes), indexKey);
}
async function attemptSign(opts, seed, ownKey, deps) {
  const cwd = opts.workspace;
  const { git, io } = deps;
  git.fetchRefs([opts.defaultBranch, PAGES_BRANCH], { cwd });
  const index = await readVerifiedIndex(git, cwd);
  const indexKey = readRegistryLivenessKey(index);
  if (indexKey === undefined) {
    throw new Error("refusing to sign: this registry's index names no liveness key; run `nimbus registry maintain set-liveness-key`");
  }
  if (indexKey === "invalid") {
    throw new Error("refusing to sign: this registry's index names a malformed liveness key");
  }
  if (!sameKeyBytes(indexKey, ownKey)) {
    throw new Error(`refusing to sign: the liveness-key input (public key fingerprint ${publisherKeyFingerprint(ownKey)}) is not this registry's liveness key (fingerprint ${publisherKeyFingerprint(indexKey)})`);
  }
  if (canonicalKeyBytes(index.rootKey) === undefined) {
    throw new Error("refusing to sign: this registry's index names a malformed root key");
  }
  if (sameKeyBytes(indexKey, index.rootKey)) {
    throw new Error(`refusing to sign: the liveness key (fingerprint ${publisherKeyFingerprint(indexKey)}) is this registry's root key; the two must be different keys`);
  }
  const read = readLivenessResults(opts.results, deps.now(), opts.nimbusVersion, io);
  const allowed = new Set(newestStableVersions(index).map((e) => `${e.id}@${e.version}`));
  const extensions = {};
  for (const key of Object.keys(read.extensions)) {
    const entry = read.extensions[key];
    if (entry === undefined)
      continue;
    if (allowed.has(key)) {
      extensions[key] = entry;
    } else {
      io.annotate("warning", `dropped results entry ${code(key)}: it is not the newest stable version of a listed extension`);
    }
  }
  const checked = Object.keys(read.extensions).length;
  const kept = Object.keys(extensions).length;
  if (kept === 0)
    return { commit: undefined, sequence: 0, kept, checked };
  const sequence = await previousSequence(git, cwd, indexKey, io) + 1;
  const signed = await signLivenessFile({
    format: 1,
    livenessKey: indexKey,
    sequence,
    generatedAt: new Date(deps.now()).toISOString(),
    nimbusVersion: read.nimbusVersion,
    extensions
  }, seed);
  const bytes = new TextEncoder().encode(`${JSON.stringify(signed, null, 2)}
`);
  await verifyCommittedBytes(bytes, indexKey);
  const commit = commitSite(git.commitOf(PAGES_REF, { cwd }), [{ path: LIVENESS_FILE, bytes }], `Publish liveness.json sequence ${String(sequence)}`, cwd);
  return { commit, sequence, kept, checked };
}
function report(io, a, pushed) {
  const head = pushed ? `Signed ${code(LIVENESS_FILE)} sequence ${String(a.sequence)} with ${String(a.kept)} entries; pushed to ${code(PAGES_BRANCH)}.` : "There is nothing to publish: no results entry was fit to sign, so nothing was committed.";
  if (!pushed) {
    io.annotate("warning", `liveness-sign published nothing: ${String(a.checked)} results entries passed validation and ${String(a.kept)} were for a newest stable version; check the liveness-check job`);
  }
  io.summary(["## Liveness sign", "", head].join(`
`));
  io.log(pushed ? `signed liveness sequence ${String(a.sequence)}` : "nothing to publish; no commit");
}
async function signLoop(opts, seed, deps) {
  const ownKey = Buffer.from(publicKeyFromSeed(seed)).toString("base64");
  const defaultBranch = opts.defaultBranch ?? deps.git.remoteDefaultBranch({ cwd: opts.workspace });
  await signWithRetries({
    branch: PAGES_BRANCH,
    workspace: opts.workspace,
    attempt: () => attemptSign({ ...opts, defaultBranch }, seed, ownKey, deps),
    beforePush: deps.beforePush,
    report: (a, pushed) => report(deps.io, a, pushed),
    log: (line) => deps.io.log(line)
  });
}
async function runLivenessSign(opts, deps = SHARED5) {
  const seed = parseSeedInput(opts.livenessKey, LIVENESS_KEY_REFUSAL);
  try {
    await signLoop(opts, seed, deps);
  } finally {
    seed.fill(0);
  }
}

// src/sign.ts
import { tmpdir as osTmpdir6 } from "node:os";

// src/sign/attempt.ts
import { mkdtempSync as mkdtempSync10, rmSync as rmSync9 } from "node:fs";
import { join as join13 } from "node:path";

// src/sign/take-candidate.ts
import { createHash as createHash10 } from "node:crypto";
import { join as join12 } from "node:path";
var sha256Hex5 = (b) => createHash10("sha256").update(b).digest("hex");
async function provenanceFor(v, packageBytes, at, deps, memo) {
  if (v.repository === undefined)
    return;
  let r = memo.get(v.packageSha256);
  if (r === undefined) {
    r = await verifyNeverThrowing(deps.verify, {
      pkgPath: join12(at.work, `provenance-${v.packageSha256}.tgz`),
      packageBytes,
      repository: v.repository,
      verifiedAt: at.verifiedAt
    });
    memo.set(v.packageSha256, r);
    if (!r.ok) {
      deps.io.annotate("warning", `no provenance for ${v.id}@${v.version} (repository ${v.repository}): ${r.reason}; signed without it`);
    }
  }
  if (!r.ok)
    return;
  const provenance = { ...r.provenance, verifiedAt: at.verifiedAt };
  return r.bundle === undefined ? { provenance } : { provenance, bundle: r.bundle };
}
async function takeCandidate(o, b, run, opts, deps) {
  const { candidate, verdict: v } = o;
  const q = judgeScoreEntry(run.scores, v);
  if (!q.ok) {
    b.skipped.push({ dir: o.dir, reason: q.reason });
    return;
  }
  if (q.baselineIgnored !== undefined) {
    deps.io.annotate("warning", `${v.id}@${v.version}: ${q.baselineIgnored}`);
  }
  const base = `extensions/${v.id}/${v.version}`;
  const proven = await provenanceFor(v, candidate.packageBytes, { work: b.work, verifiedAt: b.publishedAt }, { io: deps.io, verify: deps.provenance ?? ghProvenance(opts.githubToken ?? "") }, run.memo);
  const bundleBytes = proven?.bundle === undefined ? undefined : new TextEncoder().encode(proven.bundle);
  const bundlePath = provenanceBundlePath(v.id, v.version);
  const bundleRef = bundleBytes === undefined ? {} : { bundle: bundlePath, bundleSha256: sha256Hex5(bundleBytes) };
  const provenance = proven === undefined ? undefined : { ...proven.provenance, ...bundleRef };
  addVersion(b.extensions, v, b.publishedAt, {
    ...provenance !== undefined && { provenance },
    ...q.quality !== undefined && { quality: q.quality },
    ...q.baseline !== undefined && { baseline: q.baseline }
  });
  b.files.push({ path: `${base}/manifest.json`, bytes: candidate.manifestBytes }, { path: `${base}/package.tgz`, bytes: candidate.packageBytes });
  if (bundleBytes !== undefined)
    b.files.push({ path: bundlePath, bytes: bundleBytes });
  b.added.push({
    id: v.id,
    version: v.version,
    channel: v.channel,
    ...q.quality !== undefined && { quality: q.quality },
    ...q.baseline !== undefined && { baseline: q.baseline }
  });
}

// src/sign/attempt.ts
async function attemptSign2(opts, run, deps) {
  const { seed, rootKey } = run;
  const { git } = deps;
  const cwd = opts.workspace;
  const mainRef = `origin/${opts.defaultBranch}`;
  git.fetchRefs([opts.defaultBranch, PAGES_BRANCH], { cwd });
  const index = await readVerifiedIndex(git, cwd);
  if (index.rootKey !== rootKey) {
    throw new Error(`refusing to sign: the root-key input (public key fingerprint ${publisherKeyFingerprint(rootKey)}) is not this registry's root key (fingerprint ${publisherKeyFingerprint(index.rootKey)})`);
  }
  const config = readConfigAt(git, mainRef, cwd);
  if (config === undefined) {
    throw new Error(`refusing to sign: ${opts.defaultBranch} has no ${CONFIG_FILE}`);
  }
  const pagesConfig = readConfigAt(git, PAGES_REF, cwd);
  if (pagesConfig !== undefined && loosens(pagesConfig.config, config.config)) {
    throw new Error(`refusing to sign: ${opts.defaultBranch}'s ${CONFIG_FILE} loosens the rules the last signed run used (requirePublisherNamespace true -> false); loosening is a maintainer action done by hand`);
  }
  const { dirs, paths } = extensionDirs(git, mainRef, cwd);
  const signedDirs = assertSignedIntact(git, index, mainRef, paths, cwd, "sign");
  const skipped = [];
  const admission = admitStatements(git, index, mainRef, cwd, skipped);
  const extensions = { ...index.extensions };
  const publishedAt = git.commitTime(mainRef, { cwd });
  const added = [];
  const files = [{ path: CONFIG_FILE, bytes: config.bytes }];
  const work = mkdtempSync10(join13(deps.tmpdir(), "nimbus-registry-sign-"));
  const batch = { extensions, files, added, skipped, publishedAt, work };
  try {
    for await (const o of validateUnsigned({
      git,
      validate: deps.validate,
      ref: mainRef,
      cwd,
      dirs,
      signedDirs,
      config: config.config,
      work,
      bindings: () => ({ ...admission.index, extensions })
    })) {
      if (o.kind === "skipped") {
        skipped.push({ dir: o.dir, reason: o.reason });
        continue;
      }
      await takeCandidate(o, batch, run, opts, deps);
    }
  } finally {
    rmSync9(work, { recursive: true, force: true });
  }
  const requested = await signRequests(git, { ...admission.index, extensions }, { ref: mainRef, cwd, seed, issuedAt: publishedAt }, skipped);
  const reportUrl = reportUrlFor(index, opts.repository);
  const statements = [...admission.admitted, ...requested].map(trustStatementId);
  let sequence = index.sequence;
  if (added.length > 0 || statements.length > 0 || reportUrl !== undefined) {
    const { signature: _previousSignature, ...carried } = admission.index;
    const priorStatements = Array.isArray(carried.statements) ? carried.statements : [];
    const signed = await deps.sign({
      ...carried,
      ...requested.length > 0 && { statements: [...priorStatements, ...requested] },
      ...reportUrl !== undefined && { reportUrl },
      format: 1,
      sequence: index.sequence + 1,
      generatedAt: new Date().toISOString(),
      extensions
    }, seed);
    await verifyRegistryIndexPinned(signed, rootKey);
    sequence = signed.sequence;
    files.push({
      path: INDEX_FILE,
      bytes: new TextEncoder().encode(`${JSON.stringify(signed, null, 2)}
`)
    });
  }
  const parent = git.commitOf(PAGES_REF, { cwd });
  const message = commitMessage(added, statements, sequence, opts.defaultBranch);
  return {
    commit: commitSite(parent, files, message, cwd),
    added,
    statements,
    skipped,
    sequence
  };
}
async function signRequests(git, index, at, skipped) {
  const files = readRequestFiles(git, at.ref, at.cwd);
  for (const f of files.skipped)
    skipped.push({ dir: f.path, reason: f.reason });
  const signed = [];
  let current = index;
  for (const f of [...files.requests].sort((a, b) => codeUnitCompare(a.name, b.name))) {
    if (alreadyCarried(current, f.request))
      continue;
    try {
      const s = await signRegistryRequest(f.request, current, at.seed, at.issuedAt);
      signed.push(s);
      const prior = Array.isArray(current.statements) ? current.statements : [];
      current = { ...current, statements: [...prior, s] };
    } catch (e) {
      if (!(e instanceof RegistryError))
        throw e;
      skipped.push({ dir: f.path, reason: e.message });
    }
  }
  return signed;
}
function reportUrlFor(index, repository) {
  if (repository === undefined || readRegistryReportUrl(index) !== undefined)
    return;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repository))
    return;
  return `https://github.com/${repository}/issues/new`;
}
function commitMessage(added, statements, sequence, defaultBranch) {
  if (added.length === 0 && statements.length === 0) {
    return `Copy ${CONFIG_FILE} from ${defaultBranch}`;
  }
  const parts = [
    ...added.map(versionRef),
    ...statements.map((id) => `statement ${id.slice(0, 12)}`)
  ];
  return `Sign ${parts.join(", ")} (sequence ${String(sequence)})`;
}
function versionRef(x) {
  return `${x.id}@${x.version}`;
}

// src/sign/report.ts
function qualityNote(x) {
  if (x.quality === undefined)
    return "";
  const q = x.quality;
  return `, quality ${String(q.score)}/100 (${String(q.passed)} of ${String(q.cases)} cases passed)`;
}
function baselineNote(x) {
  return x.baseline === undefined ? "" : `, baseline: ${baselineFact(x.baseline)}`;
}
function report2(io, a, pushed) {
  warnSkipped(io, a);
  const lines = ["## Registry sign", ""];
  if (a.added.length === 0 && a.statements.length === 0) {
    lines.push("Nothing new to sign.");
  } else {
    lines.push(`Signed index sequence ${String(a.sequence)}:`, "");
    for (const x of a.added)
      lines.push(`- ${code(versionRef(x))} (${x.channel})${qualityNote(x)}${baselineNote(x)}`);
    for (const id of a.statements)
      lines.push(`- statement ${code(id)}`);
  }
  if (a.skipped.length > 0) {
    lines.push("", "**Skipped** (not signed; fix the directory or statement file and it is signed on a later run):", "");
    for (const s of a.skipped)
      lines.push(`- ${code(s.dir)}: ${code(s.reason)}`);
  }
  lines.push("", pushed ? `Pushed to ${code(PAGES_BRANCH)}.` : "No change: nothing was committed.");
  io.summary(lines.join(`
`));
  io.log(pushed ? `signed ${String(a.added.length)} version(s) and ${String(a.statements.length)} statement(s), skipped ${String(a.skipped.length)}; pushed ${PAGES_BRANCH}` : `nothing to sign; skipped ${String(a.skipped.length)}; no commit`);
}
function warnSkipped(io, a) {
  for (const s of a.skipped)
    io.annotate("warning", `skipped ${s.dir}: ${s.reason}`);
}

// src/sign.ts
var ROOT_KEY_REFUSAL = 'input "root-key" is not a registry root key: expected the base64 of a 32-byte Ed25519 seed, as `nimbus registry maintain init` writes it';
var SHARED6 = {
  validate: validatePublish,
  sign: signIndex,
  git: exports_git_tree,
  io: GHA_IO,
  tmpdir: osTmpdir6
};
var MAX_ATTEMPTS = 3;
async function signLoop2(opts, seed, scores, deps) {
  const rootKey = Buffer.from(publicKeyFromSeed(seed)).toString("base64");
  const defaultBranch = opts.defaultBranch ?? deps.git.remoteDefaultBranch({ cwd: opts.workspace });
  let last;
  const run = { seed, rootKey, memo: new Map, scores };
  try {
    for (let attempt = 1;attempt <= MAX_ATTEMPTS; attempt++) {
      last = await attemptSign2({ ...opts, defaultBranch }, run, deps);
      if (last.commit === undefined) {
        report2(deps.io, last, false);
        return;
      }
      await deps.beforePush?.(attempt);
      if (pushCommit(last.commit, PAGES_BRANCH, opts.workspace) === "pushed") {
        report2(deps.io, last, true);
        return;
      }
      deps.io.log(`${PAGES_BRANCH} moved during attempt ${String(attempt)}; starting over`);
    }
  } catch (e) {
    if (last !== undefined)
      warnSkipped(deps.io, last);
    throw e;
  }
  warnSkipped(deps.io, last);
  throw new Error(`refusing to continue: the push to ${PAGES_BRANCH} lost to a concurrent update ${String(MAX_ATTEMPTS)} times`);
}
async function runSign(opts, deps = SHARED6) {
  const seed = parseSeedInput(opts.rootKey, ROOT_KEY_REFUSAL);
  try {
    const scores = opts.scores === undefined ? undefined : readScores(opts.scores);
    await signLoop2(opts, seed, scores, deps);
  } finally {
    seed.fill(0);
  }
}

// src/trust-state.ts
var MAX_SOURCE_FILE_BYTES = 16 * 1024;
var FEED_SOURCE_DIRS = [FEED_PUBLISHERS_DIR, FEED_REQUESTS_DIR, FEED_STATEMENTS_DIR];
var FEED_NOT_INITIALISED = "gh-pages has no trust.json: initialise the feed with `nimbus trust maintain init --github` and push its site first";
async function readVerifiedFeed(git, cwd) {
  if (!hasFile(git, PAGES_REF, TRUST_FEED_FILE, cwd))
    throw new Error(FEED_NOT_INITIALISED);
  const feed = parseTrustFeed(git.readBlob(PAGES_REF, TRUST_FEED_FILE, { cwd }));
  await verifyTrustFeedPinned(feed, feed.rootKey);
  return feed;
}
function assertFeedConfig(git, ref, cwd) {
  if (!hasFile(git, ref, FEED_CONFIG_FILE, cwd)) {
    throw new Error(`${ref} has no ${FEED_CONFIG_FILE}: this is not a trust feed repository`);
  }
  let raw;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(git.readBlob(ref, FEED_CONFIG_FILE, { cwd })));
  } catch {
    throw new Error(`${FEED_CONFIG_FILE} on ${ref} is not valid UTF-8 JSON`);
  }
  parseFeedConfig(raw);
}
function readSourceFile(git, ref, e, cwd) {
  if (e.mode !== git.REGULAR_FILE_MODE) {
    return { path: e.path, reason: `git mode ${e.mode} is not a regular file` };
  }
  const bytes = git.readBlob(ref, e.path, { cwd });
  if (bytes.byteLength > MAX_SOURCE_FILE_BYTES) {
    return { path: e.path, reason: `exceeds ${String(MAX_SOURCE_FILE_BYTES)} bytes` };
  }
  try {
    return {
      path: e.path,
      raw: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    };
  } catch {
    return { path: e.path, reason: "is not valid UTF-8 JSON" };
  }
}
function readFeedSourceAt(git, ref, cwd) {
  const skipped = [];
  const read = (dir) => {
    const out = [];
    for (const e of git.listTreeEntries(ref, dir, { cwd })) {
      if (e.path === `${dir}.gitkeep`)
        continue;
      const r = readSourceFile(git, ref, e, cwd);
      if ("reason" in r)
        skipped.push(r);
      else
        out.push(r);
    }
    return out;
  };
  return {
    source: {
      publishers: read(FEED_PUBLISHERS_DIR),
      requests: read(FEED_REQUESTS_DIR),
      statements: read(FEED_STATEMENTS_DIR)
    },
    skipped
  };
}

// src/trust-summary.ts
function blockLine(b) {
  const r = b.request;
  if (r.kind === "key.revoke") {
    return `- **revoke** key ${code(r.keyFingerprint)} of publisher ${code(r.publisherId)} — ${code(r.reason)} (${code(b.path)})`;
  }
  const versions = r.versions === "*" ? "all versions" : r.versions.join(", ");
  return `- **take down** ${code(r.extensionId)} (${code(versions)}) of publisher ${code(r.publisherId ?? "?")} — ${code(r.reason)} (${code(b.path)})`;
}
function planLines(plan, skipped) {
  const lines = [];
  for (const b of plan.blocks)
    lines.push(blockLine(b));
  for (const v of plan.verified) {
    const github = code(`@${v.github}`);
    const keys = v.keys.map((k) => code(publisherKeyFingerprint(k))).join(", ");
    lines.push(`- **verify** publisher ${code(v.publisherId)} as GitHub ${github} (${v.change}), keys ${keys}`);
  }
  for (const id of plan.unverified)
    lines.push(`- **un-verify** publisher ${code(id)}`);
  for (const s of plan.admitted) {
    lines.push(`- **carry** ${code(s.kind)} of publisher ${code(s.publisherId)} (${code(trustStatementId(s))})`);
  }
  if (lines.length === 0)
    lines.push("Nothing to sign.");
  const skips = [...skipped, ...plan.skipped];
  if (skips.length > 0) {
    lines.push("", "**Skipped** (not signed):", "");
    for (const s of skips)
      lines.push(`- ${code(s.path)}: ${code(s.reason)}`);
  }
  return lines;
}

// src/trust-check.ts
var SHARED7 = { git: exports_git_tree, io: GHA_IO };
function assertSourceOnly(changes) {
  if (changes.length === 0)
    throw new Error("the pull request changes no files");
  const offending = changes.filter((c) => !FEED_SOURCE_DIRS.some((d) => c.path.startsWith(d)));
  if (offending.length > 0) {
    const changed = offending.map((c) => `${c.status} ${c.path}`).join(", ");
    throw new Error(`a trust feed pull request may only change ${FEED_SOURCE_DIRS.join(", ")}; it also changes: ${changed} (workflows and nimbus-trust.json are maintainer edits made by hand)`);
  }
}
async function runTrustCheck(opts, deps = SHARED7) {
  const { git } = deps;
  const cwd = opts.workspace;
  if (opts.baseRef === "") {
    throw new Error("trust-check runs on pull_request: the base branch (GITHUB_BASE_REF) is empty");
  }
  git.fetchRefs([opts.baseRef, PAGES_BRANCH], { cwd });
  const prev = await readVerifiedFeed(git, cwd);
  assertFeedConfig(git, `origin/${opts.baseRef}`, cwd);
  const mergeBase = git.findMergeBase(`origin/${opts.baseRef}`, "HEAD", {
    cwd,
    deepen: [opts.baseRef]
  });
  const changes = git.diffTree(mergeBase, "HEAD", { cwd });
  assertSourceOnly(changes);
  const { source, skipped } = readFeedSourceAt(git, "HEAD", cwd);
  const plan = planTrustFeed(prev, source);
  const touched = new Set(changes.filter((c) => c.status !== "D").map((c) => c.path));
  const bad = [...skipped, ...plan.skipped].filter((s) => touched.has(s.path));
  deps.io.summary([
    "## Trust feed change",
    "",
    "> [!CAUTION]",
    "> **NIMBUS TRUST FEED — merging this changes what every Nimbus install trusts.** On merge the trust-sign job signs the result with the Nimbus trust root key, after the `trust-signing` approval. Check each line below against what you intend.",
    "",
    ...planLines(plan, skipped)
  ].join(`
`));
  if (bad.length > 0) {
    const unsigned = bad.map((s) => `${code(s.path)}: ${s.reason}`).join("; ");
    throw new Error(`the trust feed would not sign: ${unsigned}`);
  }
  deps.io.log(`trust-check passed: ${plan.status}`);
}

// src/trust-sign.ts
var SHARED8 = { git: exports_git_tree, io: GHA_IO };
var ROOT_KEY_REFUSAL2 = 'input "root-key" is not a trust root key: expected the base64 of a 32-byte Ed25519 seed, as `nimbus trust maintain init` writes it';
async function attemptSign3(opts, seed, rootKey, git) {
  const cwd = opts.workspace;
  const mainRef = `origin/${opts.defaultBranch}`;
  git.fetchRefs([opts.defaultBranch, PAGES_BRANCH], { cwd });
  const prev = await readVerifiedFeed(git, cwd);
  if (prev.rootKey !== rootKey) {
    throw new Error(`refusing to sign: the root-key input (public key fingerprint ${publisherKeyFingerprint(rootKey)}) is not this feed's root key (fingerprint ${publisherKeyFingerprint(prev.rootKey)})`);
  }
  assertFeedConfig(git, mainRef, cwd);
  const { source, skipped } = readFeedSourceAt(git, mainRef, cwd);
  const at = git.commitTime(mainRef, { cwd });
  const { plan, feed } = await buildTrustFeed(prev, source, seed, at);
  if (feed === undefined) {
    return { commit: undefined, plan, skipped, sequence: prev.sequence };
  }
  const bytes = new TextEncoder().encode(`${JSON.stringify(feed, null, 2)}
`);
  const commit = commitSite(git.commitOf(PAGES_REF, { cwd }), [{ path: TRUST_FEED_FILE, bytes }], `Sign trust feed sequence ${String(feed.sequence)}`, cwd);
  return { commit, plan, skipped, sequence: feed.sequence };
}
function report3(io, a, pushed) {
  for (const s of [...a.skipped, ...a.plan.skipped]) {
    io.annotate("warning", `skipped ${s.path}: ${s.reason}`);
  }
  const head = pushed ? `Signed trust feed sequence ${String(a.sequence)}; pushed to ${code(PAGES_BRANCH)}.` : "No change: nothing was committed.";
  io.summary(["## Trust feed sign", "", head, "", ...planLines(a.plan, a.skipped)].join(`
`));
  io.log(pushed ? `signed trust feed sequence ${String(a.sequence)}` : "nothing to sign; no commit");
}
async function signLoop3(opts, seed, deps) {
  const rootKey = Buffer.from(publicKeyFromSeed(seed)).toString("base64");
  const defaultBranch = opts.defaultBranch ?? deps.git.remoteDefaultBranch({ cwd: opts.workspace });
  await signWithRetries({
    branch: PAGES_BRANCH,
    workspace: opts.workspace,
    attempt: () => attemptSign3({ ...opts, defaultBranch }, seed, rootKey, deps.git),
    beforePush: deps.beforePush,
    report: (a, pushed) => report3(deps.io, a, pushed),
    log: (line) => deps.io.log(line)
  });
}
async function runTrustSign(opts, deps = SHARED8) {
  const seed = parseSeedInput(opts.rootKey, ROOT_KEY_REFUSAL2);
  try {
    await signLoop3(opts, seed, deps);
  } finally {
    seed.fill(0);
  }
}

// src/main.ts
var MODES = [
  "check",
  "sign",
  "score",
  "score-package",
  "liveness-check",
  "liveness-sign",
  "trust-check",
  "trust-sign"
];
function parseMode(raw) {
  const mode = MODES.find((m) => m === raw);
  if (mode !== undefined)
    return mode;
  throw new Error(`input "mode" must be "check", "sign", "score", "score-package", "liveness-check", "liveness-sign", "trust-check" or "trust-sign"; got ${JSON.stringify(raw)}`);
}
function takeRootKey() {
  const rootKey = requireInput("root-key");
  maskSecret(rootKey);
  delete process.env[inputEnvName("root-key")];
  return rootKey;
}
function takeLivenessSignKeys() {
  const key = getInput("liveness-key");
  const root = getInput("root-key");
  for (const [name, value] of [
    ["liveness-key", key],
    ["root-key", root]
  ]) {
    if (value !== "")
      maskSecret(value);
    delete process.env[inputEnvName(name)];
  }
  if (key === "")
    throw new Error('input "liveness-key" is required');
  if (root !== "") {
    throw new Error('input "root-key" must not be set in liveness-sign mode: liveness-sign signs with the liveness key alone');
  }
  return key;
}
function requireInput(name) {
  const v = getInput(name);
  if (v === "")
    throw new Error(`input "${name}" is required`);
  return v;
}
function maskSecret(secret, write = (s) => process.stdout.write(s)) {
  const parts = new Set([secret, secret.trim(), ...secret.split(/[\r\n]+/).map((l) => l.trim())]);
  parts.delete("");
  for (const p of parts) {
    if (/[\r\n]/.test(p))
      continue;
    write(`::add-mask::${p.replaceAll("%", "%25")}
`);
  }
}
function signOptions(workspace, rootKey, defaultBranch, repository) {
  return {
    workspace,
    rootKey,
    ...defaultBranch !== "" && { defaultBranch },
    ...repository !== undefined && repository !== "" && { repository }
  };
}
function takeGithubToken() {
  const token = getInput("github-token");
  if (token !== "")
    maskSecret(token);
  delete process.env[inputEnvName("github-token")];
  return token;
}
function refuseSecrets(names, refusal) {
  const set = [];
  for (const name of names) {
    const value = getInput(name);
    delete process.env[inputEnvName(name)];
    if (value !== "") {
      maskSecret(value);
      set.push(name);
    }
  }
  const [first] = set;
  if (first !== undefined)
    throw new Error(refusal(first));
}
function refuseSecretsInScore(mode) {
  refuseSecrets(["root-key", "github-token", "liveness-key"], (name) => `input "${name}" must not be set in ${mode} mode: ${mode} runs extension code and holds no secrets`);
}
function refuseSecretsInLivenessCheck() {
  refuseSecrets(["root-key", "github-token", "liveness-key"], (name) => `input "${name}" must not be set in liveness-check mode: liveness-check runs extension code and holds no secrets`);
}
function checkInputs() {
  const gateway = getInput("nimbus-gateway");
  if (gateway === "")
    return { githubToken: takeGithubToken() };
  refuseSecrets(["github-token", "root-key", "liveness-key"], (name) => `input "${name}" must not be set with "nimbus-gateway" in check mode: scoring runs extension code and holds no secrets`);
  return { gateway };
}
function scoresPath(ws, input) {
  const rel = input === "" ? "scores.json" : input;
  return isAbsolute2(rel) ? rel : join14(ws, rel);
}
function resolveInWorkspace(ws, input) {
  return isAbsolute2(input) ? input : join14(ws, input);
}
function workspace() {
  return process.env["GITHUB_WORKSPACE"] ?? process.cwd();
}
function livenessResultsPath() {
  const results = getInput("results");
  return resolveInWorkspace(workspace(), results === "" ? "liveness-results.json" : results);
}
async function runScorePackageMode() {
  refuseSecretsInScore("score-package");
  await runScorePackage({
    package: resolveInWorkspace(workspace(), requireInput("package")),
    gateway: getInput("nimbus-gateway"),
    out: scoresPath(workspace(), getInput("scores"))
  });
}
async function runScoreMode() {
  refuseSecretsInScore("score");
  const defaultBranch = getInput("default-branch");
  await runScore({
    workspace: workspace(),
    gateway: getInput("nimbus-gateway"),
    out: scoresPath(workspace(), getInput("scores")),
    ...defaultBranch !== "" && { defaultBranch }
  });
}
async function runLivenessCheckMode() {
  refuseSecretsInLivenessCheck();
  await runLivenessCheck({
    workspace: workspace(),
    gateway: getInput("nimbus-gateway"),
    nimbusVersion: getInput("nimbus-version"),
    out: livenessResultsPath()
  });
}
async function runLivenessSignMode() {
  const livenessKey = takeLivenessSignKeys();
  const defaultBranch = getInput("default-branch");
  await runLivenessSign({
    workspace: workspace(),
    livenessKey,
    results: livenessResultsPath(),
    nimbusVersion: getInput("nimbus-version"),
    ...defaultBranch !== "" && { defaultBranch }
  });
}
async function runTrustSignMode() {
  const rootKey = takeRootKey();
  const defaultBranch = getInput("default-branch");
  await runTrustSign({
    workspace: workspace(),
    rootKey,
    ...defaultBranch !== "" && { defaultBranch }
  });
}
async function runSignMode() {
  const rootKey = takeRootKey();
  const githubToken = takeGithubToken();
  const scores = getInput("scores");
  await runSign({
    ...signOptions(workspace(), rootKey, getInput("default-branch"), process.env["GITHUB_REPOSITORY"]),
    githubToken,
    ...scores !== "" && { scores: scoresPath(workspace(), scores) }
  });
}
var HANDLERS = {
  check: (baseRef) => runCheck({ workspace: workspace(), baseRef, ...checkInputs() }),
  "score-package": runScorePackageMode,
  score: runScoreMode,
  "liveness-check": runLivenessCheckMode,
  "liveness-sign": runLivenessSignMode,
  "trust-check": (baseRef) => runTrustCheck({ workspace: workspace(), baseRef }),
  "trust-sign": runTrustSignMode,
  sign: runSignMode
};
async function main() {
  try {
    const mode = parseMode(getInput("mode"));
    const baseRef = process.env["GITHUB_BASE_REF"] ?? "";
    const handler = HANDLERS[mode];
    if (handler === undefined)
      throw new Error(`mode ${JSON.stringify(mode)} has no handler`);
    await handler(baseRef);
  } catch (err) {
    emitAnnotation("error", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
if (__require.main == __require.module) {
  await main();
}
export {
  main,
  maskSecret,
  parseMode,
  scoresPath,
  signOptions
};
