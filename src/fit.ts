/**
 * Mile (or km) splits from an activity's original FIT file.
 *
 * Garmin's download is a ZIP with one .fit inside. This reads only the few
 * record fields the splits need and skips every other message, so it stays
 * light enough for the free Workers plan. No extra dependencies.
 */

/** One value per record. NaN means the watch had no reading. */
export interface Track {
  n: number;
  t: Float64Array; // unix seconds (UTC)
  dist: Float64Array; // metres
  alt: Float32Array; // metres
  hr: Float32Array;
  temp: Float32Array; // Celsius, watch sensor
  utcOffset: number; // seconds
}

const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z in unix seconds

/** Unpack the .fit file from Garmin's ZIP. */
export async function unzipFit(zip: Uint8Array): Promise<Uint8Array> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 65557; i--) {
    if (v.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("Garmin's download was not a ZIP file.");
  let p = v.getUint32(end + 16, true);
  const count = v.getUint16(end + 10, true);
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    const local = v.getUint32(p + 42, true);
    if (name.toLowerCase().endsWith(".fit")) {
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      const data = zip.slice(start, start + size);
      if (method === 0) return data;
      if (method !== 8) throw new Error(`Unsupported ZIP compression (${method}).`);
      const stream = new Response(data).body!.pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  throw new Error("There is no .fit file in this activity's download. It may have been added by hand.");
}

// Field positions inside a message, worked out once per definition. -1 = absent.
interface Definition { mesg: number; little: boolean; size: number; time: number; dist: number; alt: number; altHi: number; hr: number; temp: number; local: number }

/** Read the per-second records and the local-time offset. */
export function readFit(fit: Uint8Array): Track {
  const v = new DataView(fit.buffer, fit.byteOffset, fit.byteLength);
  let cap = 1 << 15;
  let n = 0;
  let t = new Float64Array(cap), dist = new Float64Array(cap);
  let alt = new Float32Array(cap), hr = new Float32Array(cap), temp = new Float32Array(cap);
  let utcOffset = 0;
  let base = 0;
  while (base + 12 <= fit.length) {
    const header = fit[base];
    if (header < 12 || v.getUint32(base + 8, true) !== 0x5449462e) {
      if (base === 0) throw new Error("This is not a FIT file.");
      break;
    }
    const stop = Math.min(base + header + v.getUint32(base + 4, true), fit.length);
    const defs: (Definition | undefined)[] = new Array(16).fill(undefined);
    let p = base + header;
    let last = 0;
    let far = 0;
    while (p < stop) {
      const h = fit[p++];
      const compressed = (h & 0x80) !== 0;
      const slot = compressed ? (h >> 5) & 3 : h & 15;
      if (!compressed && h & 0x40) {
        const little = fit[p + 1] === 0;
        const mesg = v.getUint16(p + 2, little);
        const d: Definition = { mesg, little, size: 0, time: -1, dist: -1, alt: -1, altHi: -1, hr: -1, temp: -1, local: -1 };
        const fields = fit[p + 4];
        p += 5;
        for (let i = 0; i < fields; i++, p += 3) {
          const field = fit[p];
          const size = fit[p + 1];
          if (field === 253 && size === 4) d.time = d.size;
          else if (mesg === 20) {
            if (field === 5 && size === 4) d.dist = d.size;
            else if (field === 2 && size === 2) d.alt = d.size;
            else if (field === 78 && size === 4) d.altHi = d.size;
            else if (field === 3 && size === 1) d.hr = d.size;
            else if (field === 13 && size === 1) d.temp = d.size;
          } else if (mesg === 34 && field === 5 && size === 4) d.local = d.size;
          d.size += size;
        }
        if (h & 0x20) {
          const dev = fit[p++];
          for (let i = 0; i < dev; i++, p += 3) d.size += fit[p + 1];
        }
        defs[slot] = d;
        continue;
      }
      const d = defs[slot];
      if (d === undefined) throw new Error("The FIT file is damaged.");
      const at = p;
      p += d.size;
      if (p > stop) break;
      if (compressed) {
        last += ((h & 31) - (last & 31) + 32) & 31;
      } else if (d.time >= 0) {
        const x = v.getUint32(at + d.time, d.little);
        if (x !== 0xffffffff) last = x;
      }
      if (d.mesg === 20) {
        if (n === cap) {
          cap *= 2;
          const grow = <A extends Float32Array | Float64Array>(old: A, bigger: A): A => { bigger.set(old); return bigger; };
          t = grow(t, new Float64Array(cap)); dist = grow(dist, new Float64Array(cap));
          alt = grow(alt, new Float32Array(cap)); hr = grow(hr, new Float32Array(cap)); temp = grow(temp, new Float32Array(cap));
        }
        if (d.dist >= 0) {
          const x = v.getUint32(at + d.dist, d.little);
          if (x !== 0xffffffff && x / 100 > far) far = x / 100;
        }
        let height = NaN;
        if (d.altHi >= 0) {
          const x = v.getUint32(at + d.altHi, d.little);
          if (x !== 0xffffffff) height = x / 5 - 500;
        }
        if (height !== height && d.alt >= 0) {
          const x = v.getUint16(at + d.alt, d.little);
          if (x !== 0xffff) height = x / 5 - 500;
        }
        const beat = d.hr >= 0 ? fit[at + d.hr] : 0xff;
        const deg = d.temp >= 0 ? v.getInt8(at + d.temp) : 127;
        t[n] = last + FIT_EPOCH;
        dist[n] = far;
        alt[n] = height;
        hr[n] = beat === 0xff ? NaN : beat;
        temp[n] = deg === 127 ? NaN : deg;
        n++;
      } else if (d.local >= 0) {
        const x = v.getUint32(at + d.local, d.little);
        if (x !== 0xffffffff && last) utcOffset = Math.round((x - last) / 900) * 900;
      }
    }
    base = stop + 2; // skip the CRC; chained files follow directly
  }
  return { n, t, dist, alt, hr, temp, utcOffset };
}

const r = (n: number, d = 0) => +n.toFixed(d);
const mmss = (s: number) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, "0")}`;

/** Totals per mile or km, plus an optional timeline every few minutes. */
export function buildSplits(track: Track, unit: "mile" | "km", timelineMinutes = 0) {
  const { n, t, dist, alt, hr, temp, utcOffset } = track;
  if (n < 2) throw new Error("This activity has no recorded track.");
  const imperial = unit === "mile";
  const metres = imperial ? 1609.344 : 1000;
  const height = (m: number) => (Number.isNaN(m) ? undefined : r(imperial ? m * 3.28084 : m));
  const degrees = (c: number) => (Number.isNaN(c) ? undefined : r(imperial ? c * 1.8 + 32 : c));
  const clock = (at: number) => new Date((at + utcOffset) * 1000).toISOString().slice(11, 19);
  const H = imperial ? "Ft" : "M";
  const T = imperial ? "F" : "C";

  const splits: Record<string, unknown>[] = [];
  let t0 = t[0], d0 = dist[0], moving = 0, up = 0, down = 0, beats = 0, beatN = 0, maxHR = 0, heat = 0, heatN = 0;
  let ref = NaN; // last counted height
  let here = NaN; // current height
  let totalUp = 0, totalDown = 0;
  let back = 0; // speed over about 10 s decides moving or stopped, so GPS drift is not walking

  const close = (tEnd: number, dEnd: number) => {
    const share = (dEnd - d0) / metres;
    if (share >= 0.01) {
      splits.push({
        [unit]: share > 0.995 ? splits.length + 1 : `last ${r(share, 2)}`,
        start: clock(t0),
        time: mmss(tEnd - t0),
        movingTime: mmss(moving),
        movingPace: `${mmss(moving / share)}/${imperial ? "mi" : "km"}`,
        [`gain${H}`]: height(up),
        [`loss${H}`]: height(down),
        [`endElevation${H}`]: height(here),
        avgHR: beatN ? r(beats / beatN) : undefined,
        maxHR: maxHR || undefined,
        [`watchTemp${T}`]: heatN ? degrees(heat / heatN) : undefined,
      });
    }
    t0 = tEnd; d0 = dEnd; moving = up = down = beats = beatN = maxHR = heat = heatN = 0;
  };

  let next = d0 + metres;
  for (let i = 0; i < n; i++) {
    const a = alt[i];
    if (a === a) {
      here = a;
      if (ref !== ref) ref = a;
      const step = a - ref;
      if (step >= 2) { up += step; totalUp += step; ref = a; } // ignore wobble under 2 m
      else if (step <= -2) { down -= step; totalDown -= step; ref = a; }
    }
    const b = hr[i];
    if (b === b) { beats += b; beatN++; if (b > maxHR) maxHR = b; }
    const c = temp[i];
    if (c === c) { heat += c; heatN++; }
    if (i === 0) continue;
    const dt = t[i] - t[i - 1];
    while (back < i - 1 && t[back] < t[i] - 10) back++;
    const span = t[i] - t[back];
    if (dt > 0 && dt <= 30 && span > 0 && dist[i] - dist[back] > 0.25 * span) moving += dt;
    while (dist[i] >= next) {
      const run = dist[i] - dist[i - 1];
      close(t[i - 1] + (run > 0 ? (next - dist[i - 1]) / run : 1) * dt, next);
      next += metres;
    }
  }
  close(t[n - 1], dist[n - 1]);

  let timeline: Record<string, unknown>[] | undefined;
  if (timelineMinutes > 0) {
    timeline = [];
    let due = t[0];
    for (let i = 0; i < n; i++) {
      if (t[i] < due) continue;
      timeline.push({
        time: clock(t[i]).slice(0, 5),
        [unit]: r((dist[i] - dist[0]) / metres, 2),
        [`elevation${H}`]: height(alt[i]),
        hr: Number.isNaN(hr[i]) ? undefined : hr[i],
        [`watchTemp${T}`]: degrees(temp[i]),
      });
      due = t[i] + timelineMinutes * 60;
    }
  }
  return {
    notes: `Worked out from the activity file, so gain and loss can differ a little from Garmin's totals. watchTemp${T} is the sensor on the wrist and usually reads warmer than the air.`,
    [`totalGain${H}`]: height(totalUp),
    [`totalLoss${H}`]: height(totalDown),
    splits,
    timeline,
  };
}
